import { Agent, callable, type Connection } from "agents";
import type { Reservation } from "./budget";
import { retryUntil, settle, waitFor, type Settled } from "./async";
import { auditBlueprint, dropLeakyFocusAreas, guard, MAX_REGENERATIONS, type GuardVerdict } from "./guardrail";
import { acceptJudgeVerdict } from "./judge";
import { limitsFrom, type Limits } from "./limits";
import {
  addUsage,
  budgetReason,
  credit,
  hiddenSpots,
  hintProblem,
  HINTS_PER_SPOT,
  pickHintTarget,
  pointToAnswer,
  publicDebrief,
  quotaMessage,
  scrubNote,
  spokenText,
  tidyTurn,
} from "./meeting";
import { createModelClient, friendlyAIError, isAllowanceExhausted, isTimeout, type ModelClient, type UsageReport } from "./models";
import { isOpen, moderatorLines, nextSpeaker, reduce, type EndReason, type ModeratorEvent, type ModeratorState } from "./moderator";
import {
  debriefPrompt,
  FALLBACK_HINTS,
  hintPrompt,
  judgePrompt,
  notePrompt,
  scenarioPrompt,
  speakerPrompt,
  type SpeakerRetry,
} from "./prompts";
import {
  BlindSpotNoteSchema,
  DebriefSchema,
  HintSchema,
  INITIAL_PUBLIC_STATE,
  JudgeVerdictSchema,
  MessageInputSchema,
  parseInput,
  ScenarioBlueprintSchema,
  SpeakerTurnSchema,
  TopicInputSchema,
  type BlindSpot,
  type PublicMeetingState,
  type PublicMessage,
  type ScenarioBlueprint,
  type ServerEvent,
  type Speaker,
  type SpeakerRole,
  type SpeakerTurn,
} from "./schemas";
import { createStore, type NewMessage } from "./store";
import { cleanLead, cleanTitle, limitSentences, overlap, REPEAT_THRESHOLD } from "./text";

type TurnOutcome =
  | { kind: "turn"; turn: SpeakerTurn; replyTo: Speaker | null; attempts: number; guard: string }
  | { kind: "fallback"; attempts: number; guard: string };

/** Tasks that run on the agent's durable queue, one at a time, in the order they were queued. */
type QueuedTask = "judgeUserMessage" | "writeNote" | "generateDebrief";

/**
 * How long a speaker's draft waits for the judge when it touches a blind spot
 * you may have just raised: once the judge credits it, it's no longer secret.
 */
const JUDGE_WAIT_MS = 25_000;

/** A meeting deletes itself (storage and all) this long after it was first opened. */
const EXPIRE_AFTER_SECONDS = 7 * 24 * 60 * 60;

/** The outcome of `run`, with a failure (even one thrown before it returns a promise) logged instead of thrown. */
async function attempt<T>(what: string, run: () => PromiseLike<T> | T): Promise<Settled<T>> {
  const r = await settle(run);
  if (!r.ok) console.error(what, r.error);
  return r;
}

/**
 * One architecture review meeting. The instance name is the meeting id.
 *
 * What the browser can see is only `PublicMeetingState` (synced) and what the
 * callable methods return. The blueprint, the blind spots and each turn's
 * intentional flaw live in private SQLite tables until the debrief.
 *
 * The rules are pure functions (`moderator.ts`, `meeting.ts`, `judge.ts`,
 * `guardrail.ts`); every query is in `store.ts`. This class wires them to the
 * models, the clients and the Durable Object's lifecycle.
 */
export class MeetingRoomAgent extends Agent<Env, PublicMeetingState> {
  override initialState = INITIAL_PUBLIC_STATE;

  private readonly store = createStore(this.ctx.storage);
  /** Cancels the model call in flight; interrupting aborts it. */
  private inFlight: AbortController | null = null;
  private client: ModelClient | null = null;
  /** Set when the app-wide budget says to stop calling models today. */
  private dailyBudgetSpent = false;

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  override async onStart() {
    this.store.migrate();
    // Fill in public fields added since this meeting was created and the current limits; a hint lost in a restart won't come.
    this.patch({ ...INITIAL_PUBLIC_STATE, ...this.state, maxRounds: this.limits.maxRounds, meetingNeuronCap: this.limits.meetingNeuronCap, hinting: false });
    await this.scheduleExpiry();
    await this.settleLostWork();
    if (this.state.preparing) {
      this.patch({ preparing: false, error: "Preparing the meeting was interrupted. Start it again." });
      await this.releaseSlot();
    }
    // Pick up where a restart (deploy, eviction) left off.
    const { phase, epoch } = this.store.moderator();
    if (phase === "debating") this.runInBackground(() => this.runDebate(epoch));
    if (phase === "debrief" && !this.state.debrief) this.runInBackground(() => this.generateDebrief());
  }

  /** Clients can read state but never write it: only the server changes the meeting. */
  override validateStateChange(_next: PublicMeetingState, source: Connection | "server") {
    if (source !== "server") throw new Error("Meeting state is read-only for clients.");
  }

  /** Scheduled at first open: a meeting and its storage are deleted a week later. */
  async expireMeeting() {
    await this.destroy();
  }

  // ---------------------------------------------------------------------------
  // Methods the browser calls
  // ---------------------------------------------------------------------------

  @callable()
  async startMeeting(topic: unknown): Promise<{ ok: true }> {
    const t = parseInput(TopicInputSchema, topic);
    if (this.state.phase !== "setup" || this.state.preparing) throw new Error("This meeting has already started.");
    // Claim the meeting before awaiting anything, so a double click can't start it twice.
    this.patch({ preparing: true, topic: t, error: null });
    const reserved = await attempt<Reservation>("couldn't reach the daily budget", () => this.budget.reserveMeeting(this.name, this.limits));
    const refusal = !reserved.ok
      ? "Couldn't check today's meeting allowance. Try again in a moment."
      : !reserved.value.ok
        ? quotaMessage(reserved.value, Date.now())
        : null;
    if (refusal) {
      this.patch({ preparing: false, topic: null });
      throw new Error(refusal);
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
    const { id } = this.addMessage("user", t);
    this.patch({ speakingNow: null, error: null, judging: true });
    if (!(await this.enqueue("judgeUserMessage", { messageId: id }))) {
      this.store.markJudged(id, "skipped");
      this.patch({ judging: this.store.pendingJudgements() > 0 });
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
    if (!this.transition({ type: "interrupt" })) return { ok: false };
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
    if (!isOpen(this.store.moderator().phase)) throw new Error("Hints are only available while the meeting is running.");
    if (this.state.hinting) throw new Error("A hint is already on its way.");
    const bp = this.store.blueprint();
    if (!bp) throw new Error("The meeting isn't ready yet.");
    const target = pickHintTarget(this.hidden(bp), this.store.hintCounts());
    if (!target) throw new Error("You've used every hint. Keep digging, or end the meeting to see what was hidden.");
    if (this.budgetReason()) throw new Error("There's no model time left for hints in this meeting.");
    this.patch({ hinting: true, error: null });
    this.runInBackground(() => this.writeHint(bp, target.spot, target.level));
    return { ok: true };
  }

  @callable()
  async getHistory(): Promise<PublicMessage[]> {
    return this.store.history();
  }

  // ---------------------------------------------------------------------------
  // Setup: generate the hidden blueprint
  // ---------------------------------------------------------------------------

  private async prepareMeeting(topic: string) {
    try {
      const draft = async (problems: string[] = []): Promise<ScenarioBlueprint> => {
        const { value } = await this.models.structured("scenario", ScenarioBlueprintSchema, scenarioPrompt(topic, problems));
        // The app assigns the ids; the model's own ids are not trusted.
        return dropLeakyFocusAreas({
          ...value,
          title: cleanTitle(value.title) || topic,
          publicBrief: cleanLead(value.publicBrief),
          targetBlindSpots: value.targetBlindSpots.map((s, i) => ({ ...s, id: `bs${i + 1}` })),
        });
      };
      const leaks = (bp: ScenarioBlueprint) => {
        const problems = auditBlueprint(bp);
        return problems.length > 0 ? problems : null;
      };
      const blueprint = await retryUntil(2, draft, leaks);
      if (!blueprint) return await this.abandonSetup("Couldn't write a scenario that keeps its secrets. Try again or pick another topic.");

      this.store.setMeta("blueprint", blueprint);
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
      if (this.store.moderator().phase === "setup") await this.abandonSetup(this.noteModelError(err) ?? "Couldn't prepare the meeting. Try again.");
    }
  }

  /** A meeting that never began goes back to setup and gives its slot back. */
  private async abandonSetup(error: string) {
    this.patch({ preparing: false, topic: null, error });
    await this.releaseSlot();
  }

  // ---------------------------------------------------------------------------
  // The debate loop. Every write checks the epoch first, so work started
  // before an interrupt, a new round or the end is thrown away instead of
  // published. Interrupt, a new message and ending all bump the epoch before
  // they abort the call in flight, which is how an abort is told apart from
  // a failure.
  // ---------------------------------------------------------------------------

  private async runDebate(epoch: number) {
    try {
      while (await this.takeTurn(epoch));
    } catch (err) {
      // Interrupted, a new round, or the meeting ended: nothing went wrong.
      if (this.store.moderator().epoch !== epoch) return;
      console.error("debate failed", err);
      this.transition({ type: "interrupt" });
      const friendly = isTimeout(err) ? "A speaker took too long to answer." : this.noteModelError(err);
      this.patch({ speakingNow: null, error: `${friendly ?? "A speaker failed to answer."} The floor is yours.` });
    }
  }

  /** One speaker's turn. Resolves whether the debate goes on without you. */
  private async takeTurn(epoch: number): Promise<boolean> {
    const mod = this.store.moderator();
    const speaker = mod.epoch === epoch ? nextSpeaker(mod) : null;
    if (!speaker) return false;
    const over = this.budgetReason();
    if (over) {
      await this.finishMeeting(over);
      return false;
    }

    this.patch({ speakingNow: speaker });
    const outcome = await this.cancellable((signal) => this.produceTurn(speaker, signal));
    if (this.store.moderator().epoch !== epoch) return false;

    if (outcome.kind === "turn") {
      const { id } = this.addMessage(speaker, spokenText(outcome.turn), { replyTo: outcome.replyTo });
      this.store.addTurnMeta(id, speaker, outcome.turn.intentionalFlaw, outcome.attempts, outcome.guard);
    } else {
      this.addMessage("moderator", moderatorLines.fallback(speaker));
    }

    const after = this.transition({ type: "speaker_done", speaker });
    this.patch({ speakingNow: null });
    if (after?.phase !== "awaiting_user") return true;
    if (after.rounds >= this.limits.maxRounds) await this.finishMeeting("rounds");
    else this.addMessage("moderator", moderatorLines.pause(after.rounds));
    return false;
  }

  /** Runs a model call that Interrupt, a new round or the end of the meeting can cancel. */
  private async cancellable<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    this.inFlight = controller;
    try {
      return await run(controller.signal);
    } finally {
      if (this.inFlight === controller) this.inFlight = null;
    }
  }

  /**
   * Generate one speaker turn, check it for spoilers, and regenerate if it
   * leaks. A draft that only restates the speaker's earlier proposal gets one
   * more try too; if every later draft leaks, the repeat is still used.
   */
  private async produceTurn(speaker: SpeakerRole, signal: AbortSignal): Promise<TurnOutcome> {
    const bp = this.store.blueprint();
    if (!bp) throw new Error("No blueprint");
    const point = pointToAnswer(this.store.recentLines(12));
    const replyTo = point?.speaker ?? null;
    // Answering you: your own words can't be a spoiler, only what the draft adds to them.
    const alreadySaid = point?.speaker === "user" ? point.text : "";
    const ownEarlier = this.store.ownLines(speaker, 4);

    // Speakers get the public brief, their own card and the blind spots you've already found, never the hidden ones.
    const draft = async (retry: SpeakerRetry): Promise<SpeakerTurn> => {
      const prompt = speakerPrompt({
        role: speaker,
        title: bp.title,
        publicBrief: bp.publicBrief,
        card: bp.personaCards[speaker],
        transcript: this.store.transcript(12),
        decisions: this.state.decisions,
        pointToAnswer: point,
        ownEarlier,
        acceptedConcerns: this.state.uncovered.map((u) => u.concept),
        retry,
      });
      const { value } = await this.models.structured("speaker", SpeakerTurnSchema, { ...prompt, abortSignal: signal, tag: speaker });
      return tidyTurn(value, point !== null);
    };

    const attemptTurn = async (n: number, retry: SpeakerRetry, repeated: SpeakerTurn | null, log: string[]): Promise<TurnOutcome> => {
      if (n > MAX_REGENERATIONS) {
        const guardLog = log.join(" ");
        return repeated ? { kind: "turn", turn: repeated, replyTo, attempts: n, guard: guardLog } : { kind: "fallback", attempts: n, guard: guardLog };
      }
      const turn = await draft(retry);
      const verdict = await this.checkSpoilers(spokenText(turn), bp, signal, alreadySaid);
      if (verdict.leak) {
        const why = `leak:${verdict.source}:${verdict.ids.join(",")}`;
        // Kept privately, so a fallback can be traced to the drafts and the verdicts behind it.
        this.store.addDraft(speaker, n, spokenText(turn), why);
        return attemptTurn(n + 1, { kind: "leak" }, repeated, [...log, why]);
      }
      const checked = [...log, `clean:${verdict.source}`];
      const earlier = repeated ? undefined : ownEarlier.find((line) => overlap(turn.proposal, line) >= REPEAT_THRESHOLD);
      if (earlier && n < MAX_REGENERATIONS) return attemptTurn(n + 1, { kind: "repeat", earlier }, turn, [...checked, "repeat"]);
      return { kind: "turn", turn, replyTo, attempts: n + 1, guard: checked.join(" ") };
    };

    return attemptTurn(0, null, null, []);
  }

  /**
   * Is this text a spoiler? Only blind spots you haven't found count, and only
   * what the text adds to the message of yours it answers. If it
   * touches one while the judge is still reading your message, wait for the
   * judge: you may have just raised that blind spot yourself, and a speaker
   * should be able to answer you about it.
   */
  private async checkSpoilers(text: string, bp: ScenarioBlueprint, signal: AbortSignal, alreadySaid: string): Promise<GuardVerdict> {
    const hidden = this.hidden(bp);
    const verdict = await guard(this.models, text, hidden, signal, alreadySaid);
    if (!verdict.leak || this.store.pendingJudgements() === 0) return verdict;
    await waitFor(() => this.store.pendingJudgements() === 0, { timeoutMs: JUDGE_WAIT_MS, signal });
    const stillHidden = this.hidden(bp);
    return stillHidden.length < hidden.length ? guard(this.models, text, stillHidden, signal, alreadySaid) : verdict;
  }

  // ---------------------------------------------------------------------------
  // Hints. They come from the moderator, outside the debate: speakers and the
  // judge never see them.
  // ---------------------------------------------------------------------------

  private async writeHint(bp: ScenarioBlueprint, spot: BlindSpot, level: 1 | 2) {
    try {
      const earlierHints = this.store.hintsFor(spot.id);
      const draft = async (retryBecause?: string) => {
        const prompt = hintPrompt({
          title: bp.title,
          publicBrief: bp.publicBrief,
          target: spot,
          level,
          earlierHints,
          transcript: this.store.transcript(10),
          retryBecause,
        });
        return limitSentences((await this.models.structured("hint", HintSchema, prompt)).value.hint, 2);
      };
      const others = () => this.hidden(bp).filter((s) => s.id !== spot.id);
      const drafted = await attempt("hint model failed", () => retryUntil(2, draft, (hint) => hintProblem(hint, spot, others())));
      if (!drafted.ok) {
        const friendly = this.noteModelError(drafted.error);
        if (this.dailyBudgetSpent) return this.patch({ error: friendly ?? "There's no model time left for hints." });
      }
      // The meeting may have ended while the hint was being written.
      if (!isOpen(this.store.moderator().phase)) return;
      this.store.setMeta("hints", { ...this.store.hintCounts(), [spot.id]: level });
      this.addMessage("moderator", (drafted.ok ? drafted.value : null) ?? FALLBACK_HINTS[level], { kind: "hint", data: spot.id });
      this.patch({ hintsUsed: this.state.hintsUsed + 1 });
    } catch (err) {
      console.error("hint failed", err);
      this.patch({ error: "Couldn't write a hint. Try again." });
    } finally {
      this.patch({ hinting: false });
    }
  }

  // ---------------------------------------------------------------------------
  // Shadow judge, write-ups and debrief: queued tasks, so every message sent
  // before the meeting ended is judged (and its finds written up) before the
  // debrief is written.
  // ---------------------------------------------------------------------------

  // The payload is read inside `try`, so a bad one still runs `finally` and can't leave the board waiting.
  async judgeUserMessage(payload: { messageId: string }) {
    try {
      const { messageId } = payload;
      const userText = this.store.userText(messageId);
      if (userText === undefined || this.store.isJudged(messageId)) return;
      const bp = this.store.blueprint();
      // A message sent while the meeting was open still counts after it ends, until the debrief is written.
      if (!bp || this.state.debrief) return this.store.markJudged(messageId, "skipped");
      const judged = await attempt("judge failed", () => this.judge(bp, userText, messageId));
      if (judged.ok) return;
      const friendly = this.noteModelError(judged.error);
      if (friendly) this.patch({ error: friendly });
      // A failure after the verdict was recorded keeps the verdict.
      if (!this.store.isJudged(messageId)) this.store.markJudged(messageId, "error");
    } finally {
      this.patch({ judging: this.store.pendingJudgements() > 0 });
    }
  }

  /** Ask the judge about one message, keep what holds up, update the board and record the verdict. */
  private async judge(bp: ScenarioBlueprint, userText: string, messageId: string): Promise<void> {
    const found = () => this.state.uncovered.map((u) => u.id);
    const { value } = await this.models.structured("judge", JudgeVerdictSchema, {
      ...judgePrompt({ blueprint: bp, alreadyUncovered: found(), transcript: this.store.transcript(8), userText }),
      tag: userText,
    });
    const accepted = acceptJudgeVerdict(value, {
      userText,
      blindSpotIds: bp.targetBlindSpots.map((s) => s.id),
      alreadyUncovered: found(),
      existingDecisions: this.state.decisions.map((d) => d.summary),
    });
    const board = credit(this.state, accepted, bp, this.store.hintCounts(), () => crypto.randomUUID());
    this.patch({ ...board, notesPending: this.state.notesPending + accepted.uncoveredIds.length });
    // In the same step as the credit: a speaker waiting on the judge sees both at once, and the log matches the board.
    this.store.markJudged(messageId, JSON.stringify(value), JSON.stringify(accepted));
    // Each find gets a write-up, queued ahead of the debrief so the debrief can show it.
    for (const spotId of accepted.uncoveredIds) {
      if (!(await this.enqueue("writeNote", { spotId, messageId }))) this.patch({ notesPending: Math.max(0, this.state.notesPending - 1) });
    }
    if (board.uncovered.length >= bp.targetBlindSpots.length) await this.finishMeeting("all_uncovered");
  }

  /** The write-up of a blind spot you found, posted to the transcript. */
  async writeNote(payload: { spotId: string; messageId: string }) {
    try {
      const { spotId, messageId } = payload;
      const bp = this.store.blueprint();
      const spot = bp?.targetBlindSpots.find((s) => s.id === spotId);
      if (!bp || !spot || this.store.hasNote(spotId) || this.dailyBudgetSpent) return;
      const prompt = notePrompt({
        title: bp.title,
        publicBrief: bp.publicBrief,
        spot,
        traineeWords: this.store.messageText(messageId) ?? "",
        stillHidden: this.hidden(bp),
      });
      const { value } = await this.models.structured("note", BlindSpotNoteSchema, prompt);
      // Scrubbed against what is hidden now: the judge may have credited more while this was written.
      const note = { spotId, concept: spot.concept, ...scrubNote(value, this.hidden(bp)) };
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
      const bp = this.store.blueprint();
      if (!bp) return this.patch({ debriefPending: false });
      const found = new Set(this.state.uncovered.map((u) => u.id));
      const hints = this.store.hintCounts();
      const written = await attempt("debrief model failed", () =>
        this.models.structured(
          "debrief",
          DebriefSchema,
          debriefPrompt({ blueprint: bp, uncoveredIds: [...found], hints, decisions: this.state.decisions, transcript: this.store.transcript(40) }),
        ),
      );
      this.patch({
        debrief: publicDebrief(bp, written.ok ? written.value.value : null, found, hints, this.store.personaFlaws()),
        debriefPending: false,
        error: written.ok ? null : (this.noteModelError(written.error) ?? "The written feedback failed, but here is everything that was hidden."),
      });
    } catch (err) {
      console.error("debrief failed", err);
      this.patch({ debriefPending: false, error: "Couldn't put the debrief together." });
    }
  }

  private async finishMeeting(reason: EndReason): Promise<boolean> {
    if (!this.transition({ type: "end" })) return false;
    this.inFlight?.abort();
    this.addMessage("moderator", moderatorLines.end(reason));
    this.patch({ speakingNow: null, debriefPending: true });
    if (!(await this.enqueue("generateDebrief", {}))) this.runInBackground(() => this.generateDebrief());
    return true;
  }

  /** Puts a task on the durable queue. False (and logged) if that failed. */
  private async enqueue(task: QueuedTask, payload: object): Promise<boolean> {
    return (await attempt(`couldn't queue ${task}`, () => this.queue(task, payload, { retry: { maxAttempts: 1 } }))).ok;
  }

  // ---------------------------------------------------------------------------
  // Budgets
  // ---------------------------------------------------------------------------

  private get limits(): Limits {
    return limitsFrom(this.env);
  }

  private get budget() {
    return this.env.DailyBudget.getByName("global");
  }

  private budgetReason(): EndReason | null {
    return budgetReason(this.dailyBudgetSpent, this.state.usage.estimatedNeurons, this.limits.meetingNeuronCap);
  }

  /** Records one model request: in this meeting's log, in the public usage, and in the app-wide budget. */
  private async onModelUsage(u: UsageReport) {
    this.store.logUsage(u);
    this.patch({ usage: addUsage(this.state.usage, u) });
    const recorded = await attempt("couldn't report usage to the daily budget", () => this.budget.recordNeurons(u.neurons, this.limits));
    if (recorded.ok && recorded.value.exhausted) this.dailyBudgetSpent = true;
  }

  /** The friendly text for a model error; also tells the app-wide budget when the allowance ran out. */
  private noteModelError(err: unknown): string | null {
    if (isAllowanceExhausted(err)) {
      this.dailyBudgetSpent = true;
      void attempt("couldn't mark the budget exhausted", () => this.budget.markExhausted());
    }
    return friendlyAIError(err);
  }

  private async releaseSlot() {
    await attempt("couldn't give the meeting slot back", () => this.budget.releaseMeeting(this.name));
  }

  // ---------------------------------------------------------------------------
  // Plumbing
  // ---------------------------------------------------------------------------

  private async scheduleExpiry() {
    if (this.store.getMeta<boolean>("expiry_scheduled")) return;
    await this.schedule(EXPIRE_AFTER_SECONDS, "expireMeeting");
    this.store.setMeta("expiry_scheduled", true);
  }

  /**
   * After a restart: a message with no judge result and no queued judge task
   * will never be judged, and a write-up that isn't queued will never come.
   */
  private async settleLostWork() {
    const isQueued = async (key: string, value: string) => (await this.getQueues(key, value)).length > 0;

    const unjudged = this.store.unjudgedMessages();
    const judgeQueued = await Promise.all(unjudged.map((id) => isQueued("messageId", id)));
    unjudged.filter((_, i) => !judgeQueued[i]).forEach((id) => this.store.markJudged(id, "skipped"));
    this.patch({ judging: this.store.pendingJudgements() > 0 });

    if (this.state.notesPending === 0) return;
    const unwritten = this.state.uncovered.filter((u) => !this.store.hasNote(u.id));
    const queuedNotes = await Promise.all(unwritten.map((u) => isQueued("spotId", u.id)));
    this.patch({ notesPending: queuedNotes.filter(Boolean).length });
  }

  private get models(): ModelClient {
    return (this.client ??= createModelClient(this.env, { sessionAffinity: this.sessionAffinity, onUsage: (u) => this.onModelUsage(u) }));
  }

  private hidden(bp: ScenarioBlueprint): BlindSpot[] {
    return hiddenSpots(bp, this.state.uncovered);
  }

  /** Read-modify-write with no await in between, so concurrent tasks can't overwrite each other. */
  private patch(partial: Partial<PublicMeetingState>) {
    this.setState({ ...this.state, ...partial });
  }

  /** Apply a moderator event; returns the new state, or null if the event didn't apply. */
  private transition(event: ModeratorEvent): ModeratorState | null {
    const before = this.store.moderator();
    const after = reduce(before, event);
    if (after === before) return null;
    this.store.setMeta("moderator", after);
    this.patch({ phase: after.phase, tensionCount: after.tensionCount, round: after.rounds, epoch: after.epoch });
    return after;
  }

  /** Store a message and send it to every browser. A note is public and goes out with it; `data` stays private. */
  private addMessage(speaker: Speaker, content: string, extras: Partial<Omit<NewMessage, "speaker" | "content">> = {}): PublicMessage {
    const message = this.store.addMessage({
      speaker,
      content,
      kind: extras.kind ?? "say",
      replyTo: extras.replyTo ?? null,
      note: extras.note ?? null,
      data: extras.data ?? null,
    });
    this.send({ type: "archarena:turn", message });
    return message;
  }

  private send(event: ServerEvent) {
    this.broadcast(JSON.stringify(event));
  }

  /** Keep the Durable Object in memory while background work runs. */
  private runInBackground(fn: () => Promise<void>) {
    this.keepAliveWhile(fn).catch((err: unknown) => console.error("background task failed", err));
  }
}
