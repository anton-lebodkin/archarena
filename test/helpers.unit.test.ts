import { describe, expect, it } from "vitest";
import { ZodError, z } from "zod";
import { retryUntil, settle, sleep, waitFor } from "../src/async";
import {
  documentTitle,
  finishReveal,
  hintStatus,
  isNearBottom,
  keepsFollowing,
  meetingIdFromPath,
  newCredits,
  newMeetingId,
  parseServerEvent,
  timelineSteps,
  visibleMessages,
} from "../src/client/feed";
import { transcriptOf } from "../src/client/dictation";
import { formatWait, limitsFrom, nextUtcMidnight, utcDay } from "../src/limits";
import { friendlyAIError, isAbort, isAllowanceExhausted, isOutputProblem, isTimeout, ModelOutputError, tryParse } from "../src/models";
import { INITIAL_PUBLIC_STATE, type PublicMessage } from "../src/schemas";
import { dropSentences, normalize, overlap, quoteAppearsIn, REPEAT_THRESHOLD } from "../src/text";

describe("text matching across languages", () => {
  it("keeps letters in any script, drops accents, keeps C++ and C#", () => {
    expect(normalize("Café — Ünïcödé!")).toBe("cafe unicode");
    expect(normalize("C++ vs C#: which?")).toBe("c++ vs c# which");
    expect(normalize("Привет, мир")).toBe("привет мир");
    expect(normalize("缓存击穿。")).toBe("缓存击穿");
  });

  it("matches quotes in scripts with and without spaces", () => {
    expect(quoteAppearsIn("привет мир", "Он сказал: «Привет, мир!»")).toBe(true);
    expect(quoteAppearsIn("缓存击穿", "我们担心缓存击穿的问题")).toBe(true);
    expect(quoteAppearsIn("cache", "a cachet of stamps")).toBe(false);
  });
});

describe("model error handling", () => {
  it("retries as prompted JSON only when the output was the problem", () => {
    expect(isOutputProblem(new ZodError([]))).toBe(true);
    expect(isOutputProblem(new ModelOutputError("bad", { inputTokens: 1, outputTokens: 1 }))).toBe(true);
    expect(isOutputProblem(new Error("JSON Mode couldn't be met"))).toBe(true);
    expect(isOutputProblem(new Error("fetch failed"))).toBe(false);
    expect(isOutputProblem(new DOMException("The operation timed out.", "TimeoutError"))).toBe(false);
  });

  it("tells a cancel from a timeout", () => {
    const abort = new DOMException("aborted", "AbortError");
    const timeout = new DOMException("The operation timed out.", "TimeoutError");
    expect([isAbort(abort), isTimeout(abort)]).toEqual([true, false]);
    expect([isAbort(timeout), isTimeout(timeout)]).toEqual([false, true]);
  });

  it("explains the errors a person can act on", () => {
    expect(isAllowanceExhausted(new Error("AiError: 3036: you have used up your daily free allocation"))).toBe(true);
    expect(friendlyAIError(new Error("3036"))).toMatch(/resets at 00:00 UTC/);
    expect(friendlyAIError(new DOMException("x", "TimeoutError"))).toBe("The model took too long to answer.");
    expect(friendlyAIError(new Error("something else"))).toBeNull();
  });

  it("parses model JSON against a schema", () => {
    const schema = z.object({ n: z.number() });
    expect(tryParse(schema, 'Sure! ```json\n{"n": 2}\n```')).toEqual({ ok: true, value: { n: 2 } });
    expect(tryParse(schema, '{"n": "two"}').ok).toBe(false);
    expect(tryParse(schema, "no json here").ok).toBe(false);
  });
});

describe("limits", () => {
  it("reads limits from vars, ignoring values that aren't positive numbers", () => {
    expect(limitsFrom({ DAILY_MEETING_LIMIT: "5", MEETING_MAX_ROUNDS: "-1", DAILY_NEURON_CAP: "lots" })).toEqual({
      meetingsPerDay: 5,
      dailyNeuronCap: 8_000,
      meetingNeuronCap: 2_000,
      maxRounds: 10,
    });
  });

  it("works in UTC days", () => {
    const late = Date.UTC(2026, 11, 31, 23, 59);
    expect(utcDay(late)).toBe("2026-12-31");
    expect(nextUtcMidnight(late)).toBe(Date.UTC(2027, 0, 1));
  });

  it("formats the wait until reset", () => {
    expect(formatWait(20_000)).toBe("under a minute");
    expect(formatWait(35 * 60_000)).toBe("35 min");
    expect(formatWait(2 * 3_600_000)).toBe("2 h");
    expect(formatWait(4 * 3_600_000 + 12 * 60_000)).toBe("4 h 12 min");
  });
});

const msg = (id: string, seq: number, speaker: PublicMessage["speaker"] = "pragmatist"): PublicMessage => ({
  id,
  seq,
  speaker,
  content: `turn ${id}`,
  attack: null,
  ts: 0,
  kind: "say",
  replyTo: null,
  note: null,
});

describe("meeting view helpers", () => {
  it("accepts only the meeting ids the server accepts", () => {
    const id = newMeetingId();
    expect(id).toMatch(/^[a-f0-9]{16}$/);
    expect(meetingIdFromPath(`/m/${id}`)).toBe(id);
    expect(meetingIdFromPath(`/m/${id}/`)).toBe(id);
    expect(meetingIdFromPath("/m/0123456789ABCDEF")).toBeNull();
    expect(meetingIdFromPath("/m/short")).toBeNull();
  });

  it("reads only well-formed turn events", () => {
    const m = msg("a", 1);
    expect(parseServerEvent(JSON.stringify({ type: "archarena:turn", message: m }))).toEqual({ type: "archarena:turn", message: m });
    expect(parseServerEvent(JSON.stringify({ type: "cf_agent_state", state: {} }))).toBeNull();
    expect(parseServerEvent(JSON.stringify({ type: "archarena:turn", message: { id: "a" } }))).toBeNull();
    expect(parseServerEvent("not json")).toBeNull();
    expect(parseServerEvent(new ArrayBuffer(4))).toBeNull();
  });

  it("reveals queued turns one at a time", () => {
    const messages = [msg("a", 1), msg("b", 2), msg("c", 3)];
    // "a" is typing out; "b" waits behind it and isn't shown yet.
    expect(visibleMessages(messages, ["a", "b"]).map((m) => m.id)).toEqual(["a", "c"]);
    expect(finishReveal(["a", "b"], "a")).toEqual(["b"]);
    expect(finishReveal(["a", "b"], "b")).toEqual(["a"]);
    expect(finishReveal([], "a")).toEqual([]);
  });

  it("follows new text only near the bottom", () => {
    expect(isNearBottom({ scrollTop: 920, clientHeight: 400, scrollHeight: 1_400 })).toBe(true);
    expect(isNearBottom({ scrollTop: 0, clientHeight: 400, scrollHeight: 1_400 })).toBe(false);
  });

  it("keeps following when a long write-up lands before the scroll event of its own jump", () => {
    // The feed jumped from 0 to 62; by the time the event fires, the page is 1,123 px tall.
    expect(keepsFollowing(true, 0, { scrollTop: 62, clientHeight: 424, scrollHeight: 1_123 })).toBe(true);
    // Scrolling up, away from the bottom, stops following; coming back to the bottom resumes it.
    expect(keepsFollowing(true, 600, { scrollTop: 300, clientHeight: 424, scrollHeight: 1_123 })).toBe(false);
    expect(keepsFollowing(false, 300, { scrollTop: 500, clientHeight: 424, scrollHeight: 1_123 })).toBe(false);
    expect(keepsFollowing(false, 500, { scrollTop: 699, clientHeight: 424, scrollHeight: 1_123 })).toBe(true);
  });

  it("announces only what the judge newly credited", () => {
    const prev = { ...INITIAL_PUBLIC_STATE, uncovered: [{ id: "bs1", concept: "Retry storms" }] };
    const next = {
      ...prev,
      uncovered: [...prev.uncovered, { id: "bs2", concept: "Clock skew" }],
      decisions: [{ id: "d1", summary: "Use Postgres first", tradeOffAcknowledged: "write limits" }],
    };
    expect(newCredits(prev, next).map((n) => n.text)).toEqual(["Blind spot found: Clock skew", "Decision recorded: Use Postgres first"]);
    expect(newCredits(next, next)).toEqual([]);
  });

  it("puts the phase in the tab title", () => {
    expect(documentTitle({ ...INITIAL_PUBLIC_STATE, phase: "awaiting_user", title: "View counter" })).toBe(
      "● Your turn · View counter · ArchArena",
    );
    expect(documentTitle(INITIAL_PUBLIC_STATE)).toBe("ArchArena");
  });
});

describe("coaching helpers", () => {
  it("spots a speaker restating an earlier proposal, but not a new one on the same subject", () => {
    const earlier = "Start with a single Postgres table and a synchronous REST endpoint so we ship this sprint.";
    expect(overlap("Keep a single Postgres table behind one synchronous REST endpoint and ship.", earlier)).toBeGreaterThanOrEqual(REPEAT_THRESHOLD);
    expect(overlap("Batch inserts every second so Postgres sees a thousand writes instead of a million.", earlier)).toBeLessThan(REPEAT_THRESHOLD);
    // Too few content words to judge.
    expect(overlap("Ship it.", earlier)).toBe(0);
  });

  it("drops only the sentences that are flagged", () => {
    const text = "Keep request ids for five minutes. A hot partition is a separate concern. Version 2.1 adds TTLs.";
    expect(dropSentences(text, (s) => s.includes("hot partition"))).toBe("Keep request ids for five minutes. Version 2.1 adds TTLs.");
    expect(dropSentences("", () => true)).toBe("");
  });

  it("splits a numbered timeline into steps, and leaves prose alone", () => {
    expect(timelineSteps("1. A phone sends a ping. 2. The reply is lost. 3. It retries.")).toEqual([
      "A phone sends a ping.",
      "The reply is lost.",
      "It retries.",
    ]);
    expect(timelineSteps("1) Alice edits. 2) Bob edits.")).toEqual(["Alice edits.", "Bob edits."]);
    expect(timelineSteps("A phone sends a ping and the reply is lost.")).toBeNull();
  });

  it("offers a hint only while the meeting runs, one at a time, until they run out", () => {
    const running = { ...INITIAL_PUBLIC_STATE, phase: "awaiting_user" as const, maxHints: 6 };
    expect(hintStatus(running)).toEqual({ left: 6, available: true });
    expect(hintStatus({ ...running, hinting: true }).available).toBe(false);
    expect(hintStatus({ ...running, hintsUsed: 6 })).toEqual({ left: 0, available: false });
    expect(hintStatus({ ...running, phase: "debrief" }).available).toBe(false);
  });

  it("puts dictated words together: settled ones first, then the guess still being revised", () => {
    const result = (transcript: string, isFinal: boolean) => ({ isFinal, 0: { transcript } });
    expect(transcriptOf([result("the cache ", true), result("will stampede", true), result(" when it", false)])).toEqual({
      final: "the cache will stampede",
      interim: "when it",
    });
  });

  it("reads turns from older meetings, which have no kind", () => {
    const old = { id: "a", seq: 1, speaker: "sre", content: "x", attack: "y", ts: 0 };
    const parsed = parseServerEvent(JSON.stringify({ type: "archarena:turn", message: old }));
    expect(parsed?.message).toMatchObject({ kind: "say", replyTo: null, note: null });
  });
});

describe("async helpers", () => {
  it("settle catches a throw that happens before any promise exists, and a rejection", async () => {
    const thrown = await settle(() => {
      throw new Error("too early");
    });
    expect(thrown).toMatchObject({ ok: false, error: new Error("too early") });
    expect(await settle(() => Promise.reject(new Error("late")))).toMatchObject({ ok: false });
    expect(await settle(() => Promise.resolve(3))).toEqual({ ok: true, value: 3 });
  });

  it("sleep leaves no abort listener behind once it resolves", async () => {
    const controller = new AbortController();
    let listeners = 0;
    const { signal } = controller;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = (...args: Parameters<typeof add>) => (listeners++, add(...args));
    signal.removeEventListener = (...args: Parameters<typeof remove>) => (listeners--, remove(...args));
    await sleep(1, signal);
    await sleep(1, signal);
    expect(listeners).toBe(0);
  });

  it("sleep and waitFor reject when aborted; waitFor gives up quietly on timeout", async () => {
    const controller = new AbortController();
    const pending = sleep(10_000, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await expect(waitFor(() => false, { timeoutMs: 30, everyMs: 5 })).resolves.toBeUndefined();
    await expect(waitFor(() => false, { timeoutMs: 1000, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("retryUntil tells each new draft what was wrong, and gives up after the last try", async () => {
    const seen: Array<string | undefined> = [];
    const draft = async (problem?: string) => (seen.push(problem), seen.length);
    expect(await retryUntil(3, draft, (n) => (n < 3 ? `draft ${n} was bad` : null))).toBe(3);
    expect(seen).toEqual([undefined, "draft 1 was bad", "draft 2 was bad"]);
    expect(await retryUntil(2, draft, () => "always bad")).toBeNull();
  });
});
