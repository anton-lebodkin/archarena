import { beforeEach, describe, expect, it } from "vitest";
import { FAKE_CONFIG, resetFakes } from "../src/fakes";
import { TestClient } from "./client";
import { getQuota, newMeetingId, openMeeting, resetBudget, setNeuronsUsedToday, TOPIC } from "./helpers";

beforeEach(async () => {
  resetFakes();
  await resetBudget();
});

const moderatorLines = (c: TestClient) => c.turns().filter((t) => t.speaker === "moderator").map((t) => t.content);

describe("daily limits", () => {
  it("allows three meetings a day across everyone, then says when more open", async () => {
    for (let i = 0; i < 3; i++) (await openMeeting()).close();
    expect(await getQuota()).toMatchObject({ meetingsUsed: 3, meetingsLeft: 0 });

    const fourth = await TestClient.connect(newMeetingId());
    await expect(fourth.call("startMeeting", TOPIC)).rejects.toThrow(/All 3 of today's free meetings have been used.*00:00 UTC/);
    // The refused meeting is back at setup, ready for tomorrow.
    expect(fourth.state).toMatchObject({ phase: "setup", preparing: false, topic: null });
    fourth.close();
  });

  it("gives the slot back when the meeting can't be prepared", async () => {
    FAKE_CONFIG.failingRoles = ["scenario"];
    const client = await TestClient.connect(newMeetingId());
    await client.call("startMeeting", TOPIC);
    await client.until((c) => c.state?.preparing === false && c.state.error !== null, "the failure");
    expect(client.state).toMatchObject({ phase: "setup", topic: null });
    expect((await getQuota()).meetingsUsed).toBe(0);
    client.close();
  });

  it("starting the same meeting twice takes one slot", async () => {
    const client = await TestClient.connect(newMeetingId());
    const results = await Promise.allSettled([client.call("startMeeting", TOPIC), client.call("startMeeting", TOPIC)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(String((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/already started/);
    expect((await getQuota()).meetingsUsed).toBe(1);
    // Let the opening exchange finish, so its model calls don't count against the next test.
    await client.until((c) => c.state?.phase === "awaiting_user", "the opening exchange");
    client.close();
  });

  it("wraps up running meetings once the app's daily neurons run out, and refuses new ones", async () => {
    await setNeuronsUsedToday(7_990);
    FAKE_CONFIG.neuronsPerCall = 20; // the scenario call crosses the 8,000 cap
    const client = await TestClient.connect(newMeetingId());
    await client.call("startMeeting", TOPIC);
    await client.debrief();
    expect(moderatorLines(client).at(-1)).toMatch(/all the model time the app has today/);
    expect(client.turns().some((t) => t.speaker === "pragmatist")).toBe(false);
    expect((await getQuota()).exhausted).toBe(true);

    const next = await TestClient.connect(newMeetingId());
    await expect(next.call("startMeeting", TOPIC)).rejects.toThrow(/free model time is used up/);
    client.close();
    next.close();
  });

  it("wraps up a meeting that reaches its own neuron cap", async () => {
    FAKE_CONFIG.neuronsPerCall = 700; // scenario 700, then a speaker turn and its guard check reach 2,100
    const client = await TestClient.connect(newMeetingId());
    await client.call("startMeeting", TOPIC);
    await client.debrief();
    expect(client.turns().map((t) => t.speaker)).toEqual(["moderator", "pragmatist", "moderator"]);
    expect(moderatorLines(client).at(-1)).toMatch(/all the model time this meeting gets/);
    expect(client.state!.usage.estimatedNeurons).toBeGreaterThanOrEqual(2_000);
    client.close();
  });

  it("wraps up after the last round (MEETING_MAX_ROUNDS is 3 in tests)", async () => {
    const client = await openMeeting();
    expect(client.state).toMatchObject({ round: 0, maxRounds: 3 });
    for (let round = 1; round <= 2; round++) {
      await client.call("continueDebate");
      await client.until((c) => c.state?.phase === "awaiting_user" && c.state.round === round && c.state.tensionCount === 2, `round ${round}`);
    }
    await client.call("continueDebate");
    await client.debrief();
    expect(client.state!.round).toBe(3);
    expect(moderatorLines(client).at(-1)).toMatch(/out of time/);
    client.close();
  });
});
