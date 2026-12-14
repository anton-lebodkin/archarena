import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { MeetingRoomAgent } from "../src/agent";
import { FAKE_BLUEPRINT, FAKE_CONFIG, resetFakes } from "../src/fakes";
import { limitsFrom } from "../src/limits";
import { abandonedUsage, createModelClient, estimateNeurons, MODELS, type UsageReport } from "../src/models";
import type { PublicMessage } from "../src/schemas";
import { TestClient } from "./client";
import { getQuota, meetingStub, newMeetingId, openMeeting, resetBudget, sleep, TOPIC } from "./helpers";

beforeEach(async () => {
  resetFakes();
  await resetBudget();
});

const spots = FAKE_BLUEPRINT.targetBlindSpots.map((s) => ({ concept: s.concept, term: s.leakTerms[0]! }));
const [bs1, bs2, bs3] = [spots[0]!, spots[1]!, spots[2]!];

describe("inputs", () => {
  it("checks topics and messages on the server", async () => {
    const client = await TestClient.connect(newMeetingId());
    await expect(client.call("startMeeting", "ab")).rejects.toThrow("Pick a topic between 3 and 200 characters.");
    await expect(client.call("startMeeting", 42)).rejects.toThrow("Pick a topic between 3 and 200 characters.");
    await expect(client.call("startMeeting", "x".repeat(201))).rejects.toThrow("Pick a topic between 3 and 200 characters.");
    expect(client.state).toMatchObject({ phase: "setup", preparing: false });
    expect((await getQuota()).meetingsUsed).toBe(0);

    await client.call("startMeeting", TOPIC);
    await client.until((c) => c.state?.phase === "awaiting_user", "the opening exchange");
    await expect(client.call("sendUserMessage", "   ")).rejects.toThrow("Write something first.");
    await expect(client.call("sendUserMessage", { text: "hi" })).rejects.toThrow("Write something first.");
    await expect(client.call("sendUserMessage", "x".repeat(2001))).rejects.toThrow("Keep it under 2,000 characters.");
    client.close();
  });
});

describe("model failures", () => {
  it("a failing speaker hands the floor back with a banner, and the meeting goes on", async () => {
    FAKE_CONFIG.failingRoles = ["speaker"];
    const client = await TestClient.connect(newMeetingId());
    await client.call("startMeeting", TOPIC);
    await client.until((c) => c.state?.error !== null && c.state?.phase === "awaiting_user", "the banner");
    expect(client.state).toMatchObject({ speakingNow: null, error: "A speaker failed to answer. The floor is yours." });

    FAKE_CONFIG.failingRoles = [];
    await client.call("continueDebate");
    expect(client.state!.error).toBeNull();
    await client.until((c) => c.state?.phase === "awaiting_user" && c.state.tensionCount === 2, "the next round");
    client.close();
  });

  it("a speaker that times out says so", async () => {
    FAKE_CONFIG.failingRoles = ["speaker"];
    FAKE_CONFIG.failure = "timeout";
    const client = await TestClient.connect(newMeetingId());
    await client.call("startMeeting", TOPIC);
    await client.until((c) => c.state?.error !== null && c.state?.phase === "awaiting_user", "the banner");
    expect(client.state!.error).toBe("A speaker took too long to answer. The floor is yours.");
    client.close();
  });

  it("the spoiler check fails closed when the guard's reply can't be read", async () => {
    FAKE_CONFIG.guardReply = "Not sure.";
    const client = await openMeeting();
    // Every draft counts as a leak, so the moderator speaks instead of each persona.
    expect(client.turns().slice(1, 3).map((t) => t.speaker)).toEqual(["moderator", "moderator"]);
    expect(client.turns().some((t) => t.speaker === "pragmatist" || t.speaker === "overengineer")).toBe(false);
    client.close();
  });

  it("a failed judge call doesn't leave the board stuck on reviewing", async () => {
    FAKE_CONFIG.failingRoles = ["judge"];
    const client = await openMeeting();
    await client.call("sendUserMessage", `What about ${bs1.term}?`);
    await client.until((c) => c.state?.phase === "awaiting_user" && c.state.judging === false, "the judge to give up");
    expect(client.state!.uncovered).toEqual([]);
    client.close();
  });

  it("a failed debrief still reveals the blind spots", async () => {
    FAKE_CONFIG.failingRoles = ["debrief"];
    const client = await openMeeting();
    await client.call("endMeeting");
    await client.debrief();
    const debrief = client.state!.debrief!;
    expect(debrief.scores).toBeNull();
    expect(debrief.blindSpots.map((b) => b.concept)).toEqual([bs1.concept, bs2.concept, bs3.concept]);
    expect(client.state!.error).toMatch(/written feedback failed/);
    client.close();
  });
});

describe("budget", () => {
  it("charges a model call the app abandons, which Workers AI still bills", async () => {
    // Stands in for the AI binding: it never answers, and fails once the request is aborted.
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const AI = {
      run: (_model: string, _input: unknown, options?: { signal?: AbortSignal }) =>
        new Promise((_, reject) => {
          started();
          options?.signal?.addEventListener("abort", () => reject(options.signal!.reason));
        }),
    } as unknown as Ai;
    const reports: UsageReport[] = [];
    const client = createModelClient({ AI, AI_GATEWAY_ID: "default", USE_FAKE_MODELS: "false" }, { onUsage: (u) => void reports.push(u) });

    const interrupt = new AbortController();
    const call = client.text("speaker", { system: "You are the SRE.", prompt: "Answer the trainee.", abortSignal: interrupt.signal });
    await running;
    interrupt.abort();
    await expect(call).rejects.toThrow();

    const most = abandonedUsage(MODELS.speaker, "You are the SRE.", "Answer the trainee.");
    expect(most.outputTokens).toBe(MODELS.speaker.maxOutputTokens);
    expect(reports).toEqual([{ role: "speaker", model: MODELS.speaker.id, ...most, neurons: estimateNeurons(MODELS.speaker.id, most.inputTokens, most.outputTokens) }]);
  });
});

describe("timing", () => {
  it("a message sent while a speaker is thinking replaces that turn", async () => {
    FAKE_CONFIG.speakerDelayMs = 1500;
    const client = await TestClient.connect(newMeetingId());
    await client.call("startMeeting", TOPIC);
    await client.until((c) => c.state?.speakingNow === "pragmatist", "the Pragmatist to start thinking");
    await client.call("sendUserMessage", "Before you start: who reads these counts, and how fresh must they be?");
    FAKE_CONFIG.speakerDelayMs = 0;
    await client.until((c) => c.state?.phase === "awaiting_user" && c.state.tensionCount === 2, "the response round");
    await sleep(1600); // past the cancelled call's delay: its turn would have landed by now
    expect(client.turns().map((t) => t.speaker)).toEqual(["moderator", "user", "sre", "pragmatist", "moderator"]);
    client.close();
  });

  it("ending during a turn drops it and goes straight to the debrief", async () => {
    FAKE_CONFIG.speakerDelayMs = 1500;
    const client = await TestClient.connect(newMeetingId());
    await client.call("startMeeting", TOPIC);
    await client.until((c) => c.state?.speakingNow === "pragmatist", "the Pragmatist to start thinking");
    await client.call("endMeeting");
    await client.debrief();
    await sleep(1600);
    expect(client.turns().map((t) => t.speaker)).toEqual(["moderator", "moderator"]);
    client.close();
  });

  it("a message sent right before ending is still judged, before the debrief", async () => {
    const client = await openMeeting();
    await Promise.all([client.call("sendUserMessage", `Retries cause ${bs1.term}.`), client.call("endMeeting")]);
    await client.debrief();
    expect(client.state!.judging).toBe(false);
    expect(client.state!.debrief!.blindSpots[0]).toMatchObject({ id: "bs1", uncoveredByUser: true });
    client.close();
  });

  it("finding every blind spot ends the meeting", async () => {
    const client = await openMeeting();
    await client.call("sendUserMessage", `My worries: ${bs1.term}, ${bs2.term} and ${bs3.term}.`);
    await client.debrief();
    expect(client.state!.uncovered.map((u) => u.id)).toEqual(["bs1", "bs2", "bs3"]);
    const moderatorLines = client.turns().filter((t) => t.speaker === "moderator" && t.kind === "say");
    expect(moderatorLines.at(-1)!.content).toMatch(/found every blind spot/);
    // Each find still gets its write-up, after the meeting closes.
    await client.until((c) => c.turns().filter((t) => t.kind === "note").length === 3 && c.state?.notesPending === 0, "three write-ups");
    client.close();
  });
});

describe("restarts and storage", () => {
  it("a restart while preparing clears the spinner and gives the slot back", async () => {
    const meetingId = newMeetingId();
    const first = await TestClient.connect(meetingId);
    first.close();
    const stub = meetingStub(meetingId);
    // As if a deploy landed mid-preparation: the slot is taken and the state says "preparing".
    await env.DailyBudget.getByName("global").reserveMeeting(meetingId, limitsFrom(env));
    await runInDurableObject(stub, (agent: MeetingRoomAgent) => agent.setState({ ...agent.state, preparing: true, topic: TOPIC }));
    await evictDurableObject(stub);

    const again = await TestClient.connect(meetingId);
    await again.until((c) => c.state?.preparing === false, "recovery");
    expect(again.state!.error).toMatch(/interrupted/);
    expect((await getQuota()).meetingsUsed).toBe(0);
    again.close();
  });

  it("settles a message whose judge task was lost", async () => {
    const meetingId = newMeetingId();
    (await openMeeting(meetingId)).close();
    const stub = meetingStub(meetingId);
    await runInDurableObject(stub, (agent: MeetingRoomAgent) => {
      agent.sql`INSERT INTO messages (id, speaker, content, attack, ts) VALUES ('lost', 'user', 'A message from before a crash', NULL, 0)`;
      agent.setState({ ...agent.state, judging: true });
    });
    await evictDurableObject(stub);

    const again = await TestClient.connect(meetingId);
    await again.until((c) => c.state?.judging === false, "the lost message to be settled");
    const verdict = await runInDurableObject(stub, (agent: MeetingRoomAgent) =>
      agent.sql<{ verdict: string }>`SELECT verdict FROM judge_results WHERE message_id = 'lost'`[0]?.verdict,
    );
    expect(verdict).toBe("skipped");
    again.close();
  });

  it("upgrades a meeting stored with the first schema", async () => {
    const meetingId = newMeetingId();
    const client = await openMeeting(meetingId);
    const turns = client.turns().length;
    client.close();
    const stub = meetingStub(meetingId);
    // Put the messages table back the way schema 1 left it.
    await runInDurableObject(stub, (agent: MeetingRoomAgent) => {
      agent.sql`ALTER TABLE messages DROP COLUMN kind`;
      agent.sql`ALTER TABLE messages DROP COLUMN reply_to`;
      agent.sql`ALTER TABLE messages DROP COLUMN data`;
      agent.sql`ALTER TABLE messages ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0`;
      agent.sql`DROP TABLE rejected_drafts`;
      agent.sql`UPDATE meta SET value = '1' WHERE key = 'schema_version'`;
    });
    await evictDurableObject(stub);

    const again = await TestClient.connect(meetingId);
    const history = await again.call<PublicMessage[]>("getHistory");
    expect(history).toHaveLength(turns);
    // Old lines read as ordinary debate lines.
    expect(history.every((m) => m.kind === "say" && m.note === null)).toBe(true);
    const { columns, drafts, version } = await runInDurableObject(stub, (agent: MeetingRoomAgent) => ({
      columns: agent.sql<{ name: string }>`SELECT name FROM pragma_table_info('messages')`.map((r) => r.name),
      drafts: agent.sql<{ n: number }>`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'rejected_drafts'`[0]!.n,
      version: agent.sql<{ value: string }>`SELECT value FROM meta WHERE key = 'schema_version'`[0]!.value,
    }));
    expect(columns).not.toContain("epoch");
    expect(columns).toEqual(expect.arrayContaining(["kind", "reply_to", "data"]));
    expect(drafts).toBe(1);
    expect(version).toBe("4");
    again.close();
  });

  it("schedules its own deletion once", async () => {
    const meetingId = newMeetingId();
    (await TestClient.connect(meetingId)).close();
    const stub = meetingStub(meetingId);
    await evictDurableObject(stub);
    (await TestClient.connect(meetingId)).close();
    const schedules = await runInDurableObject(stub, (agent: MeetingRoomAgent) => agent.getSchedules());
    const expiry = schedules.filter((s) => s.callback === "expireMeeting");
    expect(expiry).toHaveLength(1);
    const days = (expiry[0]!.time * 1000 - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
  });
});
