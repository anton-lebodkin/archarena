import { describe, expect, it } from "vitest";
import { auditBlueprint, findLeakTerms, parseGuardReply } from "../src/guardrail";
import { acceptJudgeVerdict, progressScore } from "../src/judge";
import { INITIAL_MODERATOR, nextSpeaker, reduce, type ModeratorState } from "../src/moderator";
import { ScenarioBlueprintSchema, SpeakerTurnSchema } from "../src/schemas";
import { cleanTitle, extractJsonObject, limitSentences, quoteAppearsIn } from "../src/text";
import { FAKE_BLUEPRINT } from "../src/fakes";

describe("moderator", () => {
  const start = () => reduce(INITIAL_MODERATOR, { type: "start" });

  it("opens with the Pragmatist then the Over-Engineer, then pauses for you", () => {
    let s = start();
    expect(s.phase).toBe("debating");
    expect(nextSpeaker(s)).toBe("pragmatist");
    s = reduce(s, { type: "speaker_done", speaker: "pragmatist" });
    expect(nextSpeaker(s)).toBe("overengineer");
    s = reduce(s, { type: "speaker_done", speaker: "overengineer" });
    expect(s.phase).toBe("awaiting_user");
    expect(s.tensionCount).toBe(2);
    expect(nextSpeaker(s)).toBeNull();
  });

  it("ignores a speaker_done from someone who isn't next", () => {
    const s = start();
    expect(reduce(s, { type: "speaker_done", speaker: "sre" })).toEqual(s);
  });

  it("brings the SRE in after you speak, and resets tension", () => {
    let s = start();
    s = reduce(s, { type: "speaker_done", speaker: "pragmatist" });
    s = reduce(s, { type: "speaker_done", speaker: "overengineer" });
    s = reduce(s, { type: "user_message" });
    expect(s.phase).toBe("debating");
    expect(s.queue).toEqual(["sre", "pragmatist"]);
    expect(s.tensionCount).toBe(0);
    expect(s.rounds).toBe(1);
  });

  it("rotates response orders so every persona keeps showing up", () => {
    let s: ModeratorState = { ...start(), phase: "awaiting_user", queue: [] };
    const orders: string[][] = [];
    for (let i = 0; i < 3; i++) {
      s = reduce(s, { type: "user_pass" });
      orders.push(s.queue);
      s = { ...s, phase: "awaiting_user", queue: [] };
    }
    expect(orders).toEqual([
      ["sre", "pragmatist"],
      ["overengineer", "sre"],
      ["pragmatist", "overengineer"],
    ]);
  });

  it("interrupt stops the debate from any point and bumps the epoch", () => {
    const s = start();
    const i = reduce(s, { type: "interrupt" });
    expect(i.phase).toBe("awaiting_user");
    expect(i.queue).toEqual([]);
    expect(i.epoch).toBe(s.epoch + 1);
  });

  it("interrupt is a no-op outside the debate", () => {
    for (const phase of ["setup", "awaiting_user", "debrief"] as const) {
      const s = { ...INITIAL_MODERATOR, phase };
      expect(reduce(s, { type: "interrupt" })).toEqual(s);
    }
  });

  it("a message sent mid-debate interrupts it and starts a response round", () => {
    const s = reduce(start(), { type: "user_message" });
    expect(s.phase).toBe("debating");
    expect(s.queue[0]).toBe("sre");
  });

  it("passing is only allowed when the floor is yours", () => {
    const s = start();
    expect(reduce(s, { type: "user_pass" })).toEqual(s);
  });

  it("end goes to debrief only from an open meeting", () => {
    expect(reduce(start(), { type: "end" }).phase).toBe("debrief");
    expect(reduce(INITIAL_MODERATOR, { type: "end" }).phase).toBe("setup");
  });
});

describe("leak-term matcher", () => {
  const spots = [
    { id: "bs1", concept: "Idempotent retries", leakTerms: ["idempotency key", "dedupe", "exactly once"] },
    { id: "bs2", concept: "Hot partition skew", leakTerms: ["hot key", "hot partition"] },
  ];

  it("finds phrases regardless of case, punctuation and plurals", () => {
    expect(findLeakTerms("We should add Idempotency-Keys to every request.", spots)).toEqual(["bs1"]);
    expect(findLeakTerms("Watch out for HOT KEYS on viral videos!", spots)).toEqual(["bs2"]);
    expect(findLeakTerms("Exactly-once delivery is a myth", spots)).toEqual(["bs1"]);
  });

  it("matches the blind spot's short name too", () => {
    expect(findLeakTerms("idempotent retries matter here", spots)).toEqual(["bs1"]);
  });

  it("does not match inside other words", () => {
    expect(findLeakTerms("The hotkeys panel and deduplicated logs", spots)).toEqual([]);
  });

  it("returns nothing for clean text", () => {
    expect(findLeakTerms("Ship a monolith with Postgres and a REST API.", spots)).toEqual([]);
  });
});

describe("guard reply parser", () => {
  const ids = ["bs1", "bs2", "bs3"];
  it("reads CLEAN and LEAK", () => {
    expect(parseGuardReply("CLEAN", ids)).toEqual({ leak: false, ids: [] });
    expect(parseGuardReply("LEAK: bs2, bs3", ids)).toEqual({ leak: true, ids: ["bs2", "bs3"] });
    expect(parseGuardReply("Answer: leak bs1", ids)).toEqual({ leak: true, ids: ["bs1"] });
  });
  it("takes the first verdict word", () => {
    expect(parseGuardReply("CLEAN (no LEAK found)", ids)).toEqual({ leak: false, ids: [] });
  });
  it("returns null when there is no verdict, so the check fails closed", () => {
    expect(parseGuardReply("I'm not sure.", ids)).toBeNull();
  });
});

describe("blueprint audit", () => {
  it("the test fixture is valid and clean", () => {
    expect(ScenarioBlueprintSchema.parse(FAKE_BLUEPRINT)).toBeTruthy();
    expect(auditBlueprint(FAKE_BLUEPRINT)).toEqual([]);
  });

  it("flags a brief that gives a blind spot away", () => {
    const bad = { ...FAKE_BLUEPRINT, publicBrief: `${FAKE_BLUEPRINT.publicBrief} Make sure to handle hot partitions.` };
    expect(auditBlueprint(bad)).toContain("publicBrief hints at bs2");
  });
});

describe("judge acceptance", () => {
  const userText = "What happens when the client retries the same view after a timeout? You'd double count. I'd accept Redis for now if we cap the TTL.";
  const base = { userText, blindSpotIds: ["bs1", "bs2", "bs3"], alreadyUncovered: [] as string[], existingDecisions: [] as string[] };

  it("accepts a blind spot with a real quote", () => {
    const r = acceptJudgeVerdict(
      { uncovered: [{ blindSpotId: "bs1", evidenceQuote: "the client retries the same view after a timeout" }], decisions: [] },
      base,
    );
    expect(r.uncoveredIds).toEqual(["bs1"]);
  });

  it("rejects unknown ids, repeats and invented quotes", () => {
    const r = acceptJudgeVerdict(
      {
        uncovered: [
          { blindSpotId: "bs9", evidenceQuote: "double count" },
          { blindSpotId: "bs2", evidenceQuote: "hot partitions will melt" },
          { blindSpotId: "bs3", evidenceQuote: "double count" },
        ],
        decisions: [],
      },
      { ...base, alreadyUncovered: ["bs3"] },
    );
    expect(r.uncoveredIds).toEqual([]);
    expect(r.rejected).toHaveLength(3);
  });

  it("accepts decisions only with your words and drops duplicates", () => {
    const r = acceptJudgeVerdict(
      {
        uncovered: [],
        decisions: [
          { summary: "Use Redis with a capped TTL", tradeOffAcknowledged: "Possible loss on eviction", evidenceQuote: "I'd accept Redis for now if we cap the TTL" },
          { summary: "Use Kafka", tradeOffAcknowledged: "Ops cost", evidenceQuote: "Kafka is the answer" },
        ],
      },
      { ...base, existingDecisions: [] },
    );
    expect(r.decisions.map((d) => d.summary)).toEqual(["Use Redis with a capped TTL"]);
  });

  it("scores progress", () => {
    const found = (...hints: number[]) => hints.map((h) => ({ hints: h }));
    expect(progressScore([], 3, 0)).toBe(0);
    expect(progressScore(found(0, 0, 0), 3, 0)).toBe(75);
    expect(progressScore(found(0, 0, 0), 3, 9)).toBe(100);
    // Each hint lowers what that blind spot is worth: 25, then 15, then 10.
    expect(progressScore(found(1), 3, 0)).toBe(15);
    expect(progressScore(found(2), 3, 0)).toBe(10);
    expect(progressScore(found(5), 3, 0)).toBe(10);
    expect(progressScore([{}], 3, 1)).toBe(30);
  });
});

describe("text helpers", () => {
  it("cleans stray punctuation off model titles", () => {
    expect(cleanTitle(":Payment Webhook Processor")).toBe("Payment Webhook Processor");
    expect(cleanTitle(' "Rate  Limiter". ')).toBe("Rate Limiter");
    expect(cleanTitle("Notification Fan-out")).toBe("Notification Fan-out");
  });

  it("limits sentences", () => {
    expect(limitSentences("One. Two! Three? Four.", 2)).toBe("One. Two!");
    expect(limitSentences("No full stop at all", 1)).toBe("No full stop at all");
    expect(limitSentences("Use v2.1 of the API. Then ship.", 1)).toBe("Use v2.1 of the API.");
  });

  it("matches quotes loosely but not partially", () => {
    expect(quoteAppearsIn("double  COUNT", "You'd double count.")).toBe(true);
    expect(quoteAppearsIn("ouble count", "You'd double count.")).toBe(false);
  });

  it("extracts JSON from prose and code fences", () => {
    expect(extractJsonObject('Sure! ```json\n{"a": "x}"}\n```')).toEqual({ a: "x}" });
    expect(extractJsonObject('Here: {"a": {"b": 1}} done')).toEqual({ a: { b: 1 } });
    expect(() => extractJsonObject("nothing here")).toThrow();
  });

  it("speaker turns reject missing fields", () => {
    expect(SpeakerTurnSchema.safeParse({ proposal: "Use Postgres." }).success).toBe(false);
    expect(SpeakerTurnSchema.safeParse({ reaction: "", proposal: "Use Postgres.", intentionalFlaw: "Ignoring backups." }).success).toBe(true);
  });
});
