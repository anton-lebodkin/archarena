import { Agent, callable, type Connection } from "agents";
import { auditBlueprint, findLeakTerms, MAX_REGENERATIONS, parseGuardReply } from "./guardrail";
import { acceptJudgeVerdict, progressScore } from "./judge";
import { createModelClient, estimateNeurons, friendlyAIError, isAbort, type CallResult, type ModelClient, type Role } from "./models";
import { INITIAL_MODERATOR, moderatorLines, nextSpeaker, reduce, type ModeratorEvent, type ModeratorState } from "./moderator";
import { debriefPrompt, guardPrompt, judgePrompt, scenarioPrompt, speakerPrompt, type TranscriptLine } from "./prompts";
import {
  DebriefSchema,
  INITIAL_PUBLIC_STATE,
  JudgeVerdictSchema,
  ScenarioBlueprintSchema,
  SPEAKER_ROLES,
  SpeakerTurnSchema,
  type Debrief,
  type PublicDebrief,
  type PublicMeetingState,
  type PublicMessage,
  type ScenarioBlueprint,
  type ServerEvent,
  type Speaker,
  type SpeakerRole,
  type SpeakerTurn,
} from "./schemas";
import { cleanTitle, limitSentences } from "./text";

type GuardSource = "terms" | "model" | "model_unreadable";
type GuardVerdict = { leak: boolean; ids: string[]; source: GuardSource };

type TurnOutcome =
  | { kind: "turn"; turn: SpeakerTurn; attempts: number; guard: string }
  | { kind: "fallback"; attempts: number; guard: string };

/**
 * One architecture review meeting. The instance name is the meeting id.
 *
 * What the browser can see is only `PublicMeetingState` (synced) and what the
 * callable methods return. The blueprint, the blind spots and each turn's
 * intentional flaw live in private SQLite tables until the debrief.
 */
export class MeetingRoomAgent extends Agent<Env, PublicMeetingState> {
  initialState = INITIAL_PUBLIC_STATE;

  /** Cancels the speaker call in flight; interrupting aborts it. */
  private inFlight: AbortController | null = null;
  private client: ModelClient | null = null;

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async onStart() {
    this.sql`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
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

    // Recover from a restart (deploy, eviction) in the middle of something.
    if (this.state.preparing) {
      this.patch({ preparing: false, error: "Preparing the meeting was interrupted. Start it again." });
    }
    const mod = this.moderator();
    if (mod.phase === "debating") this.runInBackground(() => this.runDebate(mod.epoch));
  }

  /** Clients can read state but never write it: only the server changes the meeting. */
  validateStateChange(_next: PublicMeetingState, source: Connection | "server") {
    if (source !== "server") throw new Error("Meeting state is read-only for clients.");
  }

  // -------------------------------------------------------------------------
  // Methods the browser calls
  // -------------------------------------------------------------------------

  @callable()
  async startMeeting(topic: string): Promise<{ ok: true }> {
    const t = String(topic ?? "").trim();
    if (t.length < 3 || t.length > 200) throw new Error("Pick a topic between 3 and 200 characters.");
    if (this.state.phase !== "setup" || this.state.preparing) throw new Error("This meeting has already started.");
    this.patch({ preparing: true, topic: t, error: null });
    this.runInBackground(() => this.prepareMeeting(t));
    return { ok: true };
  }

  @callable()
  async sendUserMessage(text: string): Promise<{ ok: true }> {
    const t = String(text ?? "").trim();
    if (!t) throw new Error("Write something first.");
    if (t.length > 2000) throw new Error("Keep it under 2,000 characters.");
    const before = this.moderator();
    const next = reduce(before, { type: "user_message" });
    if (next === before) throw new Error("The meeting isn't open for messages.");

    // Speaking while a persona is generating interrupts them.
    this.inFlight?.abort();
    this.saveModerator(next);
    const msg = this.addMessage("user", t, null, next.epoch);
    this.patch({ speakingNow: null, error: null, judging: true });
    await this.queue("judgeUserMessage", { messageId: msg.id }, { retry: { maxAttempts: 1 } });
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
    this.inFlight?.abort();
    if (!next) return { ok: false };
    this.patch({ speakingNow: null });
    return { ok: true };
  }

  @callable()
  async endMeeting(): Promise<{ ok: boolean }> {
    return { ok: await this.finishMeeting("user") };
  }

  @callable()
  async getHistory(): Promise<PublicMessage[]> {
    return this.sql<{ seq: number; id: string; speaker: string; content: string; attack: string | null; ts: number }>`
      SELECT seq, id, speaker, content, attack, ts FROM messages ORDER BY seq`.map((r) => ({
      ...r,
      speaker: r.speaker as Speaker,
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
        this.recordUsage("scenario", r);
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
        this.patch({ preparing: false, error: "Couldn't write a scenario that keeps its secrets. Try again or pick another topic." });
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
      });
      this.addMessage("moderator", moderatorLines.opening(blueprint.title), null, mod.epoch);
      await this.runDebate(mod.epoch);
    } catch (err) {
      console.error("prepareMeeting failed", err);
      this.patch({ preparing: false, error: friendlyAIError(err) ?? "Couldn't prepare the meeting. Try again." });
    }
  }

  // -------------------------------------------------------------------------
  // The debate loop. Every write checks the epoch first, so work started
  // before an interrupt or a new round is thrown away instead of published.
  // -------------------------------------------------------------------------

  private async runDebate(epoch: number) {
    for (;;) {
      const mod = this.moderator();
      if (mod.epoch !== epoch) return;
      const speaker = nextSpeaker(mod);
      if (!speaker) return;

      this.patch({ speakingNow: speaker });
      const controller = new AbortController();
      this.inFlight = controller;
      let outcome: TurnOutcome;
      try {
        outcome = await this.produceTurn(speaker, controller.signal);
      } catch (err) {
        if (isAbort(err) || this.moderator().epoch !== epoch) return;
        console.error("speaker turn failed", err);
        this.transition({ type: "interrupt" });
        this.patch({ speakingNow: null, error: friendlyAIError(err) ?? "A speaker failed to answer. The floor is yours." });
        return;
      } finally {
        if (this.inFlight === controller) this.inFlight = null;
      }
      if (this.moderator().epoch !== epoch) return;

      if (outcome.kind === "turn") {
        const previous = this.lastMessage();
        // The first line after the moderator has no opponent to attack.
        const attack = previous?.speaker === "moderator" ? null : outcome.turn.attackOnOpponent || null;
        const msg = this.addMessage(speaker, outcome.turn.coreProposal, attack, epoch);
        this.sql`INSERT INTO turn_meta (message_id, speaker, intentional_flaw, guard_attempts, guard_result)
          VALUES (${msg.id}, ${speaker}, ${outcome.turn.intentionalFlaw}, ${outcome.attempts}, ${outcome.guard})`;
      } else {
        this.addMessage("moderator", moderatorLines.fallback(speaker), null, epoch);
      }

      const after = this.transition({ type: "speaker_done", speaker });
      this.patch({ speakingNow: null });
      if (after?.phase === "awaiting_user") {
        this.addMessage("moderator", moderatorLines.pause(after.rounds), null, epoch);
      }
    }
  }

  /** Generate one speaker turn, check it for spoilers, and regenerate if it leaks. */
  private async produceTurn(speaker: SpeakerRole, signal: AbortSignal): Promise<TurnOutcome> {
    const bp = this.blueprint();
    if (!bp) throw new Error("No blueprint");
    const guardLog: string[] = [];

    for (let attempt = 0; attempt <= MAX_REGENERATIONS; attempt++) {
      // Speakers get the public brief and their own card only, never the blind spots.
      const prompt = speakerPrompt({
        role: speaker,
        title: bp.title,
        publicBrief: bp.publicBrief,
        card: bp.personaCards[speaker],
        transcript: this.recentTranscript(10),
        decisions: this.state.decisions,
        regenerate: attempt > 0,
      });
      const r = await this.models.structured("speaker", SpeakerTurnSchema, { ...prompt, abortSignal: signal, tag: speaker });
      this.recordUsage("speaker", r);
      const turn: SpeakerTurn = {
        coreProposal: limitSentences(r.value.coreProposal, 2),
        attackOnOpponent: limitSentences(r.value.attackOnOpponent, 1),
        intentionalFlaw: r.value.intentionalFlaw.trim(),
      };
      const verdict = await this.checkSpoilers(`${turn.coreProposal} ${turn.attackOnOpponent}`, bp, signal);
      guardLog.push(verdict.leak ? `leak:${verdict.source}:${verdict.ids.join(",")}` : `clean:${verdict.source}`);
      if (!verdict.leak) return { kind: "turn", turn, attempts: attempt + 1, guard: guardLog.join(" ") };
    }
    return { kind: "fallback", attempts: MAX_REGENERATIONS + 1, guard: guardLog.join(" ") };
  }

  /** Free phrase match first; the guard model only runs when that finds nothing. Fails closed. */
  private async checkSpoilers(text: string, bp: ScenarioBlueprint, signal: AbortSignal): Promise<GuardVerdict> {
    const termHits = findLeakTerms(text, bp.targetBlindSpots);
    if (termHits.length > 0) return { leak: true, ids: termHits, source: "terms" };

    const ids = bp.targetBlindSpots.map((s) => s.id);
    for (let i = 0; i < 2; i++) {
      const r = await this.models.text("guard", { ...guardPrompt(bp.targetBlindSpots, text), abortSignal: signal });
      this.recordUsage("guard", r);
      const parsed = parseGuardReply(r.value, ids);
      if (parsed) return { ...parsed, source: "model" };
    }
    return { leak: true, ids: [], source: "model_unreadable" };
  }

  // -------------------------------------------------------------------------
  // Shadow judge and debrief (run from the agent's durable queue)
  // -------------------------------------------------------------------------

  async judgeUserMessage(payload: { messageId: string }) {
    try {
      const bp = this.blueprint();
      const row = this.sql<{ content: string }>`SELECT content FROM messages WHERE id = ${payload.messageId} AND speaker = 'user'`[0];
      const done = this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM judge_results WHERE message_id = ${payload.messageId}`[0]?.n ?? 0;
      const phase = this.moderator().phase;
      if (!bp || !row || done > 0 || phase === "setup" || phase === "debrief") return;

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
        this.recordUsage("judge", r);
        verdictJson = JSON.stringify(r.value);

        const accepted = acceptJudgeVerdict(r.value, {
          userText: row.content,
          blindSpotIds: bp.targetBlindSpots.map((s) => s.id),
          alreadyUncovered: this.state.uncovered.map((u) => u.id),
          existingDecisions: this.state.decisions.map((d) => d.summary),
        });
        acceptedJson = JSON.stringify(accepted);

        // Only the found blind spots' names become public.
        const uncovered = [
          ...this.state.uncovered,
          ...accepted.uncoveredIds.map((id) => ({ id, concept: bp.targetBlindSpots.find((s) => s.id === id)!.concept })),
        ];
        const added = accepted.decisions.map((d) => ({ id: crypto.randomUUID(), ...d }));
        const decisions = [...this.state.decisions, ...added];
        this.patch({ uncovered, decisions, progressScore: progressScore(uncovered.length, bp.targetBlindSpots.length, decisions.length) });
        if (accepted.uncoveredIds.length > 0 || added.length > 0) {
          this.send({ type: "archarena:judge", uncoveredIds: accepted.uncoveredIds, decisionIds: added.map((d) => d.id) });
        }
        if (uncovered.length >= bp.targetBlindSpots.length) await this.finishMeeting("all_uncovered");
      } catch (err) {
        console.error("judge failed", err);
        const friendly = friendlyAIError(err);
        if (friendly) this.patch({ error: friendly });
      }
      this.sql`INSERT OR REPLACE INTO judge_results (message_id, verdict, accepted, ts)
        VALUES (${payload.messageId}, ${verdictJson}, ${acceptedJson}, ${Date.now()})`;
    } finally {
      this.patch({ judging: this.pendingJudgements() > 0 });
    }
  }

  async generateDebrief() {
    if (this.state.debrief) return;
    const bp = this.blueprint();
    if (!bp) return;
    const uncoveredIds = this.state.uncovered.map((u) => u.id);
    let debrief: Debrief | null = null;
    let error: string | null = null;
    try {
      const r = await this.models.structured(
        "debrief",
        DebriefSchema,
        debriefPrompt({ blueprint: bp, uncoveredIds, decisions: this.state.decisions, transcript: this.recentTranscript(40) }),
      );
      this.recordUsage("debrief", r);
      debrief = r.value;
    } catch (err) {
      console.error("debrief failed", err);
      error = friendlyAIError(err) ?? "The written feedback failed, but here is everything that was hidden.";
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
        whyItMatters: found.has(s.id) ? null : (debrief?.missedExplanations.find((m) => m.blindSpotId === s.id)?.whyItMatters ?? null),
      })),
      personaFlaws: SPEAKER_ROLES.map((role) => ({
        speaker: role,
        flaws: [...new Set(flaws.filter((f) => f.speaker === role && f.intentional_flaw).map((f) => f.intentional_flaw!.trim()))],
      })),
    };
    this.patch({ debrief: pub, debriefPending: false, error });
  }

  private async finishMeeting(reason: "user" | "all_uncovered"): Promise<boolean> {
    const next = this.transition({ type: "end" });
    if (!next) return false;
    this.inFlight?.abort();
    this.addMessage("moderator", reason === "all_uncovered" ? moderatorLines.allUncovered() : moderatorLines.ended(), null, next.epoch);
    this.patch({ speakingNow: null, debriefPending: true });
    await this.queue("generateDebrief", {}, { retry: { maxAttempts: 1 } });
    return true;
  }

  // -------------------------------------------------------------------------
  // Storage helpers
  // -------------------------------------------------------------------------

  private get models(): ModelClient {
    this.client ??= createModelClient(this.env, this.sessionAffinity);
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
    this.patch({ phase: m.phase, tensionCount: m.tensionCount, epoch: m.epoch });
  }

  /** Apply a moderator event; returns the new state, or null if the event didn't apply. */
  private transition(event: ModeratorEvent): ModeratorState | null {
    const before = this.moderator();
    const after = reduce(before, event);
    if (after === before) return null;
    this.saveModerator(after);
    return after;
  }

  private addMessage(speaker: Speaker, content: string, attack: string | null, epoch: number): PublicMessage {
    const id = crypto.randomUUID();
    const ts = Date.now();
    const seq = this.sql<{ seq: number }>`INSERT INTO messages (id, speaker, content, attack, ts, epoch)
      VALUES (${id}, ${speaker}, ${content}, ${attack}, ${ts}, ${epoch}) RETURNING seq`[0]!.seq;
    const message: PublicMessage = { id, seq, speaker, content, attack, ts };
    this.send({ type: "archarena:turn", message });
    return message;
  }

  private lastMessage(): { speaker: Speaker } | null {
    const row = this.sql<{ speaker: string }>`SELECT speaker FROM messages ORDER BY seq DESC LIMIT 1`[0];
    return row ? { speaker: row.speaker as Speaker } : null;
  }

  private recentTranscript(limit: number): TranscriptLine[] {
    return this.sql<{ speaker: string; content: string; attack: string | null }>`
      SELECT speaker, content, attack FROM messages ORDER BY seq DESC LIMIT ${limit}`
      .reverse()
      .map((r) => ({ speaker: r.speaker as Speaker, content: r.content, attack: r.attack }));
  }

  private pendingJudgements(): number {
    return (
      this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM messages m
        LEFT JOIN judge_results j ON j.message_id = m.id
        WHERE m.speaker = 'user' AND j.message_id IS NULL`[0]?.n ?? 0
    );
  }

  private recordUsage(role: Role, r: CallResult<unknown>) {
    const neurons = estimateNeurons(r.model, r.usage.inputTokens, r.usage.outputTokens);
    this.sql`INSERT INTO usage_log (role, model, input_tokens, output_tokens, neurons, ts)
      VALUES (${role}, ${r.model}, ${r.usage.inputTokens}, ${r.usage.outputTokens}, ${neurons}, ${Date.now()})`;
    const u = this.state.usage;
    this.patch({
      usage: {
        calls: u.calls + 1,
        inputTokens: u.inputTokens + r.usage.inputTokens,
        outputTokens: u.outputTokens + r.usage.outputTokens,
        estimatedNeurons: Math.round(u.estimatedNeurons + neurons),
      },
    });
  }

  private send(event: ServerEvent) {
    this.broadcast(JSON.stringify(event));
  }

  /** Keep the Durable Object in memory while background work runs. */
  private runInBackground(fn: () => Promise<void>) {
    this.keepAliveWhile(fn).catch((err) => console.error("background task failed", err));
  }
}
