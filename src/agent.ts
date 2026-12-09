import { Agent, callable, type Connection } from "agents";
import type { z } from "zod";
import type { Reservation } from "./budget";
import { auditBlueprint, findLeakTerms, MAX_REGENERATIONS, parseGuardReply } from "./guardrail";
import { acceptJudgeVerdict, progressScore } from "./judge";
import { formatWait, limitsFrom, type Limits } from "./limits";
import { createModelClient, friendlyAIError, isAllowanceExhausted, isTimeout, type ModelClient, type UsageReport } from "./models";
import { INITIAL_MODERATOR, moderatorLines, nextSpeaker, reduce, type EndReason, type ModeratorEvent, type ModeratorState } from "./moderator";
import {
  debriefPrompt,
  FALLBACK_HINTS,
  guardPrompt,
  hintPrompt,
  judgePrompt,
  notePrompt,
  scenarioPrompt,
  speakerPrompt,
  type SpeakerRetry,
  type TranscriptLine,
} from "./prompts";
import {
  BlindSpotNoteSchema,
  DebriefSchema,
  HintSchema,
  INITIAL_PUBLIC_STATE,
  JudgeVerdictSchema,
  MessageInputSchema,
  ScenarioBlueprintSchema,
  SPEAKER_ROLES,
  SpeakerTurnSchema,
  TopicInputSchema,
  type BlindSpot,
  type BlindSpotNote,
  type Debrief,
  type MessageKind,
  type PublicDebrief,
  type PublicMeetingState,
  type PublicMessage,
  type PublicNote,
  type ScenarioBlueprint,
  type ServerEvent,
  type Speaker,
  type SpeakerRole,
  type SpeakerTurn,
} from "./schemas";
import { cleanTitle, dropSentences, limitSentences, normalize, overlap, REPEAT_THRESHOLD } from "./text";

type GuardSource = "terms" | "model" | "model_unreadable";
type GuardVerdict = { leak: boolean; ids: string[]; source: GuardSource };

type TurnOutcome =
  | { kind: "turn"; turn: SpeakerTurn; replyTo: Speaker | null; attempts: number; guard: string }
  | { kind: "fallback"; attempts: number; guard: string };

/** Hints per blind spot: a gentle nudge, then a pointed question. */
const HINTS_PER_SPOT = 2;

/**
 * How long a speaker's draft waits for the judge when it touches a blind spot
 * you may have just raised: once the judge credits it, it's no longer secret.
 */
const JUDGE_WAIT_MS = 25_000;

/** One speaker turn as it is shown and stored: the reaction, then the proposal. */
function spokenText(turn: SpeakerTurn): string {
  return [turn.reaction, turn.proposal].filter(Boolean).join(" ");
}

/** Cut every sentence of a write-up that touches a blind spot that's still hidden. */
function scrubNote(note: BlindSpotNote, hidden: BlindSpot[]): Omit<PublicNote, "spotId" | "concept"> {
  const touches = (text: string) => findLeakTerms(text, hidden).length > 0;
  const scrub = (text: string) => dropSentences(text, touches);
  return {
    whatYouSpotted: scrub(note.whatYouSpotted),
    theProblem: scrub(note.theProblem),
    example: scrub(note.example),
    approaches: note.approaches
      .filter((a) => !touches(`${a.name}. ${a.howItWorks} ${a.tradeOff}`))
      .map((a) => ({ name: a.name.trim(), howItWorks: a.howItWorks.trim(), tradeOff: a.tradeOff.trim() })),
    inThisSystem: scrub(note.inThisSystem),
  };
}

const abortError = () => new DOMException("Aborted", "AbortError");

/** A meeting deletes itself (storage and all) this long after it was first opened. */
const EXPIRE_AFTER_SECONDS = 7 * 24 * 60 * 60;

/** Parses a callable's argument; the message of the first problem goes back to the browser. */
function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new Error(r.error.issues[0]?.message ?? "That input isn't valid.");
  return r.data;
}

function quotaMessage(r: Extract<Reservation, { ok: false }>): string {
  const wait = formatWait(r.quota.resetsAt - Date.now());
  if (r.reason === "exhausted") return `Today's free model time is used up. It resets at 00:00 UTC, in ${wait}.`;
  return `All ${r.quota.meetingsPerDay} of today's free meetings have been used. New ones open at 00:00 UTC, in ${wait}.`;
}

/**
 * One architecture review meeting. The instance name is the meeting id.
 *
 * What the browser can see is only `PublicMeetingState` (synced) and what the
 * callable methods return. The blueprint, the blind spots and each turn's
 * intentional flaw live in private SQLite tables until the debrief.
 */
export class MeetingRoomAgent extends Agent<Env, PublicMeetingState> {
  override initialState = INITIAL_PUBLIC_STATE;

  /** Cancels the speaker call in flight; interrupting aborts it. */
  private inFlight: AbortController | null = null;
  private client: ModelClient | null = null;
  /** Set when the app-wide budget says to stop calling models today. */
  private dailyBudgetSpent = false;

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  override async onStart() {
    this.migrate();
    // Fill in public fields added since this meeting was created, and the current limits.
    this.setState({
      ...INITIAL_PUBLIC_STATE,
      ...this.state,
      maxRounds: this.limits.maxRounds,
      meetingNeuronCap: this.limits.meetingNeuronCap,
    });
    await this.scheduleExpiry();
    await this.settleLostJudgements();

    // Recover from a restart (deploy, eviction) in the middle of something.
    if (this.state.hinting) this.patch({ hinting: false });
    await this.settleLostNotes();
    if (this.state.preparing) {
      this.patch({ preparing: false, error: "Preparing the meeting was interrupted. Start it again." });
      await this.releaseSlot();
    }
    const mod = this.moderator();
    if (mod.phase === "debating") this.runInBackground(() => this.runDebate(mod.epoch));
    if (mod.phase === "debrief" && !this.state.debrief) this.runInBackground(() => this.generateDebrief());
  }

  /** Clients can read state but never write it: only the server changes the meeting. */
  override validateStateChange(_next: PublicMeetingState, source: Connection | "server") {
    if (source !== "server") throw new Error("Meeting state is read-only for clients.");
  }

  /** Scheduled at first open: a meeting and its storage are deleted a week later. */
  async expireMeeting() {
    await this.destroy();
  }

  // -------------------------------------------------------------------------
  // Methods the browser calls
  // -------------------------------------------------------------------------

  @callable()
  async startMeeting(topic: unknown): Promise<{ ok: true }> {
    const t = parseInput(TopicInputSchema, topic);
    if (this.state.phase !== "setup" || this.state.preparing) throw new Error("This meeting has already started.");
    // Claim the meeting before awaiting anything, so a double click can't start it twice.
    this.patch({ preparing: true, topic: t, error: null });

    let reservation: Reservation;
    try {
      reservation = await this.budget.reserveMeeting(this.name, this.limits);
    } catch (err) {
      console.error("couldn't reach the daily budget", err);
      this.patch({ preparing: false, topic: null });
      throw new Error("Couldn't check today's meeting allowance. Try again in a moment.");
    }
    if (!reservation.ok) {
      this.patch({ preparing: false, topic: null });
      throw new Error(quotaMessage(reservation));
    }
    this.runInBackground(() => this.prepareMeeting(t));
    return { ok: true };
  }

  @callable()
  async sendUserMessage(text: unknown): Promise<{ ok: true }> {
    const t = parseInput(MessageInputSchema, text);
    // The new epoch makes the debate loop drop whatever turn was being generated.
    const next = this.transition({ type: "user_message" });
    if (!next) throw new Error("The meeting isn't open for messages.");
    this.inFlight?.abort();
    const msg = this.addMessage("user", t);
    this.patch({ speakingNow: null, error: null, judging: true });
    try {
      await this.queue("judgeUserMessage", { messageId: msg.id }, { retry: { maxAttempts: 1 } });
    } catch (err) {
      console.error("couldn't queue the judge", err);
      this.markJudged(msg.id, "skipped");
      this.patch({ judging: this.pendingJudgements() > 0 });
    }
    this.runInBackground(() => this.runDebate(next.epoch));
    return { ok: true };
  }

  @callable()
  async continueDebate(): Promise<{ ok: true }> {
    const next = this.transition({ type: "user_pass" });
    if (!next) throw new Error("The floor isn't yours right now.");
    this.patch({ error: null });
    this.runInBackground(() => this.runDebate(next.epoch));
    return { ok: true };
  }

  @callable()
  async interrupt(): Promise<{ ok: boolean }> {
    const next = this.transition({ type: "interrupt" });
    if (!next) return { ok: false };
    this.inFlight?.abort();
    this.patch({ speakingNow: null });
    return { ok: true };
  }

  @callable()
  async endMeeting(): Promise<{ ok: boolean }> {
    return { ok: await this.finishMeeting("user") };
  }

  @callable()
  async requestHint(): Promise<{ ok: true }> {
    const phase = this.moderator().phase;
    if (phase !== "debating" && phase !== "awaiting_user") throw new Error("Hints are only available while the meeting is running.");
    if (this.state.hinting) throw new Error("A hint is already on its way.");
    const bp = this.blueprint();
    if (!bp) throw new Error("The meeting isn't ready yet.");
    const target = this.pickHintTarget(bp);
    if (!target) throw new Error("You've used every hint. Keep digging, or end the meeting to see what was hidden.");
    if (this.dailyBudgetSpent || this.state.usage.estimatedNeurons >= this.limits.meetingNeuronCap) {
      throw new Error("There's no model time left for hints in this meeting.");
    }
    this.patch({ hinting: true, error: null });
    this.runInBackground(() => this.writeHint(target.spot, target.level));
    return { ok: true };
  }

  @callable()
  async getHistory(): Promise<PublicMessage[]> {
    return this.sql<{
      seq: number;
      id: string;
      speaker: string;
      content: string;
      attack: string | null;
      ts: number;
      kind: string;
      reply_to: string | null;
      data: string | null;
    }>`SELECT seq, id, speaker, content, attack, ts, kind, reply_to, data FROM messages ORDER BY seq`.map((r) => ({
      id: r.id,
      seq: r.seq,
      speaker: r.speaker as Speaker,
      content: r.content,
      attack: r.attack,
      ts: r.ts,
      kind: r.kind as MessageKind,
      replyTo: r.reply_to as Speaker | null,
      // A hint's data names the blind spot it points at: that stays private.
      note: r.kind === "note" && r.data ? (JSON.parse(r.data) as PublicNote) : null,
    }));
  }

  // -------------------------------------------------------------------------
  // Setup: generate the hidden blueprint
  // -------------------------------------------------------------------------

  private async prepareMeeting(topic: string) {
    try {
      let blueprint: ScenarioBlueprint | null = null;
      let problems: string[] = [];
      for (let attempt = 0; attempt < 2 && !blueprint; attempt++) {
        const r = await this.models.structured("scenario", ScenarioBlueprintSchema, scenarioPrompt(topic, problems));
        // The app assigns the ids; the model's own ids are not trusted.
        const candidate: ScenarioBlueprint = {
          ...r.value,
          title: cleanTitle(r.value.title) || topic,
          targetBlindSpots: r.value.targetBlindSpots.map((s, i) => ({ ...s, id: `bs${i + 1}` })),
        };
        problems = auditBlueprint(candidate);
        if (problems.length === 0) blueprint = candidate;
      }
      if (!blueprint) {
        this.patch({ preparing: false, topic: null, error: "Couldn't write a scenario that keeps its secrets. Try again or pick another topic." });
        await this.releaseSlot();
        return;
      }

      this.setMeta("blueprint", blueprint);
      const mod = this.transition({ type: "start" });
      if (!mod) return;
      this.patch({
        preparing: false,
        title: blueprint.title,
        publicBrief: blueprint.publicBrief,
        blindSpotTotal: blueprint.targetBlindSpots.length,
        maxHints: blueprint.targetBlindSpots.length * HINTS_PER_SPOT,
      });
      this.addMessage("moderator", moderatorLines.opening(blueprint.title));
      await this.runDebate(mod.epoch);
    } catch (err) {
      console.error("prepareMeeting failed", err);
      // A meeting that never began gives its slot back.
      if (this.moderator().phase === "setup") {
        this.patch({ preparing: false, topic: null, error: this.noteModelError(err) ?? "Couldn't prepare the meeting. Try again." });
        await this.releaseSlot();
      }
    }
  }

  // -------------------------------------------------------------------------
  // The debate loop. Every write checks the epoch first, so work started
  // before an interrupt, a new round or the end is thrown away instead of
  // published. Interrupt, a new message and ending all bump the epoch before
  // they abort the call in flight, which is how an abort is told apart from
  // a failure.
  // -------------------------------------------------------------------------

  private async runDebate(epoch: number) {
    try {
      for (;;) {
        const mod = this.moderator();
        if (mod.epoch !== epoch) return;
        const speaker = nextSpeaker(mod);
        if (!speaker) return;
        const over = this.budgetReason();
        if (over) {
          await this.finishMeeting(over);
          return;
        }

        this.patch({ speakingNow: speaker });
        const controller = new AbortController();
        this.inFlight = controller;
        let outcome: TurnOutcome;
        try {
          outcome = await this.produceTurn(speaker, controller.signal);
        } finally {
          if (this.inFlight === controller) this.inFlight = null;
        }
        if (this.moderator().epoch !== epoch) return;

        if (outcome.kind === "turn") {
          const msg = this.addMessage(speaker, spokenText(outcome.turn), { replyTo: outcome.replyTo });
          this.sql`INSERT INTO turn_meta (message_id, speaker, intentional_flaw, guard_attempts, guard_result)
            VALUES (${msg.id}, ${speaker}, ${outcome.turn.intentionalFlaw}, ${outcome.attempts}, ${outcome.guard})`;
        } else {
          this.addMessage("moderator", moderatorLines.fallback(speaker));
        }

        const after = this.transition({ type: "speaker_done", speaker });
        this.patch({ speakingNow: null });
        if (after?.phase === "awaiting_user") {
          if (after.rounds >= this.limits.maxRounds) {
            await this.finishMeeting("rounds");
            return;
          }
          this.addMessage("moderator", moderatorLines.pause(after.rounds));
        }
      }
    } catch (err) {
      // Interrupted, a new round, or the meeting ended: nothing went wrong.
      if (this.moderator().epoch !== epoch) return;
      console.error("debate failed", err);
      this.transition({ type: "interrupt" });
      const friendly = isTimeout(err) ? "A speaker took too long to answer." : this.noteModelError(err);
      this.patch({ speakingNow: null, error: `${friendly ?? "A speaker failed to answer."} The floor is yours.` });
    }
  }

  /**
   * Generate one speaker turn, check it for spoilers, and regenerate if it
   * leaks. A draft that only restates the speaker's earlier proposal gets one
   * more try too.
   */
  private async produceTurn(speaker: SpeakerRole, signal: AbortSignal): Promise<TurnOutcome> {
    const bp = this.blueprint();
    if (!bp) throw new Error("No blueprint");
    const point = this.pointToAnswer();
    const ownEarlier = this.ownLines(speaker, 4);
    const guardLog: string[] = [];
    let retry: SpeakerRetry = null;
    let repeated: SpeakerTurn | null = null;

    for (let attempt = 0; attempt <= MAX_REGENERATIONS; attempt++) {
      // Speakers get the public brief, their own card and the blind spots you've already found, never the hidden ones.
      const prompt = speakerPrompt({
        role: speaker,
        title: bp.title,
        publicBrief: bp.publicBrief,
        card: bp.personaCards[speaker],
        transcript: this.recentTranscript(12),
        decisions: this.state.decisions,
        pointToAnswer: point,
        ownEarlier,
        acceptedConcerns: this.state.uncovered.map((u) => u.concept),
        retry,
      });
      const r = await this.models.structured("speaker", SpeakerTurnSchema, { ...prompt, abortSignal: signal, tag: speaker });
      const turn: SpeakerTurn = {
        // The opener has nothing to react to, whatever the model wrote.
        reaction: point ? limitSentences(r.value.reaction, 2) : "",
        proposal: limitSentences(r.value.proposal, 2),
        intentionalFlaw: r.value.intentionalFlaw.trim(),
      };
      const verdict = await this.checkSpoilers(spokenText(turn), bp, signal);
      guardLog.push(verdict.leak ? `leak:${verdict.source}:${verdict.ids.join(",")}` : `clean:${verdict.source}`);
      if (verdict.leak) {
        retry = { kind: "leak" };
        continue;
      }
      const earlier = repeated ? undefined : ownEarlier.find((line) => overlap(turn.proposal, line) >= REPEAT_THRESHOLD);
      if (earlier && attempt < MAX_REGENERATIONS) {
        guardLog.push("repeat");
        repeated = turn;
        retry = { kind: "repeat", earlier };
        continue;
      }
      return { kind: "turn", turn, replyTo: point?.speaker ?? null, attempts: attempt + 1, guard: guardLog.join(" ") };
    }
    // A repeat is still better than the moderator stepping in.
    if (repeated) return { kind: "turn", turn: repeated, replyTo: point?.speaker ?? null, attempts: MAX_REGENERATIONS + 1, guard: guardLog.join(" ") };
    return { kind: "fallback", attempts: MAX_REGENERATIONS + 1, guard: guardLog.join(" ") };
  }

  /**
   * The point the next speaker answers. In a round you started (by writing),
   * every speaker answers you. Otherwise it's the latest line by anyone but the
   * moderator; null when the meeting is just opening.
   */
  private pointToAnswer(): { speaker: Speaker; text: string } | null {
    const lines = this.sql<{ speaker: string; content: string }>`
      SELECT speaker, content FROM messages WHERE kind = 'say' ORDER BY seq DESC LIMIT 12`;
    let i = 0;
    let latest: { speaker: Speaker; text: string } | null = null;
    // This round: back to the last moderator line.
    for (; i < lines.length && lines[i]!.speaker !== "moderator"; i++) {
      const line = { speaker: lines[i]!.speaker as Speaker, text: lines[i]!.content };
      if (line.speaker === "user") return line;
      latest ??= line;
    }
    if (latest) return latest;
    // A new round with nothing said yet ("Let them continue"): pick up the last line before the moderator spoke.
    for (; i < lines.length; i++) {
      if (lines[i]!.speaker !== "moderator") return { speaker: lines[i]!.speaker as Speaker, text: lines[i]!.content };
    }
    return null;
  }

  /** The blind spots you haven't found yet: the only ones that still need guarding. */
  private hiddenSpots(bp: ScenarioBlueprint): BlindSpot[] {
    const found = new Set(this.state.uncovered.map((u) => u.id));
    return bp.targetBlindSpots.filter((s) => !found.has(s.id));
  }

  /**
   * Is this text a spoiler? Only blind spots you haven't found count. If it
   * touches one while the judge is still reading your message, wait for the
   * judge: you may have just raised that blind spot yourself, and a speaker
   * should be able to answer you about it.
   */
  private async checkSpoilers(text: string, bp: ScenarioBlueprint, signal: AbortSignal): Promise<GuardVerdict> {
    const hidden = this.hiddenSpots(bp);
    const verdict = await this.guardAgainst(text, hidden, signal);
    if (!verdict.leak || this.pendingJudgements() === 0) return verdict;
    await this.judgementsSettled(signal);
    const stillHidden = this.hiddenSpots(bp);
    return stillHidden.length < hidden.length ? this.guardAgainst(text, stillHidden, signal) : verdict;
  }

  /** Free phrase match first; the guard model only runs when that finds nothing. Fails closed. */
  private async guardAgainst(text: string, spots: BlindSpot[], signal: AbortSignal): Promise<GuardVerdict> {
    if (spots.length === 0) return { leak: false, ids: [], source: "terms" };
    const termHits = findLeakTerms(text, spots);
    if (termHits.length > 0) return { leak: true, ids: termHits, source: "terms" };

    const ids = spots.map((s) => s.id);
    for (let i = 0; i < 2; i++) {
      const r = await this.models.text("guard", { ...guardPrompt(spots, text), abortSignal: signal });
      const parsed = parseGuardReply(r.value, ids);
      if (parsed) return { ...parsed, source: "model" };
    }
    return { leak: true, ids: [], source: "model_unreadable" };
  }

  /** Wait until every message you sent has been judged, or JUDGE_WAIT_MS passes. */
  private async judgementsSettled(signal: AbortSignal) {
    const until = Date.now() + JUDGE_WAIT_MS;
    while (this.pendingJudgements() > 0 && Date.now() < until) {
      if (signal.aborted) throw abortError();
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (signal.aborted) throw abortError();
  }

  // -------------------------------------------------------------------------
  // Hints. They come from the moderator, outside the debate: speakers and the
  // judge never see them.
  // -------------------------------------------------------------------------

  /** Keep going on the blind spot you already had a hint for; otherwise start on the next hidden one. */
  private pickHintTarget(bp: ScenarioBlueprint): { spot: BlindSpot; level: 1 | 2 } | null {
    const used = this.hintCounts();
    const open = this.hiddenSpots(bp).filter((s) => (used[s.id] ?? 0) < HINTS_PER_SPOT);
    const spot = open.find((s) => (used[s.id] ?? 0) > 0) ?? open[0];
    if (!spot) return null;
    return { spot, level: (used[spot.id] ?? 0) === 0 ? 1 : 2 };
  }

  /** Why a drafted hint can't be shown, or null if it's fine. */
  private hintProblem(text: string, spot: BlindSpot, bp: ScenarioBlueprint): string | null {
    if (normalize(text).includes(normalize(spot.concept)) || findLeakTerms(text, [spot]).length > 0) {
      return "it used one of the banned words";
    }
    const others = this.hiddenSpots(bp).filter((s) => s.id !== spot.id);
    if (findLeakTerms(text, others).length > 0) return "it pointed at a different weakness";
    return null;
  }

  private async writeHint(spot: BlindSpot, level: 1 | 2) {
    try {
      const bp = this.blueprint();
      if (!bp) return;
      const earlierHints = this.sql<{ content: string }>`
        SELECT content FROM messages WHERE kind = 'hint' AND data = ${spot.id} ORDER BY seq`.map((r) => r.content);
      let hint: string | null = null;
      let problem: string | undefined;
      try {
        for (let attempt = 0; attempt < 2 && !hint; attempt++) {
          const r = await this.models.structured(
            "hint",
            HintSchema,
            hintPrompt({
              title: bp.title,
              publicBrief: bp.publicBrief,
              target: spot,
              level,
              earlierHints,
              transcript: this.recentTranscript(10),
              retryBecause: problem,
            }),
          );
          const draft = limitSentences(r.value.hint, 2);
          problem = this.hintProblem(draft, spot, bp) ?? undefined;
          if (!problem) hint = draft;
        }
      } catch (err) {
        console.error("hint model failed", err);
        const friendly = this.noteModelError(err);
        if (this.dailyBudgetSpent) {
          this.patch({ error: friendly ?? "There's no model time left for hints." });
          return;
        }
      }
      // The meeting may have ended while the hint was being written.
      const phase = this.moderator().phase;
      if (phase !== "debating" && phase !== "awaiting_user") return;
      this.setMeta("hints", { ...this.hintCounts(), [spot.id]: level });
      this.addMessage("moderator", hint ?? FALLBACK_HINTS[level], { kind: "hint", data: spot.id });
      this.patch({ hintsUsed: this.state.hintsUsed + 1 });
    } catch (err) {
      console.error("hint failed", err);
      this.patch({ error: "Couldn't write a hint. Try again." });
    } finally {
      this.patch({ hinting: false });
    }
  }

  private hintCounts(): Record<string, number> {
    return this.getMeta<Record<string, number>>("hints") ?? {};
  }

  // -------------------------------------------------------------------------
  // Shadow judge and debrief (run from the agent's durable queue, one at a
  // time, in the order they were queued: every message sent before the
  // meeting ended is judged before the debrief is written)
  // -------------------------------------------------------------------------

  async judgeUserMessage(payload: { messageId: string }) {
    try {
      const bp = this.blueprint();
      const row = this.sql<{ content: string }>`SELECT content FROM messages WHERE id = ${payload.messageId} AND speaker = 'user'`[0];
      if (!row || this.isJudged(payload.messageId)) return;
      // A message sent while the meeting was open still counts after it ends, until the debrief is written.
      if (!bp || this.state.debrief) {
        this.markJudged(payload.messageId, "skipped");
        return;
      }

      let verdictJson = "error";
      let acceptedJson = "{}";
      try {
        const r = await this.models.structured("judge", JudgeVerdictSchema, {
          ...judgePrompt({
            blueprint: bp,
            alreadyUncovered: this.state.uncovered.map((u) => u.id),
            transcript: this.recentTranscript(8),
            userText: row.content,
          }),
          tag: row.content,
        });
        verdictJson = JSON.stringify(r.value);

        const accepted = acceptJudgeVerdict(r.value, {
          userText: row.content,
          blindSpotIds: bp.targetBlindSpots.map((s) => s.id),
          alreadyUncovered: this.state.uncovered.map((u) => u.id),
          existingDecisions: this.state.decisions.map((d) => d.summary),
        });
        acceptedJson = JSON.stringify(accepted);

        // Only the found blind spots' names become public.
        const hints = this.hintCounts();
        const uncovered = [
          ...this.state.uncovered,
          ...accepted.uncoveredIds.map((id) => ({
            id,
            concept: bp.targetBlindSpots.find((s) => s.id === id)!.concept,
            hints: hints[id] ?? 0,
          })),
        ];
        const decisions = [...this.state.decisions, ...accepted.decisions.map((d) => ({ id: crypto.randomUUID(), ...d }))];
        this.patch({
          uncovered,
          decisions,
          progressScore: progressScore(uncovered, bp.targetBlindSpots.length, decisions.length),
          notesPending: this.state.notesPending + accepted.uncoveredIds.length,
        });
        // Each find gets a write-up, queued ahead of the debrief so the debrief can show it.
        for (const spotId of accepted.uncoveredIds) {
          try {
            await this.queue("writeNote", { spotId, messageId: payload.messageId }, { retry: { maxAttempts: 1 } });
          } catch (err) {
            console.error("couldn't queue the write-up", err);
            this.patch({ notesPending: Math.max(0, this.state.notesPending - 1) });
          }
        }
        if (uncovered.length >= bp.targetBlindSpots.length) await this.finishMeeting("all_uncovered");
      } catch (err) {
        console.error("judge failed", err);
        const friendly = this.noteModelError(err);
        if (friendly) this.patch({ error: friendly });
      }
      this.markJudged(payload.messageId, verdictJson, acceptedJson);
    } finally {
      this.patch({ judging: this.pendingJudgements() > 0 });
    }
  }

  /** The write-up of a blind spot you found, posted to the transcript. */
  async writeNote(payload: { spotId: string; messageId: string }) {
    try {
      const bp = this.blueprint();
      const spot = bp?.targetBlindSpots.find((s) => s.id === payload.spotId);
      if (!bp || !spot || this.hasNote(spot.id) || this.dailyBudgetSpent) return;
      const traineeWords = this.sql<{ content: string }>`SELECT content FROM messages WHERE id = ${payload.messageId}`[0]?.content ?? "";
      const hidden = this.hiddenSpots(bp);
      const r = await this.models.structured(
        "note",
        BlindSpotNoteSchema,
        notePrompt({ title: bp.title, publicBrief: bp.publicBrief, spot, traineeWords, stillHidden: hidden }),
      );
      const note: PublicNote = { spotId: spot.id, concept: spot.concept, ...scrubNote(r.value, this.hiddenSpots(bp)) };
      this.addMessage("moderator", `Blind spot found: ${spot.concept}`, { kind: "note", note });
    } catch (err) {
      console.error("write-up failed", err);
      this.noteModelError(err);
    } finally {
      this.patch({ notesPending: Math.max(0, this.state.notesPending - 1) });
    }
  }

  async generateDebrief() {
    if (this.state.debrief) return;
    try {
      const bp = this.blueprint();
      if (!bp) {
        this.patch({ debriefPending: false });
        return;
      }
      const uncoveredIds = this.state.uncovered.map((u) => u.id);
      let debrief: Debrief | null = null;
      let error: string | null = null;
      try {
        const r = await this.models.structured(
          "debrief",
          DebriefSchema,
          debriefPrompt({
            blueprint: bp,
            uncoveredIds,
            hints: this.hintCounts(),
            decisions: this.state.decisions,
            transcript: this.recentTranscript(40),
          }),
        );
        debrief = r.value;
      } catch (err) {
        console.error("debrief model failed", err);
        error = this.noteModelError(err) ?? "The written feedback failed, but here is everything that was hidden.";
      }

      // The reveal doesn't depend on the model: it comes straight from the private tables.
      const found = new Set(uncoveredIds);
      const flaws = this.sql<{ speaker: string; intentional_flaw: string | null }>`
        SELECT speaker, intentional_flaw FROM turn_meta ORDER BY rowid`;
      const pub: PublicDebrief = {
        scores: debrief
          ? {
              criticalThinking: debrief.criticalThinking,
              tradeOffReasoning: debrief.tradeOffReasoning,
              communicationClarity: debrief.communicationClarity,
            }
          : null,
        strongestMoment: debrief?.strongestMoment ?? "",
        nextTimeTry: debrief?.nextTimeTry ?? [],
        blindSpots: bp.targetBlindSpots.map((s) => ({
          id: s.id,
          concept: s.concept,
          description: s.description,
          uncoveredByUser: found.has(s.id),
          hints: this.hintCounts()[s.id] ?? 0,
          whyItMatters: found.has(s.id) ? null : (debrief?.missedExplanations.find((m) => m.blindSpotId === s.id)?.whyItMatters ?? null),
        })),
        personaFlaws: SPEAKER_ROLES.map((role) => ({
          speaker: role,
          flaws: [...new Set(flaws.filter((f) => f.speaker === role && f.intentional_flaw).map((f) => f.intentional_flaw!.trim()))],
        })),
      };
      this.patch({ debrief: pub, debriefPending: false, error });
    } catch (err) {
      console.error("debrief failed", err);
      this.patch({ debriefPending: false, error: "Couldn't put the debrief together." });
    }
  }

  private async finishMeeting(reason: EndReason): Promise<boolean> {
    const next = this.transition({ type: "end" });
    if (!next) return false;
    this.inFlight?.abort();
    this.addMessage("moderator", moderatorLines.end(reason));
    this.patch({ speakingNow: null, debriefPending: true });
    try {
      await this.queue("generateDebrief", {}, { retry: { maxAttempts: 1 } });
    } catch (err) {
      console.error("couldn't queue the debrief", err);
      this.runInBackground(() => this.generateDebrief());
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // Budgets
  // -------------------------------------------------------------------------

  private get limits(): Limits {
    return limitsFrom(this.env);
  }

  private get budget() {
    return this.env.DailyBudget.getByName("global");
  }

  /** Why the meeting has to wrap up before the next speaker call, if it does. */
  private budgetReason(): EndReason | null {
    if (this.dailyBudgetSpent) return "daily_budget";
    if (this.state.usage.estimatedNeurons >= this.limits.meetingNeuronCap) return "meeting_budget";
    return null;
  }

  /** Records one model request: in this meeting's log, in the public usage, and in the app-wide budget. */
  private async onModelUsage(u: UsageReport) {
    this.sql`INSERT INTO usage_log (role, model, input_tokens, output_tokens, neurons, ts)
      VALUES (${u.role}, ${u.model}, ${u.inputTokens}, ${u.outputTokens}, ${u.neurons}, ${Date.now()})`;
    const total = this.state.usage;
    this.patch({
      usage: {
        calls: total.calls + 1,
        inputTokens: total.inputTokens + u.inputTokens,
        outputTokens: total.outputTokens + u.outputTokens,
        estimatedNeurons: Math.round(total.estimatedNeurons + u.neurons),
      },
    });
    try {
      const { exhausted } = await this.budget.recordNeurons(u.neurons, this.limits);
      if (exhausted) this.dailyBudgetSpent = true;
    } catch (err) {
      console.error("couldn't report usage to the daily budget", err);
    }
  }

  /** The friendly text for a model error; also tells the app-wide budget when the allowance ran out. */
  private noteModelError(err: unknown): string | null {
    if (isAllowanceExhausted(err)) {
      this.dailyBudgetSpent = true;
      this.budget.markExhausted().catch((e: unknown) => console.error("couldn't mark the budget exhausted", e));
    }
    return friendlyAIError(err);
  }

  private async releaseSlot() {
    try {
      await this.budget.releaseMeeting(this.name);
    } catch (err) {
      console.error("couldn't give the meeting slot back", err);
    }
  }

  // -------------------------------------------------------------------------
  // Storage
  // -------------------------------------------------------------------------

  /**
   * Schema changes, applied in order and recorded in `meta.schema_version`.
   * Never edit a step that has shipped: add a new one.
   */
  private migrate() {
    this.sql`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
    const steps: Array<() => void> = [
      // 1: the original tables.
      () => {
        this.sql`CREATE TABLE IF NOT EXISTS messages (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT UNIQUE NOT NULL,
          speaker TEXT NOT NULL,
          content TEXT NOT NULL,
          attack TEXT,
          ts INTEGER NOT NULL,
          epoch INTEGER NOT NULL
        )`;
        this.sql`CREATE TABLE IF NOT EXISTS turn_meta (
          message_id TEXT PRIMARY KEY,
          speaker TEXT NOT NULL,
          intentional_flaw TEXT,
          guard_attempts INTEGER NOT NULL,
          guard_result TEXT NOT NULL
        )`;
        this.sql`CREATE TABLE IF NOT EXISTS judge_results (
          message_id TEXT PRIMARY KEY,
          verdict TEXT NOT NULL,
          accepted TEXT NOT NULL,
          ts INTEGER NOT NULL
        )`;
        this.sql`CREATE TABLE IF NOT EXISTS usage_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          role TEXT NOT NULL,
          model TEXT NOT NULL,
          input_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL,
          neurons REAL NOT NULL,
          ts INTEGER NOT NULL
        )`;
      },
      // 2: messages.epoch was written but never read.
      () => {
        this.sql`ALTER TABLE messages DROP COLUMN epoch`;
      },
      // 3: hints and blind spot write-ups share the transcript; speakers say whose point they answer.
      () => {
        this.sql`ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'say'`;
        this.sql`ALTER TABLE messages ADD COLUMN reply_to TEXT`;
        this.sql`ALTER TABLE messages ADD COLUMN data TEXT`;
      },
    ];
    const from = this.getMeta<number>("schema_version") ?? 0;
    for (let v = from; v < steps.length; v++) {
      steps[v]!();
      this.setMeta("schema_version", v + 1);
    }
  }

  private async scheduleExpiry() {
    if (this.getMeta<boolean>("expiry_scheduled")) return;
    await this.schedule(EXPIRE_AFTER_SECONDS, "expireMeeting");
    this.setMeta("expiry_scheduled", true);
  }

  /** After a restart, a user message with no judge result and no queued judge task will never be judged. */
  private async settleLostJudgements() {
    for (const { id } of this.sql<{ id: string }>`SELECT m.id FROM messages m
      LEFT JOIN judge_results j ON j.message_id = m.id
      WHERE m.speaker = 'user' AND j.message_id IS NULL`) {
      const queued = await this.getQueues("messageId", id);
      if (queued.length === 0) this.markJudged(id, "skipped");
    }
    this.patch({ judging: this.pendingJudgements() > 0 });
  }

  /** After a restart, count the write-ups still queued, so the board doesn't wait for one that will never come. */
  private async settleLostNotes() {
    if (this.state.notesPending === 0) return;
    let queued = 0;
    for (const u of this.state.uncovered) {
      if (!this.hasNote(u.id)) queued += (await this.getQueues("spotId", u.id)).length > 0 ? 1 : 0;
    }
    this.patch({ notesPending: queued });
  }

  private get models(): ModelClient {
    this.client ??= createModelClient(this.env, {
      sessionAffinity: this.sessionAffinity,
      onUsage: (u) => this.onModelUsage(u),
    });
    return this.client;
  }

  /** Read-modify-write with no await in between, so concurrent tasks can't overwrite each other. */
  private patch(partial: Partial<PublicMeetingState>) {
    this.setState({ ...this.state, ...partial });
  }

  private getMeta<T>(key: string): T | null {
    const row = this.sql<{ value: string }>`SELECT value FROM meta WHERE key = ${key}`[0];
    return row ? (JSON.parse(row.value) as T) : null;
  }

  private setMeta(key: string, value: unknown) {
    const json = JSON.stringify(value);
    this.sql`INSERT INTO meta (key, value) VALUES (${key}, ${json})
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
  }

  private blueprint(): ScenarioBlueprint | null {
    return this.getMeta<ScenarioBlueprint>("blueprint");
  }

  private moderator(): ModeratorState {
    return this.getMeta<ModeratorState>("moderator") ?? INITIAL_MODERATOR;
  }

  private saveModerator(m: ModeratorState) {
    this.setMeta("moderator", m);
    this.patch({ phase: m.phase, tensionCount: m.tensionCount, round: m.rounds, epoch: m.epoch });
  }

  /** Apply a moderator event; returns the new state, or null if the event didn't apply. */
  private transition(event: ModeratorEvent): ModeratorState | null {
    const before = this.moderator();
    const after = reduce(before, event);
    if (after === before) return null;
    this.saveModerator(after);
    return after;
  }

  /**
   * Store a message and send it to every browser. `data` is private (a hint's
   * blind spot id); a note is public and goes out with the message.
   */
  private addMessage(
    speaker: Speaker,
    content: string,
    extra: { kind?: MessageKind; replyTo?: Speaker | null; note?: PublicNote; data?: string } = {},
  ): PublicMessage {
    const id = crypto.randomUUID();
    const ts = Date.now();
    const kind = extra.kind ?? "say";
    const replyTo = extra.replyTo ?? null;
    const data = extra.note ? JSON.stringify(extra.note) : (extra.data ?? null);
    const seq = this.sql<{ seq: number }>`INSERT INTO messages (id, speaker, content, attack, ts, kind, reply_to, data)
      VALUES (${id}, ${speaker}, ${content}, ${null}, ${ts}, ${kind}, ${replyTo}, ${data}) RETURNING seq`[0]!.seq;
    const message: PublicMessage = { id, seq, speaker, content, attack: null, ts, kind, replyTo, note: extra.note ?? null };
    this.send({ type: "archarena:turn", message });
    return message;
  }

  /** The debate itself, without hints or write-ups: what speakers, the judge and the debrief read. */
  private recentTranscript(limit: number): TranscriptLine[] {
    return this.sql<{ speaker: string; content: string; attack: string | null }>`
      SELECT speaker, content, attack FROM messages WHERE kind = 'say' ORDER BY seq DESC LIMIT ${limit}`
      .reverse()
      .map((r) => ({ speaker: r.speaker as Speaker, content: r.content, attack: r.attack }));
  }

  /** A speaker's own latest lines, newest first. */
  private ownLines(speaker: SpeakerRole, limit: number): string[] {
    return this.sql<{ content: string }>`
      SELECT content FROM messages WHERE kind = 'say' AND speaker = ${speaker} ORDER BY seq DESC LIMIT ${limit}`.map((r) => r.content);
  }

  private hasNote(spotId: string): boolean {
    return this.sql<{ data: string | null }>`SELECT data FROM messages WHERE kind = 'note'`.some(
      (r) => r.data !== null && (JSON.parse(r.data) as PublicNote).spotId === spotId,
    );
  }

  private isJudged(messageId: string): boolean {
    return (this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM judge_results WHERE message_id = ${messageId}`[0]?.n ?? 0) > 0;
  }

  private markJudged(messageId: string, verdict: string, accepted = "{}") {
    this.sql`INSERT OR REPLACE INTO judge_results (message_id, verdict, accepted, ts)
      VALUES (${messageId}, ${verdict}, ${accepted}, ${Date.now()})`;
  }

  private pendingJudgements(): number {
    return (
      this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM messages m
        LEFT JOIN judge_results j ON j.message_id = m.id
        WHERE m.speaker = 'user' AND j.message_id IS NULL`[0]?.n ?? 0
    );
  }

  private send(event: ServerEvent) {
    this.broadcast(JSON.stringify(event));
  }

  /** Keep the Durable Object in memory while background work runs. */
  private runInBackground(fn: () => Promise<void>) {
    this.keepAliveWhile(fn).catch((err) => console.error("background task failed", err));
  }
}
