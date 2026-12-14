import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { MeetingRoomAgent } from "../src/agent";
import { FAKE_BLUEPRINT, FAKE_CONFIG, FAKE_SECRET_MARKER, resetFakes } from "../src/fakes";
import { TestClient } from "./client";
import { meetingStub, newMeetingId, openMeeting, resetBudget, sleep, TOPIC } from "./helpers";

const [bs1, bs2, bs3] = FAKE_BLUEPRINT.targetBlindSpots as [
  (typeof FAKE_BLUEPRINT.targetBlindSpots)[number],
  (typeof FAKE_BLUEPRINT.targetBlindSpots)[number],
  (typeof FAKE_BLUEPRINT.targetBlindSpots)[number],
];

/** Everything that must never reach a browser before the debrief. */
const SECRETS = [
  FAKE_SECRET_MARKER,
  bs1.description,
  bs2.description,
  bs3.description,
  bs2.concept,
  bs3.concept,
  ...bs2.leakTerms,
  ...bs3.leakTerms,
  // Field names of the hidden blueprint: their presence would mean the structure leaked.
  "targetBlindSpots",
  "leakTerms",
  "personaCards",
  "intentionalFlaw",
];

function leakedSecrets(frames: string[]): string[] {
  const all = frames.join("\n").toLowerCase();
  return SECRETS.filter((s) => all.includes(s.toLowerCase()));
}

beforeEach(async () => {
  resetFakes();
  await resetBudget();
});

describe("MeetingRoomAgent", () => {
  it("runs the opening exchange, then pauses for you", async () => {
    const client = await openMeeting();
    const turns = client.turns();
    expect(turns.map((t) => t.speaker)).toEqual(["moderator", "pragmatist", "overengineer", "moderator"]);
    // The opener answers nobody; the next speaker answers the opener.
    expect(turns[1]!.replyTo).toBeNull();
    expect(turns[2]!.replyTo).toBe("pragmatist");
    expect(client.state).toMatchObject({ phase: "awaiting_user", title: FAKE_BLUEPRINT.title, speakingNow: null, tensionCount: 2 });
    client.close();
  });

  it("never sends a blind spot, a leak term or an intentional flaw to the browser before the debrief", async () => {
    const client = await openMeeting();

    await client.call(
      "sendUserMessage",
      "What happens when a phone retries the same view ping after a timeout? You would double count it. I'd accept Redis counters if we cap memory at 2 GB.",
    );
    await client.until((c) => c.state?.phase === "awaiting_user" && c.state.judging === false, "responses and the judge");
    expect(client.state!.uncovered).toEqual([{ id: "bs1", concept: bs1.concept, hints: 0 }]);
    expect(client.state!.decisions.map((d) => d.summary)).toEqual(["Accept Redis counters if we cap memory at 2 GB"]);
    expect(client.state!.progressScore).toBe(25 + 5);

    await client.call("continueDebate");
    await client.until((c) => c.state?.phase === "awaiting_user" && c.state.tensionCount === 2, "another round");

    // Six speaker turns so far, each with a private flaw that names bs2 and bs3.
    expect(client.turns().filter((t) => t.speaker !== "moderator" && t.speaker !== "user")).toHaveLength(6);
    expect(leakedSecrets(client.frames)).toEqual([]);

    // A second browser that joins late gets history and state, and nothing more.
    const late = await TestClient.connect(await currentMeetingId(client));
    const history = await late.call<unknown[]>("getHistory");
    expect(history.length).toBe(client.turns().length);
    expect(leakedSecrets(late.frames)).toEqual([]);
    late.close();

    // The debrief reveals everything.
    await client.call("endMeeting");
    await client.debrief();
    const debrief = client.state!.debrief!;
    expect(debrief.blindSpots.map((b) => [b.id, b.uncoveredByUser])).toEqual([
      ["bs1", true],
      ["bs2", false],
      ["bs3", false],
    ]);
    expect(debrief.blindSpots[1]!.whyItMatters).toBeTruthy();
    expect(debrief.personaFlaws.flatMap((p) => p.flaws).every((f) => f.includes(FAKE_SECRET_MARKER))).toBe(true);
    expect(debrief.scores?.criticalThinking.score).toBe(4);
    client.close();
  });

  it("regenerates a turn that leaks, and never publishes the leaking draft", async () => {
    FAKE_CONFIG.leakingSpeakerCalls = 1;
    const meetingId = newMeetingId();
    const client = await openMeeting(meetingId);
    expect(client.frames.join("\n").toLowerCase()).not.toContain("hot partition");
    // Two published turns took three speaker calls: the first draft was thrown away.
    expect(FAKE_CONFIG.calls.filter((c) => c.role === "speaker")).toHaveLength(3);
    // ...and kept privately with the verdict that rejected it.
    const drafts = await runInDurableObject(meetingStub(meetingId), (agent: MeetingRoomAgent) =>
      agent.sql<{ text: string; verdict: string }>`SELECT text, verdict FROM rejected_drafts`,
    );
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.text.toLowerCase()).toContain("hot partition");
    expect(drafts[0]!.verdict).toBe("leak:terms:bs2");
    client.close();
  });

  it("falls back to the moderator when every draft leaks", async () => {
    FAKE_CONFIG.leakingSpeakerCalls = 3;
    const client = await openMeeting();
    const turns = client.turns();
    expect(turns[1]).toMatchObject({ speaker: "moderator" });
    expect(turns[1]!.content).toContain("reconsidering");
    expect(client.frames.join("\n").toLowerCase()).not.toContain("hot partition");
    client.close();
  });

  it("Interrupt discards the turn being generated", async () => {
    FAKE_CONFIG.speakerDelayMs = 1500;
    const client = await TestClient.connect(newMeetingId());
    await client.call("startMeeting", TOPIC);
    await client.until((c) => c.state?.speakingNow === "pragmatist", "the Pragmatist to start thinking");

    expect(await client.call("interrupt")).toEqual({ ok: true });
    await sleep(2000); // longer than the fake speaker's delay: a late turn would have arrived by now
    expect(client.turns().some((t) => t.speaker === "pragmatist")).toBe(false);
    expect(client.state).toMatchObject({ phase: "awaiting_user", speakingNow: null });

    // Speaking mid-debate also interrupts, and the new round starts with the SRE.
    FAKE_CONFIG.speakerDelayMs = 0;
    await client.call("sendUserMessage", "Let's talk about the API first.");
    await client.until((c) => c.state?.phase === "awaiting_user" && c.state.tensionCount === 2, "the response round");
    const speakers = client.turns().map((t) => t.speaker);
    expect(speakers.slice(-4)).toEqual(["user", "sre", "pragmatist", "moderator"]);
    client.close();
  });

  it("rejects state changes from the browser", async () => {
    const client = await openMeeting();
    const before = client.state!.progressScore;
    client.sendRaw({ type: "cf_agent_state", state: { ...client.state, progressScore: 100, phase: "debrief" } });
    await client.until((c) => c.frames.some((f) => f.includes("cf_agent_state_error")), "the rejection");
    expect(client.state!.progressScore).toBe(before);
    expect(client.state!.phase).toBe("awaiting_user");
    client.close();
  });

  it("keeps history and the Decision Board after the agent restarts", async () => {
    const meetingId = newMeetingId();
    const client = await openMeeting(meetingId);
    await client.call("sendUserMessage", "I'd accept a single Postgres table for the first month.");
    await client.until((c) => c.state?.phase === "awaiting_user" && c.state.judging === false && c.state.decisions.length === 1, "the decision");
    const turnsBefore = client.turns().length;
    client.close();

    const stub = meetingStub(meetingId);
    await evictDurableObject(stub);

    const again = await TestClient.connect(meetingId);
    const history = await again.call<unknown[]>("getHistory");
    expect(history).toHaveLength(turnsBefore);
    expect(again.state!.decisions).toHaveLength(1);
    expect(again.state!.phase).toBe("awaiting_user");
    // The private tables are still there too.
    const flaws = await runInDurableObject(stub, (agent: MeetingRoomAgent) =>
      agent.sql<{ n: number }>`SELECT COUNT(*) AS n FROM turn_meta`[0]!.n,
    );
    expect(flaws).toBeGreaterThan(0);
    again.close();
  });
});

/** The meeting id is the agent instance name, which the identity frame carries. */
async function currentMeetingId(client: TestClient): Promise<string> {
  for (const f of client.frames) {
    const m = JSON.parse(f) as { type: string; name?: string };
    if (m.type === "cf_agent_identity" && m.name) return m.name;
  }
  throw new Error("no identity frame");
}
