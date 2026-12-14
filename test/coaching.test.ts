import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { MeetingRoomAgent } from "../src/agent";
import { FAKE_BLUEPRINT, FAKE_CONFIG, resetFakes } from "../src/fakes";
import { FALLBACK_HINTS } from "../src/prompts";
import type { PublicMessage } from "../src/schemas";
import { TestClient } from "./client";
import { meetingStub, newMeetingId, openMeeting, resetBudget, TOPIC } from "./helpers";

const [bs1, bs2] = FAKE_BLUEPRINT.targetBlindSpots as [
  (typeof FAKE_BLUEPRINT.targetBlindSpots)[number],
  (typeof FAKE_BLUEPRINT.targetBlindSpots)[number],
];

const speakerPrompts = () => FAKE_CONFIG.calls.filter((c) => c.role === "speaker").map((c) => c.prompt);
const hintPrompts = () => FAKE_CONFIG.calls.filter((c) => c.role === "hint").map((c) => c.prompt);
const hints = (client: TestClient) => client.turns().filter((t) => t.kind === "hint");
const notes = (client: TestClient) => client.turns().filter((t) => t.kind === "note");

/** Waits for a full response round (and the judge) after you speak. */
const roundDone = (client: TestClient) =>
  client.until((c) => c.state?.phase === "awaiting_user" && c.state.tensionCount === 2 && !c.state.judging, "the response round");

beforeEach(async () => {
  resetFakes();
  await resetBudget();
});

describe("speakers answer you", () => {
  it("hands every responder your point, and calls you the trainee in their prompts", async () => {
    const client = await openMeeting();
    const before = speakerPrompts().length;
    const point = "A synchronous REST write per stroke will feel laggy at 50 requests per second.";
    await client.call("sendUserMessage", point);
    await roundDone(client);

    const round = speakerPrompts().slice(before);
    expect(round).toHaveLength(2);
    for (const prompt of round) {
      expect(prompt).toContain(`The point you must answer, from Trainee:\n"""${point}"""`);
      // "You:" in a transcript reads to a model told "You are The Pragmatist" as its own line.
      expect(prompt).not.toMatch(/^You: /m);
      expect(prompt).toMatch(/^Trainee: /m);
    }
    const responders = client.turns().slice(-3, -1);
    expect(responders.map((t) => [t.speaker, t.replyTo])).toEqual([
      ["sre", "user"],
      ["pragmatist", "user"],
    ]);
    client.close();
  });

  it("lists a speaker's own earlier lines, and gives one more try to a draft that repeats them", async () => {
    FAKE_CONFIG.speakerLines = [
      "Store every view as a row in one Postgres table and count rows on read.",
      "Publish views to Kafka and aggregate them in a stream processor.",
      "Gate the counter API behind authentication first.",
      // The Pragmatist's reply restates its opening...
      "Store every view as a row in a single Postgres table, counting rows on read.",
      // ...so it gets another go.
      "Fine: batch the inserts every second so Postgres sees 1,000 writes, not 100,000.",
    ];
    const client = await openMeeting();
    await client.call("sendUserMessage", "Counting rows on every read won't hold at 200M daily users.");
    await roundDone(client);

    const pragmatist = client.turns().filter((t) => t.speaker === "pragmatist");
    expect(pragmatist).toHaveLength(2);
    expect(pragmatist[1]!.content).toContain("batch the inserts");
    const lastPrompt = speakerPrompts().at(-1)!;
    expect(lastPrompt).toContain("Your earlier lines in this meeting (don't repeat them):\n- Store every view");
    expect(lastPrompt).toContain("Your previous draft repeated what you already said");
    client.close();
  });

  it("can discuss a blind spot you just raised, once the judge credits it", async () => {
    FAKE_CONFIG.judgeDelayMs = 400; // the speaker's draft is ready before the judge is
    const client = await openMeeting();
    FAKE_CONFIG.speakerLines = ["Agreed, so dedupe each ping on a request id before it is counted."];
    const sreCalls = () => FAKE_CONFIG.calls.filter((c) => c.role === "speaker" && c.tag === "sre").length;
    await client.call("sendUserMessage", "Phones retry after a timeout, so we would double count views.");
    await roundDone(client);

    expect(client.state!.uncovered.map((u) => u.id)).toEqual(["bs1"]);
    const sre = client.turns().filter((t) => t.speaker === "sre").at(-1)!;
    expect(sre.content).toContain("dedupe each ping");
    // Published as drafted: the SRE's one call was enough.
    expect(sreCalls()).toBe(1);
    // Once found, a blind spot is no longer secret to the speakers either.
    expect(speakerPrompts().at(-1)).toContain(`accepts as real: ${bs1.concept}`);
    client.close();
  });

  it("can answer your point in your own words even when the judge didn't credit it", async () => {
    FAKE_CONFIG.failingRoles = ["judge"];
    const client = await openMeeting();
    FAKE_CONFIG.speakerLines = ["You're right to worry about a hot partition on one viral video; let's measure it first."];
    const sreCalls = () => FAKE_CONFIG.calls.filter((c) => c.role === "speaker" && c.tag === "sre").length;
    await client.call("sendUserMessage", "What happens to the hot partition when one video goes viral?");
    await roundDone(client);
    expect(client.state!.uncovered).toEqual([]);
    const sre = client.turns().filter((t) => t.speaker === "sre").at(-1)!;
    expect(sre.content).toContain("hot partition on one viral video");
    expect(sreCalls()).toBe(1);
    client.close();
  });

  it("still regenerates a draft about a blind spot you haven't found", async () => {
    const client = await openMeeting();
    FAKE_CONFIG.speakerLines = ["Shard by video id, though a hot partition from one viral video could melt a node."];
    await client.call("sendUserMessage", "Phones retry after a timeout, so we would double count views.");
    await roundDone(client);
    expect(client.frames.join("\n").toLowerCase()).not.toContain("hot partition");
    client.close();
  });
});

describe("hints", () => {
  it("nudges gently, then asks a pointed question, then moves to the next blind spot", async () => {
    const client = await openMeeting();
    for (let i = 1; i <= 3; i++) {
      await client.call("requestHint");
      await client.until((c) => hints(c).length === i && c.state?.hinting === false, `hint ${i}`);
    }
    const prompts = hintPrompts();
    expect(prompts[0]).toContain("Hint level: 1");
    expect(prompts[0]).toContain(bs1.concept);
    expect(prompts[1]).toContain("Hint level: 2");
    expect(prompts[1]).toContain(bs1.concept);
    expect(prompts[1]).toContain("Earlier hints for it: \"What does a phone do");
    expect(prompts[2]).toContain("Hint level: 1");
    expect(prompts[2]).toContain(bs2.concept);
    expect(client.state!.hintsUsed).toBe(3);
    expect(hints(client).every((h) => h.speaker === "moderator")).toBe(true);
    client.close();
  });

  it("replaces a hint that gives the answer away", async () => {
    FAKE_CONFIG.hintReplies = ["Ask how you would dedupe the pings.", "Think about an idempotency key."];
    const client = await openMeeting();
    await client.call("requestHint");
    await client.until((c) => hints(c).length === 1, "the hint");
    expect(hints(client)[0]!.content).toBe(FALLBACK_HINTS[1]);
    expect(client.frames.join("\n").toLowerCase()).not.toMatch(/dedupe|idempotency/);
    client.close();
  });

  it("lowers what a blind spot is worth, and keeps hints out of the debate", async () => {
    const client = await openMeeting();
    await client.call("requestHint");
    await client.until((c) => hints(c).length === 1, "the hint");
    const hintText = hints(client)[0]!.content;

    await client.call("sendUserMessage", "Phones retry after a timeout, so we would double count views.");
    await roundDone(client);
    expect(client.state!.uncovered).toEqual([{ id: "bs1", concept: bs1.concept, hints: 1 }]);
    expect(client.state!.progressScore).toBe(15);
    // Speakers and the judge never read the hint.
    const debateCalls = FAKE_CONFIG.calls.filter((c) => c.role === "speaker" || c.role === "judge");
    expect(debateCalls.some((c) => c.prompt.includes(hintText))).toBe(false);
    client.close();
  });

  it("runs out after two per blind spot", async () => {
    const client = await openMeeting();
    for (let i = 1; i <= 6; i++) {
      await client.call("requestHint");
      await client.until((c) => hints(c).length === i && c.state?.hinting === false, `hint ${i}`);
    }
    await expect(client.call("requestHint")).rejects.toThrow(/used every hint/);
    expect(client.state).toMatchObject({ hintsUsed: 6, maxHints: 6 });
    client.close();
  });

  it("isn't available before the meeting starts", async () => {
    const client = await TestClient.connect(newMeetingId());
    await expect(client.call("requestHint")).rejects.toThrow(/only available while the meeting is running/);
    client.close();
  });
});

describe("write-ups of found blind spots", () => {
  it("explains what you found, and cuts anything that points at a blind spot still hidden", async () => {
    const client = await openMeeting();
    await client.call("sendUserMessage", "Phones retry after a timeout, so we would double count views.");
    await client.until((c) => notes(c).length === 1 && c.state?.notesPending === 0, "the write-up");

    const note = notes(client)[0]!.note!;
    expect(note).toMatchObject({ spotId: "bs1", concept: bs1.concept });
    expect(note.theProblem).toMatch(/cannot tell a lost request from a lost reply/);
    expect(note.example).toMatch(/^1\. /);
    // The fake's second approach and last sentence name another blind spot: both are gone.
    expect(note.approaches.map((a) => a.name)).toEqual(["Request ids"]);
    expect(note.inThisSystem).toBe("Start with request ids kept for a few minutes.");
    expect(client.frames.join("\n").toLowerCase()).not.toContain("hot partition");

    // A browser that joins later gets the write-up from history.
    const history = await client.call<PublicMessage[]>("getHistory");
    expect(history.find((m) => m.kind === "note")?.note).toEqual(note);
    client.close();
  });

  it("writes each blind spot up once", async () => {
    const meetingId = newMeetingId();
    const client = await openMeeting(meetingId);
    await client.call("sendUserMessage", "Phones retry after a timeout, so we would double count views.");
    await client.until((c) => notes(c).length === 1, "the write-up");
    await runInDurableObject(meetingStub(meetingId), (agent: MeetingRoomAgent) =>
      agent.writeNote({ spotId: "bs1", messageId: "whatever" }),
    );
    expect(notes(client)).toHaveLength(1);
    client.close();
  });

  it("skips the write-up when its model fails, without leaving the board waiting", async () => {
    FAKE_CONFIG.failingRoles = ["note"];
    const client = await TestClient.connect(newMeetingId());
    await client.call("startMeeting", TOPIC);
    await client.until((c) => c.state?.phase === "awaiting_user", "the opening exchange");
    await client.call("sendUserMessage", "Phones retry after a timeout, so we would double count views.");
    await roundDone(client);
    await client.until((c) => c.state?.notesPending === 0, "the write-up to give up");
    expect(notes(client)).toHaveLength(0);
    expect(client.state!.uncovered.map((u) => u.id)).toEqual(["bs1"]);
    client.close();
  });
});
