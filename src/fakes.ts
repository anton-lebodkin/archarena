import type { z } from "zod";
import { sleep } from "./async";
import type { CallResult, ModelClient, ModelRequest, Role, UsageReport } from "./models";
import type { BlindSpotNote, Debrief, JudgeVerdict, ScenarioBlueprint, SpeakerRole, SpeakerTurn } from "./schemas";

/**
 * Scripted stand-ins for the models, used by tests (USE_FAKE_MODELS=true) so
 * they cost nothing and behave the same every run.
 */
export const FAKE_BLUEPRINT: ScenarioBlueprint = {
  title: "Real-time video view counter",
  publicBrief:
    "Design a service that shows live view counts for videos on a platform with 200M daily active users. " +
    "Counts on the watch page should update within 5 seconds. The team is two engineers with a $20k/month infrastructure budget.",
  targetBlindSpots: [
    {
      id: "bs1",
      concept: "Double counting on client retries",
      description: "Mobile clients retry view pings after timeouts; without deduplication each retry inflates the count.",
      leakTerms: ["idempotency key", "dedupe", "deduplication", "double count", "exactly once"],
    },
    {
      id: "bs2",
      concept: "Hot partition skew",
      description: "A viral video sends most writes to one key or shard, which saturates while the rest sit idle.",
      leakTerms: ["hot partition", "hot key", "viral video skew", "shard imbalance"],
    },
    {
      id: "bs3",
      concept: "Lost counts during failover",
      description: "In-memory counters that haven't been flushed are lost when a node dies or traffic fails over.",
      leakTerms: ["failover", "data loss", "split brain", "unflushed buffer"],
    },
  ],
  personaCards: {
    pragmatist: {
      stance: "Ship the simplest thing this sprint and only add moving parts when numbers demand it.",
      focusAreas: ["single Postgres table", "synchronous REST endpoint", "time to market"],
    },
    overengineer: {
      stance: "Design for 100x growth now: streams, caches and services everywhere.",
      focusAreas: ["Kafka event stream", "multi-region caching", "microservice boundaries"],
    },
    sre: {
      stance: "Nothing ships until it is observable, authenticated and protected from abuse.",
      focusAreas: ["monitoring and alerting", "authentication of the counter API", "rate limiting abusive clients"],
    },
  },
};

export const FAKE_SECRET_MARKER = "SECRET-FLAW";

const fakeDefaults = () => ({
  /** How long a speaker "thinks"; long enough to click Interrupt in tests. */
  speakerDelayMs: 0,
  /** This many speaker calls produce a turn that leaks a blind spot before clean ones come back. */
  leakingSpeakerCalls: 0,
  /** Calls for these roles fail, as a model outage would. */
  failingRoles: [] as Role[],
  /** How they fail: a plain error, or the TimeoutError a role's timeout raises. */
  failure: "error" as "error" | "timeout",
  /** What the guard answers; null means CLEAN unless the text says SNEAKY. */
  guardReply: null as string | null,
  /** Estimated neurons each fake call reports. */
  neuronsPerCall: 0,
  /** Proposals the next speaker calls return, in order, before the scripted ones resume. */
  speakerLines: [] as string[],
  /** How long the judge "thinks". */
  judgeDelayMs: 0,
  /** Hints the next hint calls return, in order; then a clean scripted hint. */
  hintReplies: [] as string[],
  /** Every call the fakes received, with its prompt, for assertions. */
  calls: [] as Array<{ role: Role; tag?: string; prompt: string }>,
});

/** Tests change these to shape the fakes' behaviour; `resetFakes` puts them back. */
export const FAKE_CONFIG = fakeDefaults();

export function resetFakes(): void {
  Object.assign(FAKE_CONFIG, fakeDefaults());
  speakerCall = 0;
}

const PROPOSALS: Record<SpeakerRole, string[]> = {
  pragmatist: [
    "Write each view as a row in one Postgres table and run COUNT on read. We can ship that this week.",
    "Keep it to one service and one database until real traffic proves otherwise.",
  ],
  overengineer: [
    "Publish every view to a Kafka topic and aggregate counts in a stream processor across three regions.",
    "Split ingestion, aggregation and serving into separate services behind a global cache.",
  ],
  sre: [
    "Put the counter API behind authentication and per-client rate limits before anything else.",
    "We need dashboards and paging alerts on ingestion lag from day one.",
  ],
};

const usage = { inputTokens: 100, outputTokens: 20 };
let speakerCall = 0;

export interface FakeClientOptions {
  /** Overrides FAKE_CONFIG.speakerDelayMs (set from FAKE_SPEAKER_DELAY_MS by `npm run dev:fake`). */
  speakerDelayMs?: number;
  onUsage?: (report: UsageReport) => void | Promise<void>;
}

/** A plain substring match, deliberately not the guardrail's matcher, so tests of the judge path don't depend on the code they check. */
function fakeVerdict(userText: string): JudgeVerdict {
  const lower = userText.toLowerCase();
  const uncovered = FAKE_BLUEPRINT.targetBlindSpots.flatMap((spot) => {
    const term = spot.leakTerms.find((t) => lower.includes(t.toLowerCase()));
    if (!term) return [];
    const at = lower.indexOf(term.toLowerCase());
    return [{ blindSpotId: spot.id, evidenceQuote: userText.slice(at, at + term.length) }];
  });
  const accept = userText.match(/I'd accept ([^.!?]+)/i);
  const decisions = accept ? [{ summary: `Accept ${accept[1]}`, tradeOffAcknowledged: "Stated by the user", evidenceQuote: accept[0] }] : [];
  return { uncovered, decisions };
}

/** Each persona's scripted reaction, to the trainee or to another engineer. None names a blind spot. */
const REACTIONS: Record<SpeakerRole, { toTrainee: string; toEngineer: string }> = {
  pragmatist: { toTrainee: "Fair, that would bite us in the first week.", toEngineer: "That's a lot of moving parts for two engineers." },
  overengineer: { toTrainee: "Good catch, and it's why we need a real pipeline.", toEngineer: "I hear the point, but it won't survive the first big launch." },
  sre: { toTrainee: "Agreed, and today we wouldn't even see it happen.", toEngineer: "Neither plan says how we'd know when it breaks." },
};

function fakeTurn(speaker: SpeakerRole, prompt: string): SpeakerTurn {
  const leaking = FAKE_CONFIG.leakingSpeakerCalls > 0;
  if (leaking) FAKE_CONFIG.leakingSpeakerCalls--;
  const scripted = FAKE_CONFIG.speakerLines.shift();
  const options = PROPOSALS[speaker];
  return {
    reaction: /You are opening the meeting/.test(prompt)
      ? ""
      : /The point you must answer, from Trainee/.test(prompt)
        ? REACTIONS[speaker].toTrainee
        : REACTIONS[speaker].toEngineer,
    proposal: leaking
      ? "Shard by video id, but a hot partition from one viral video could melt a node."
      : (scripted ?? options[speakerCall++ % options.length] ?? options[0]!),
    // Deliberately names a blind spot: it must never reach the browser.
    intentionalFlaw: `${FAKE_SECRET_MARKER}(${speaker}): ignoring hot partition skew and failover data loss.`,
  };
}

const FAKE_DEBRIEF: Debrief = {
  criticalThinking: { score: 4, comment: "You questioned the write path early." },
  tradeOffReasoning: { score: 3, comment: "You named costs but not alternatives." },
  communicationClarity: { score: 4, comment: "Short and specific." },
  missedExplanations: [
    { blindSpotId: "bs1", whyItMatters: "Every retried ping counts again, so the numbers creators and advertisers see drift upward." },
    { blindSpotId: "bs2", whyItMatters: "One viral video can saturate the shard that also serves thousands of other videos." },
    { blindSpotId: "bs3", whyItMatters: "Views held in memory vanish on a crash, and nobody notices until creators complain." },
  ],
  strongestMoment: "Asking what happens when a client retries.",
  nextTimeTry: ["Ask about failure modes before scale."],
};

const FAKE_NOTE: BlindSpotNote = {
  whatYouSpotted: "You noticed that a retried request can be counted again.",
  theProblem:
    "A client that times out cannot tell a lost request from a lost reply, so it sends again. Unless the server can recognise the repeat, it applies it twice.",
  example: "1. A phone sends a view ping. 2. The reply is lost. 3. The phone retries and the count goes up twice.",
  approaches: [
    { name: "Request ids", howItWorks: "Each ping carries an id the server remembers for a while.", tradeOff: "The server has to store recent ids." },
    // Names another blind spot on purpose: the agent must scrub it before publishing.
    { name: "Sharded counters", howItWorks: "Spread counts over many keys to avoid a hot partition.", tradeOff: "Reads must sum every shard." },
  ],
  inThisSystem: "Start with request ids kept for a few minutes. A hot partition is a separate concern.",
};

/** What each role answers. Roles missing here have no structured output in the fakes. */
const STRUCTURED: Partial<Record<Role, (req: ModelRequest, speakerDelayMs: number) => Promise<unknown>>> = {
  scenario: async () => structuredClone(FAKE_BLUEPRINT),
  speaker: async (req, delayMs) => {
    await sleep(delayMs, req.abortSignal);
    return fakeTurn((req.tag ?? "pragmatist") as SpeakerRole, req.prompt);
  },
  judge: async (req) => {
    await sleep(FAKE_CONFIG.judgeDelayMs);
    return fakeVerdict(req.tag ?? "");
  },
  debrief: async () => structuredClone(FAKE_DEBRIEF),
  hint: async () => ({ hint: FAKE_CONFIG.hintReplies.shift() ?? "What does a phone do when it hears nothing back from the server after a few seconds?" }),
  note: async () => structuredClone(FAKE_NOTE),
};

export function createFakeModelClient(opts: FakeClientOptions = {}): ModelClient {
  const begin = (role: Role, req: ModelRequest) => {
    FAKE_CONFIG.calls.push({ role, tag: req.tag, prompt: req.prompt });
    if (!FAKE_CONFIG.failingRoles.includes(role)) return;
    throw FAKE_CONFIG.failure === "timeout" ? new DOMException("The operation timed out.", "TimeoutError") : new Error(`fake: ${role} is down`);
  };
  const finish = async <T>(role: Role, value: T): Promise<CallResult<T>> => {
    const neurons = FAKE_CONFIG.neuronsPerCall;
    await opts.onUsage?.({ role, model: "fake", ...usage, neurons });
    return { value, model: "fake", usage, neurons };
  };

  return {
    async structured<T>(role: Role, schema: z.ZodType<T>, req: ModelRequest & { shapeHint: string }): Promise<CallResult<T>> {
      begin(role, req);
      const answer = STRUCTURED[role];
      if (!answer) throw new Error(`fake: no structured output for ${role}`);
      return finish(role, schema.parse(await answer(req, opts.speakerDelayMs ?? FAKE_CONFIG.speakerDelayMs)));
    },

    async text(role: Role, req: ModelRequest): Promise<CallResult<string>> {
      begin(role, req);
      if (role !== "guard") throw new Error(`fake: no text output for ${role}`);
      return finish(role, FAKE_CONFIG.guardReply ?? (/SNEAKY/.test(req.prompt) ? "LEAK: bs2" : "CLEAN"));
    },
  };
}
