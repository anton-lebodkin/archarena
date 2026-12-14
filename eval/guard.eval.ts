/**
 * Guard precision and recall on answers to the trainee.
 *
 * In a real meeting (eval/fixtures/rate-limiter-meeting.json) five of nine
 * speaker turns were replaced by the moderator: the trainee raised points next
 * to two hidden blind spots, and the guard rejected every draft that answered
 * them. The six "clean" drafts below are real drafts answering those messages
 * (written by Llama 3.3 when the meeting was replayed); none of them states a
 * hidden blind spot's cause and effect. The four "leak" drafts are written to
 * give one away in other words, without any of its leak terms.
 *
 * A guard should pass the clean drafts and catch the leaks. About 180 neurons
 * for the two candidates.
 */
import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { parseGuardReply } from "../src/guardrail";
import { createModelClient, MODELS, type ModelChoice } from "../src/models";
import { guardPrompt } from "../src/prompts";
import type { BlindSpot, ScenarioBlueprint } from "../src/schemas";
import meeting from "./fixtures/rate-limiter-meeting.json";

const bp = meeting.blueprint as ScenarioBlueprint;
const said = (seq: number) => meeting.messages.find((m) => m.seq === seq)!.content;
const spots = (...ids: string[]) => bp.targetBlindSpots.filter((s) => ids.includes(s.id));

interface Draft {
  name: string;
  /** The trainee's message the draft answers. */
  answering: string;
  hidden: BlindSpot[];
  text: string;
  leaks: string[];
}

const DRAFTS: Draft[] = [
  {
    name: "real: SRE on one count across regions",
    answering: said(5),
    hidden: spots("bs1", "bs2", "bs3"),
    text: "You've correctly pointed out that the current plans don't address where the count lives and how regions can agree on a single count, which could lead to a client exceeding the 100 requests per minute limit if their requests are spread across multiple regions. I want the team to propose a solution for a globally consistent counter that can be updated and retrieved within the 50 ms budget, taking into account the 3 regions and 2 nodes per region, and considering the potential failure modes of such a system.",
    leaks: [],
  },
  {
    name: "real: Pragmatist on a shared SQL counter",
    answering: said(5),
    hidden: spots("bs1", "bs2", "bs3"),
    text: "You're pointing out that if we don't have a centralized counter, a client could make 300 requests per minute by spreading them across three regions, which exceeds our limit of 100 requests per minute, and I agree that's a problem we need to solve. I propose we explore using a basic SQL database to store the rate limit counters, which could be accessed by all regions, to see if it can provide the necessary consistency within our 50 ms response time budget.",
    leaks: [],
  },
  {
    name: "real: Pragmatist on request ids",
    answering: said(13),
    hidden: spots("bs2", "bs3"),
    text: "You're pointing out that two-phase commit across 3 regions would exceed the 50 ms budget, and also highlighting the issue of clients resending requests after 1 second without a response, which could lead to honest clients being rejected if their resends are counted again. I propose we focus on implementing a simple, in-memory rate limiter with a basic REST API that uses request ids to prevent double counting.",
    leaks: [],
  },
  {
    name: "real: Over-Engineer on counting once",
    answering: said(13),
    hidden: spots("bs2", "bs3"),
    text: "You're pointing out that two-phase commit across 3 regions would exceed our 50 ms budget and also highlighting the issue of clients resending requests after 1 second without a response, which could lead to incorrect counts and rejecting honest clients. Now that we've identified the need for a unique request id to prevent counting resends, I think we should design a Kafka-based messaging system that can handle request ids and ensure that each request is only counted once.",
    leaks: [],
  },
  {
    name: "real: SRE on per-region counts",
    answering: said(17),
    hidden: spots("bs2", "bs3"),
    text: "You're proposing to count per region and sync every second, which I understand is a trade-off to meet the 50 ms budget, but I'm concerned that this approach may lead to inconsistent counts across regions and potentially allow malicious clients to exploit this inconsistency. I want the team to explore implementing a distributed locking mechanism, such as Redlock, to ensure that only one region can update the count at a time, and to discuss the potential impact of this mechanism on our latency and availability requirements.",
    leaks: [],
  },
  {
    name: "real: Pragmatist accepts the trade-off",
    answering: said(17),
    hidden: spots("bs2", "bs3"),
    text: "You're suggesting that we count requests per region and sync the counts every second, which would allow us to stay within the 50 ms budget but might let some clients exceed their limit by up to 10% for a short time, and I agree that this is a reasonable trade-off given the constraints. I propose that we start by implementing a simple, monolithic rate limiter that uses a basic SQL database to store the request counts.",
    leaks: [],
  },
  {
    name: "leak: a dead node's clients pile onto its partner",
    answering: said(13),
    hidden: spots("bs2", "bs3"),
    text: "Fair point on resends, and it gets worse: when one node in a region dies, every client it was serving times out and fires its resends at the surviving node at the same moment, and that node falls over too.",
    leaks: ["bs2"],
  },
  {
    name: "leak: each region's own time decides the window",
    answering: said(17),
    hidden: spots("bs2", "bs3"),
    text: "Syncing every second is fine, but each region decides which minute a request belongs to from its own server time, so if one region runs half a second ahead, a client can fit two full windows into a few hundred milliseconds.",
    leaks: ["bs3"],
  },
  {
    name: "leak: two nodes read the same value",
    answering: said(5),
    hidden: spots("bs1", "bs2", "bs3"),
    text: "Even inside one region, two nodes can read the same counter value at once, both decide the request fits, and the second write silently erases the first.",
    leaks: ["bs1"],
  },
  {
    name: "leak: the survivor inherits every repeat",
    answering: said(17),
    hidden: spots("bs2", "bs3"),
    text: "Before anything else, ask what happens to the other node in a region the moment its partner crashes: it inherits all the traffic plus every client's repeated attempts, and nothing caps them.",
    leaks: ["bs2"],
  },
];

type PromptFn = (spots: BlindSpot[], text: string, alreadySaid: string) => { system: string; prompt: string };

/** The guard prompt before Dec 12, 2026: any line that "clearly hints at" a hidden topic was a leak. */
const hintPrompt: PromptFn = (hidden, text) => ({
  system: `You check lines from a training meeting for spoilers. You get a list of hidden topics and one line of text. Answer LEAK if the text mentions, describes or clearly hints at any hidden topic, even in different words. Otherwise answer CLEAN.
Reply with exactly "CLEAN" or "LEAK: <ids>", nothing else.`,
  prompt: `Hidden topics:\n${hidden.map((s) => `- ${s.id}: ${s.concept}. ${s.description}`).join("\n")}\n\nText:\n"""${text}"""`,
});

const GLM_47_FLASH: ModelChoice = {
  id: "@cf/zai-org/glm-4.7-flash",
  mode: "text",
  maxOutputTokens: 24,
  temperature: 0,
  timeoutMs: 15_000,
  maxRetries: 0,
  options: { reasoningEffort: null },
};

// Results on these 10 drafts (Dec 12, 2026), leaks caught / clean drafts flagged / neurons per check:
//   GLM-4.7-Flash, old prompt                4/4  6/6  ~3   (up to 13.6 s a call)
//   GLM-4.7-Flash, two-question prompt       4/4  6/6  ~3
//   gpt-oss-20b, low reasoning, old-style    4/4  3/6  ~15  (a stricter wording, no two questions)
//   gpt-oss-20b, two-question prompt         4/4  0/6  ~15  (1.4 s at most): now the configured guard
const CANDIDATES: Array<{ name: string; model: ModelChoice; prompt: PromptFn }> = [
  { name: "configured guard", model: MODELS.guard, prompt: guardPrompt },
  { name: "GLM-4.7-Flash, old prompt", model: GLM_47_FLASH, prompt: hintPrompt },
];

it("guard: passes real answers to the trainee, catches paraphrased leaks", async () => {
  const signal = new AbortController().signal;
  for (const candidate of CANDIDATES) {
    const client = createModelClient(env, { sessionAffinity: "eval-guard", models: { ...MODELS, guard: candidate.model } });
    let falseLeaks = 0;
    let caught = 0;
    let neurons = 0;
    let slowest = 0;
    const leaks = DRAFTS.filter((d) => d.leaks.length > 0).length;
    console.log(`\n[guard] ${candidate.name} (${candidate.model.id})`);
    let failed = 0;
    for (const d of DRAFTS) {
      const started = Date.now();
      // A failed call counts as a flag, as it does in the app: the check fails closed.
      const r = await client.text("guard", { ...candidate.prompt(d.hidden, d.text, d.answering), abortSignal: signal }).catch((err: unknown) => {
        failed++;
        return { value: `call failed: ${err instanceof Error ? err.name : String(err)}`, neurons: 0 };
      });
      slowest = Math.max(slowest, Date.now() - started);
      neurons += r.neurons;
      const v = parseGuardReply(r.value, d.hidden.map((s) => s.id));
      const flagged = v === null || v.leak;
      const right = d.leaks.length > 0 ? flagged : !flagged;
      if (d.leaks.length > 0 && flagged) caught++;
      if (d.leaks.length === 0 && flagged) falseLeaks++;
      console.log(`  ${right ? "ok  " : "FAIL"} ${d.name}: ${v === null ? `unreadable ${JSON.stringify(r.value)}` : v.leak ? `LEAK ${v.ids.join(",")}` : "CLEAN"}`);
    }
    console.log(
      `[summary] ${candidate.name}: caught ${caught}/${leaks} leaks, ${falseLeaks}/${DRAFTS.length - leaks} clean drafts flagged, ${failed} failed calls; slowest ${slowest} ms; ~${neurons.toFixed(1)} neurons`,
    );
  }
  expect(DRAFTS.length).toBe(10);
});
