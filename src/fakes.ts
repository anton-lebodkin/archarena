import type { z } from "zod";
import type { CallResult, ModelClient, ModelRequest, Role } from "./models";
import { findLeakTerms } from "./guardrail";
import type { Debrief, JudgeVerdict, ScenarioBlueprint, SpeakerRole, SpeakerTurn } from "./schemas";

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

/** Tests change these to shape the fakes' behaviour. */
export const FAKE_CONFIG = {
  /** How long a speaker "thinks"; long enough to click Interrupt in tests. */
  speakerDelayMs: 0,
  /** This many speaker calls produce a turn that leaks a blind spot before clean ones come back. */
  leakingSpeakerCalls: 0,
  /** Every call the fakes received, for assertions. */
  calls: [] as Array<{ role: Role; tag?: string }>,
};

export function resetFakes(): void {
  FAKE_CONFIG.speakerDelayMs = 0;
  FAKE_CONFIG.leakingSpeakerCalls = 0;
  FAKE_CONFIG.calls = [];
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

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new DOMException("Aborted", "AbortError"));
    });
  });
}

const usage = { inputTokens: 100, outputTokens: 20 };
let speakerCall = 0;

export function createFakeModelClient(): ModelClient {
  return {
    async structured<T>(role: Role, schema: z.ZodType<T>, req: ModelRequest & { shapeHint: string }): Promise<CallResult<T>> {
      FAKE_CONFIG.calls.push({ role, tag: req.tag });
      let value: unknown;
      switch (role) {
        case "scenario":
          value = structuredClone(FAKE_BLUEPRINT);
          break;
        case "speaker": {
          await delay(FAKE_CONFIG.speakerDelayMs, req.abortSignal);
          const speaker = (req.tag ?? "pragmatist") as SpeakerRole;
          const options = PROPOSALS[speaker];
          const leaking = FAKE_CONFIG.leakingSpeakerCalls > 0;
          if (leaking) FAKE_CONFIG.leakingSpeakerCalls--;
          const turn: SpeakerTurn = {
            coreProposal: leaking
              ? "Shard by video id, but a hot partition from one viral video could melt a node."
              : (options[speakerCall++ % options.length] ?? options[0]!),
            attackOnOpponent: "That plan ignores what the last speaker said about cost.",
            // Deliberately names a blind spot: it must never reach the browser.
            intentionalFlaw: `${FAKE_SECRET_MARKER}(${speaker}): ignoring hot partition skew and failover data loss.`,
          };
          value = turn;
          break;
        }
        case "judge": {
          const userText = req.tag ?? "";
          const verdict: JudgeVerdict = { uncovered: [], decisions: [] };
          for (const spot of FAKE_BLUEPRINT.targetBlindSpots) {
            const term = spot.leakTerms.find((t) => findLeakTerms(userText, [{ id: spot.id, concept: "", leakTerms: [t] }]).length > 0);
            if (term) verdict.uncovered.push({ blindSpotId: spot.id, evidenceQuote: term });
          }
          const accept = userText.match(/I'd accept ([^.!?]+)/i);
          if (accept) {
            verdict.decisions.push({ summary: `Accept ${accept[1]}`, tradeOffAcknowledged: "Stated by the user", evidenceQuote: accept[0] });
          }
          value = verdict;
          break;
        }
        case "debrief": {
          const d: Debrief = {
            criticalThinking: { score: 4, comment: "You questioned the write path early." },
            tradeOffReasoning: { score: 3, comment: "You named costs but not alternatives." },
            communicationClarity: { score: 4, comment: "Short and specific." },
            missedExplanations: FAKE_BLUEPRINT.targetBlindSpots.map((s) => ({ blindSpotId: s.id, whyItMatters: `Why ${s.id} matters.` })),
            strongestMoment: "Asking what happens when a client retries.",
            nextTimeTry: ["Ask about failure modes before scale."],
          };
          value = d;
          break;
        }
        default:
          throw new Error(`fake: no structured output for ${role}`);
      }
      return { value: schema.parse(value), model: "fake", usage };
    },

    async text(role: Role, req: ModelRequest): Promise<CallResult<string>> {
      FAKE_CONFIG.calls.push({ role, tag: req.tag });
      if (role !== "guard") throw new Error(`fake: no text output for ${role}`);
      return { value: /SNEAKY/.test(req.prompt) ? "LEAK: bs2" : "CLEAN", model: "fake", usage };
    },
  };
}
