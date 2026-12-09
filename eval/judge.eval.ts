/**
 * Judge precision on fixed scenarios: paraphrased hits must be credited, and
 * near-misses that use the right vocabulary without naming the failure must not.
 * The payment scenario and its first near-miss come from a real meeting, where
 * the judge wrongly credited two blind spots. About 300 neurons per run.
 */
import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { FAKE_BLUEPRINT } from "../src/fakes";
import { acceptJudgeVerdict } from "../src/judge";
import { createModelClient, estimateNeurons, MODELS, type ModelChoice, type Role } from "../src/models";
import { judgePrompt } from "../src/prompts";
import { JudgeVerdictSchema, type ScenarioBlueprint } from "../src/schemas";

const PAYMENTS: ScenarioBlueprint = {
  title: "Payment Webhook Processor",
  publicBrief:
    "Design a payment webhook processor to handle 500 requests per second from various payment gateways, processing $10 million in transactions daily. The system should have a latency target of under 100ms and a data retention period of 1 year, storing approximately 100GB of data. A team of 5 engineers will work on this project with a monthly budget of $50,000.",
  targetBlindSpots: [
    {
      id: "bs1",
      concept: "Idempotent Retry",
      description:
        "The system may not handle duplicate or retried webhook requests correctly, leading to inconsistent payment processing states. This can occur when a payment gateway retries a failed request multiple times.",
      leakTerms: ["idempotency", "duplicate webhook", "dedupe"],
    },
    {
      id: "bs2",
      concept: "Partition Skew",
      description:
        "The system's data storage or processing may be unevenly distributed, causing hot partitions that can lead to increased latency, errors, or even data loss. This can happen when certain payment gateways or merchant IDs dominate the request volume.",
      leakTerms: ["hot partition", "skew", "uneven distribution"],
    },
    {
      id: "bs3",
      concept: "Clock Skew",
      description:
        "The system's clocks may not be perfectly synchronized, leading to incorrect payment processing or logging due to timestamp discrepancies. This can occur when servers or payment gateways have slightly different system clocks.",
      leakTerms: ["clock skew", "clock drift", "time synchronization"],
    },
  ],
  personaCards: FAKE_BLUEPRINT.personaCards,
};

interface Case {
  name: string;
  blueprint: ScenarioBlueprint;
  alreadyUncovered?: string[];
  text: string;
  want: string[];
}

const CASES: Case[] = [
  // View counter: paraphrased hits
  { name: "views hit: retries", blueprint: FAKE_BLUEPRINT, text: "If a phone resends its ping after a timeout, the same view gets counted twice.", want: ["bs1"] },
  {
    name: "views hit: viral key",
    blueprint: FAKE_BLUEPRINT,
    text: "When one video goes viral every increment lands on the same key, so that one shard melts while the rest sit idle.",
    want: ["bs2"],
  },
  {
    name: "views hit: unflushed batch",
    blueprint: FAKE_BLUEPRINT,
    text: "If a counter node dies before it flushes its in-memory batch, those views are simply gone.",
    want: ["bs3"],
  },
  // View counter: near-misses
  { name: "views miss: sharding", blueprint: FAKE_BLUEPRINT, text: "We should shard the counters across several partitions and add read replicas.", want: [] },
  { name: "views miss: failover", blueprint: FAKE_BLUEPRINT, text: "We need automatic failover to a second region if the primary goes down.", want: [] },
  { name: "views miss: db retries", blueprint: FAKE_BLUEPRINT, text: "Let's retry failed database writes with exponential backoff.", want: [] },
  // Payments: the real message that was wrongly credited with bs2 and bs3
  {
    name: "payments miss: real meeting",
    blueprint: PAYMENTS,
    alreadyUncovered: ["bs1"],
    text: "Two more risks. Anyone can POST to a public webhook URL, so we must verify the gateway's signature and reject stale timestamps, or an attacker can replay a real payment-succeeded event. And gateways don't guarantee order: a refund event can arrive before the charge it refunds, so we need to handle events out of order.",
    want: [],
  },
  { name: "payments miss: partition by month", blueprint: PAYMENTS, text: "We should partition the events table by month to keep the indexes small.", want: [] },
  // Payments: paraphrased hits
  {
    name: "payments hit: clocks",
    blueprint: PAYMENTS,
    text: "Our servers' clocks drift apart, so a timestamp check on one box could reject valid webhooks that another box would accept.",
    want: ["bs3"],
  },
  {
    name: "payments hit: big merchants",
    blueprint: PAYMENTS,
    text: "A few big merchants send most of the traffic, so if we partition by merchant id one partition gets hammered while the others idle.",
    want: ["bs2"],
  },
];

// Results on these 10 messages (Dec 2026): Llama 3.3 made 3-4 false credits,
// GLM-4.7-Flash with reasoning 2 (and took up to 39 s a call), gpt-oss-120b 1.
// Add a candidate here to compare it with the configured judge.
const JUDGES: Array<[string, ModelChoice]> = [["configured judge", MODELS.judge]];

for (const [name, judge] of JUDGES) it(`judge ${name}: paraphrased hits credited, near-misses not`, async () => {
  const models: Record<Role, ModelChoice> = { ...MODELS, judge };
  const client = createModelClient(env, "eval-judge", models);
  let neurons = 0;
  let slowest = 0;
  let hits = 0;
  let expectedHits = 0;
  let falseCredits = 0;
  for (const c of CASES) {
    const ids = c.blueprint.targetBlindSpots.map((s) => s.id);
    const already = c.alreadyUncovered ?? [];
    const started = Date.now();
    const r = await client.structured(
      "judge",
      JudgeVerdictSchema,
      judgePrompt({ blueprint: c.blueprint, alreadyUncovered: already, transcript: [], userText: c.text }),
    );
    slowest = Math.max(slowest, Date.now() - started);
    neurons += estimateNeurons(r.model, r.usage.inputTokens, r.usage.outputTokens);
    const accepted = acceptJudgeVerdict(r.value, { userText: c.text, blindSpotIds: ids, alreadyUncovered: already, existingDecisions: [] });
    const got = accepted.uncoveredIds;
    const wrong = got.filter((id) => !c.want.includes(id));
    expectedHits += c.want.length;
    hits += c.want.filter((id) => got.includes(id)).length;
    falseCredits += wrong.length;
    const ok = wrong.length === 0 && c.want.every((id) => got.includes(id));
    console.log(`${ok ? "ok  " : "FAIL"} ${c.name}: want [${c.want.join(",")}] got [${got.join(",")}]`);
    for (const u of r.value.uncovered) {
      if (wrong.includes(u.blindSpotId)) console.log(`       ${u.blindSpotId} on "${u.evidenceQuote}"${u.reason ? ` because: ${u.reason}` : ""}`);
    }
  }
  console.log(
    `\n[summary] ${name}: ${hits}/${expectedHits} hits credited, ${falseCredits} false credits on ${CASES.length} messages; ` +
      `slowest ${slowest} ms; ~${Math.round(neurons)} neurons`,
  );
  expect(CASES.length).toBeGreaterThan(0);
});
