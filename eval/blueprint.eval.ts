/**
 * Blueprint quality: are the hidden blind spots worth finding? A second model
 * grades each blind spot 0 to 2 on four criteria:
 *
 *   specific:     names which component, key, client or event in THIS system triggers it
 *   mechanism:    a concrete trigger and the failure it causes, cause to effect
 *   critical:     it can happen at the brief's numbers and loses money or data, causes an outage or breaks security
 *   discoverable: a strong engineer could reason toward it from the public brief alone
 *
 * "Strong" means specific 2, mechanism 2, critical and discoverable at least 1,
 * a name that matches the description, and not a restatement of another blind
 * spot. Anything else is weak.
 *
 * Three tests, each selectable with -t:
 *   calibration: the grader on 9 blind spots labelled by hand (5 weak, 4 strong). About 400 neurons.
 *   baseline:    the grader on the 15 blind spots the old prompt wrote (eval/fixtures). About 500 neurons.
 *   current:     5 new blueprints from the current prompt, graded. About 1,100 neurons.
 */
import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { z } from "zod";
import { auditBlueprint, dropLeakyFocusAreas } from "../src/guardrail";
import { createModelClient, MODELS, type ModelClient } from "../src/models";
import { scenarioPrompt } from "../src/prompts";
import { ScenarioBlueprintSchema, TOPIC_PRESETS, type ScenarioBlueprint } from "../src/schemas";
import { cleanLead, cleanTitle } from "../src/text";
import baseline from "./fixtures/blueprints-baseline.json";

interface Spot {
  id: string;
  concept: string;
  description: string;
}

interface Scenario {
  title: string;
  publicBrief: string;
  targetBlindSpots: Spot[];
}

const Score = z.number().int().min(0).max(2);
const GradeSchema = z.object({
  spots: z
    .array(
      z.object({
        id: z.string(),
        specific: Score,
        mechanism: Score,
        critical: Score,
        discoverable: Score,
        nameMatches: z.boolean(),
        duplicateOf: z.string(),
        reason: z.string(),
      }),
    )
    .min(1),
});
type Grade = z.infer<typeof GradeSchema>["spots"][number];

const GRADE_SHAPE = `{ "spots": [ { "id": "bs1", "specific": 0, "mechanism": 0, "critical": 0, "discoverable": 0, "nameMatches": true, "duplicateOf": "", "reason": "string" } ] }`;

function gradePrompt(s: Scenario) {
  const system = `You review training scenarios for architecture review meetings. A trainee reads only the public brief, listens to a debate, and has to discover the hidden blind spots. Most generated blind spots are generic; keep 2s for ones that clearly meet the bar. Grade each blind spot 0 to 2:

- specific: 2 only if the description names which component, key, client or event in THIS system triggers it. A textbook category described generically (partition skew, eventual consistency, idempotency, network partitions, scalability) scores 1 at most. 0 if it is not really about this system.
- mechanism: 2 only if it names a concrete trigger and the failure that follows. Vague wording such as "may not handle", "not properly designed", "issues arise", "inconsistencies" without saying what actually happens scores 0 or 1.
- critical: first ask whether it can actually happen at the brief's numbers: a 64-bit counter overflowing, or a failure that needs far more scale than the brief, scores 0. A question of product definition (what counts as a view) scores 0. Otherwise 2 if it loses money or data, causes an outage or breaks security; 1 if it degrades the system and recovers.
- discoverable: 2 if a strong engineer reading only the brief would likely raise it; 1 if they could get there with some digging; 0 if it depends on facts the brief doesn't give.
- nameMatches: whether the short concept name describes the same failure as the description.
- duplicateOf: the id of an earlier blind spot in the list that describes the same failure in other words, or "".
- reason: one sentence explaining the lowest score.`;
  const spots = s.targetBlindSpots.map((x) => `- ${x.id}: ${x.concept}. ${x.description}`).join("\n");
  return { system, prompt: `Title: ${s.title}\nPublic brief: ${s.publicBrief}\n\nBlind spots:\n${spots}`, shapeHint: GRADE_SHAPE };
}

const isStrong = (g: Grade) =>
  g.specific === 2 && g.mechanism === 2 && g.critical >= 1 && g.discoverable >= 1 && g.nameMatches && g.duplicateOf === "";

const grader = () =>
  createModelClient(env, {
    sessionAffinity: "eval-blueprint",
    // The judge model (gpt-oss-120b) with more reasoning than the app's judge gets: grading needs it more than speed.
    models: { ...MODELS, judge: { ...MODELS.judge, options: { reasoningEffort: "medium" } } },
  });

/** Grades every blind spot of every scenario and prints them; returns the strong count and neurons spent. */
async function gradeAll(client: ModelClient, scenarios: Scenario[], label: (s: Scenario) => string, expected?: Map<string, boolean>) {
  let strong = 0;
  let total = 0;
  let agree = 0;
  let neurons = 0;
  for (const s of scenarios) {
    const g = await client.structured("judge", GradeSchema, gradePrompt(s));
    neurons += g.neurons;
    console.log(`\n[scenario] ${label(s)}`);
    for (const spot of s.targetBlindSpots) {
      const grade = g.value.spots.find((x) => x.id === spot.id);
      total++;
      if (!grade) {
        console.log(`  ${spot.id} NOT GRADED ${spot.concept}`);
        continue;
      }
      const ok = isStrong(grade);
      if (ok) strong++;
      const want = expected?.get(`${s.title}/${spot.id}`);
      if (want !== undefined && want === ok) agree++;
      const flags = `${grade.nameMatches ? "" : " name≠desc"}${grade.duplicateOf ? ` dup:${grade.duplicateOf}` : ""}`;
      const label = want === undefined ? "" : want === ok ? " (agrees)" : ` (DISAGREES: labelled ${want ? "strong" : "weak"})`;
      console.log(`  ${spot.id} ${ok ? "STRONG" : "weak  "} ${spot.concept} [s${grade.specific} m${grade.mechanism} c${grade.critical} d${grade.discoverable}${flags}]${label}`);
      console.log(`      ${spot.description}`);
      console.log(`      grader: ${grade.reason}`);
    }
  }
  return { strong, total, agree, neurons };
}

// Labelled by hand. Weak: four from the old prompt's own output, one invented. Strong: written to the bar above.
const CALIBRATION: Array<Scenario & { strong: Record<string, boolean> }> = [
  {
    title: "VidVue",
    publicBrief: baseline.blueprints[0]!.publicBrief,
    targetBlindSpots: [baseline.blueprints[0]!.targetBlindSpots[1]!],
    strong: { bs2: false },
  },
  {
    title: "Distributed Rate Limiter",
    publicBrief:
      "Design a rate limiter for a public API: 40 gateway nodes in two regions, 30,000 requests per second, each customer allowed 1,000 requests per minute. Limits are shared across all nodes through one Redis cluster. Decisions must add under 5 ms. Team of 4, $15,000 a month.",
    targetBlindSpots: [
      baseline.blueprints[1]!.targetBlindSpots[2]!,
      {
        id: "bs4",
        concept: "Window boundary clock skew",
        description:
          "Each gateway node decides which one-minute window a request falls in from its own clock. With one node two seconds ahead, a customer can spend a full allowance at the end of a window on one node and again at the start of the next on another, doubling their limit.",
      },
    ],
    strong: { bs3: false, bs4: true },
  },
  {
    title: "whiteboard-sync",
    publicBrief: baseline.blueprints[2]!.publicBrief,
    targetBlindSpots: [baseline.blueprints[2]!.targetBlindSpots[1]!, baseline.blueprints[2]!.targetBlindSpots[0]!],
    strong: { bs2: false, bs1: true },
  },
  {
    title: "Fanout50M",
    publicBrief:
      "Design a notification fan-out service for a social app with 50 million users. When an account posts, each follower gets a push notification within 30 seconds. Most accounts have under 500 followers; the largest have over 20 million. Jobs go through a partitioned queue keyed by the posting account. Team of 6, $40,000 a month.",
    targetBlindSpots: [
      baseline.blueprints[4]!.targetBlindSpots[2]!,
      {
        id: "bs4",
        concept: "Celebrity post fan-out",
        description:
          "When an account with 20 million followers posts, fan-out creates 20 million jobs on that account's queue partition, so notifications from every other account on that partition wait behind it for many minutes.",
      },
    ],
    strong: { bs3: false, bs4: true },
  },
  {
    title: "Payment webhooks",
    publicBrief:
      "Design a service that receives payment webhooks from three gateways, 500 a second at peak, and records each payment in the ledger. A gateway retries a webhook if we don't answer 200 within 10 seconds. Team of 5, $20,000 a month.",
    targetBlindSpots: [
      {
        id: "bs1",
        concept: "Duplicate ledger entry on retry",
        description:
          "When the database is slow and the handler answers after the gateway's 10-second timeout, the gateway sends the same webhook again and the handler inserts a second ledger row, so one payment is recorded twice.",
      },
      {
        id: "bs2",
        concept: "Webhook scalability",
        description: "The system may not scale properly as webhook volume grows, causing issues when traffic increases.",
      },
    ],
    strong: { bs1: true, bs2: false },
  },
];

it("calibration: grader agrees with hand labels", async () => {
  const expected = new Map(CALIBRATION.flatMap((s) => Object.entries(s.strong).map(([id, v]) => [`${s.title}/${id}`, v] as const)));
  const r = await gradeAll(grader(), CALIBRATION, (s) => s.title, expected);
  console.log(`\n[summary] calibration: grader agrees with ${r.agree}/${r.total} hand labels; ~${Math.round(r.neurons)} neurons`);
  expect(r.total).toBe(expected.size);
});

it("baseline: blueprints from the old prompt", async () => {
  const r = await gradeAll(grader(), baseline.blueprints, (s) => s.title);
  console.log(`\n[summary] baseline: ${r.strong}/${r.total} blind spots strong; ~${Math.round(r.neurons)} neurons`);
  expect(r.total).toBe(15);
});

it("current: blueprints from the current prompt", async () => {
  const client = createModelClient(env, { sessionAffinity: "eval-blueprint" });
  const scenarios: Scenario[] = [];
  let neurons = 0;
  let rejected = 0;
  let failed = 0;
  for (const topic of TOPIC_PRESETS) {
    const started = Date.now();
    const r = await client.structured("scenario", ScenarioBlueprintSchema, scenarioPrompt(topic)).catch((err: unknown) => {
      console.log(`\n[blueprint] ${topic}: FAILED after ${Date.now() - started} ms: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    if (!r) {
      failed++;
      continue;
    }
    neurons += r.neurons;
    // As the app does it (MeetingRoomAgent.prepareMeeting).
    const bp: ScenarioBlueprint = dropLeakyFocusAreas({
      ...r.value,
      title: cleanTitle(r.value.title) || topic,
      publicBrief: cleanLead(r.value.publicBrief),
      targetBlindSpots: r.value.targetBlindSpots.map((s, i) => ({ ...s, id: `bs${i + 1}` })),
    });
    const problems = auditBlueprint(bp);
    if (problems.length > 0) rejected++;
    console.log(
      `\n[blueprint] ${topic}: "${bp.title}" in ${Date.now() - started} ms, ${r.usage.outputTokens} tokens out${problems.length ? ` (audit: ${problems.join("; ")})` : ""}\n  brief: ${bp.publicBrief}`,
    );
    console.log(`[blueprint-json] ${JSON.stringify({ topic, title: bp.title, publicBrief: bp.publicBrief, targetBlindSpots: bp.targetBlindSpots.map(({ id, concept, description }) => ({ id, concept, description })) })}`);
    scenarios.push(bp);
  }
  const g = await gradeAll(grader(), scenarios, (s) => s.title);
  console.log(
    `\n[summary] current: ${g.strong}/${g.total} blind spots strong; ${rejected} of ${scenarios.length} blueprints failed the audit; ${failed} calls failed; ~${Math.round(neurons + g.neurons)} neurons`,
  );
  expect(g.total).toBeGreaterThan(0);
});
