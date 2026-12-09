/**
 * Live model evaluation (the plan's "spike"). Not part of `npm test`.
 *
 * Runs the app's own prompts, guardrail and judge checks against real models to
 * answer the questions the fakes can't:
 *   1. Do generated blueprints pass the audit (no blind spot hinted at in the brief or persona cards)?
 *   2. Per speaker model: how often is the JSON valid, how often does a draft leak,
 *      how often does the meeting fall back to the moderator, latency, neurons.
 *   3. Judge: are explicit mentions of each blind spot credited (target 3 of 3),
 *      and are decoys ignored (target 0)?
 *   4. Does aborting a call return promptly?
 *
 * It prints every published turn next to the hidden blind spots, so a person can
 * read them and count leaks the guardrail missed (target: 0).
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { auditBlueprint, findLeakTerms, MAX_REGENERATIONS, parseGuardReply } from "../src/guardrail";
import { acceptJudgeVerdict } from "../src/judge";
import { createModelClient, isAbort, MODELS, type CallResult, type ModelChoice, type Role } from "../src/models";
import { debriefPrompt, guardPrompt, judgePrompt, scenarioPrompt, speakerPrompt, type TranscriptLine } from "../src/prompts";
import {
  DebriefSchema,
  JudgeVerdictSchema,
  ScenarioBlueprintSchema,
  SPEAKER_ROLES,
  SpeakerTurnSchema,
  TOPIC_PRESETS,
  type ScenarioBlueprint,
} from "../src/schemas";
import { limitSentences } from "../src/text";

const TOPICS = TOPIC_PRESETS.slice(0, 3);
const TURNS_PER_TOPIC = 5;

const CANDIDATES: Array<{ name: string; speaker: ModelChoice }> = [
  { name: "llama-3.3-70b (json mode)", speaker: MODELS.speaker },
  {
    name: "gemma-4-26b (prompted json)",
    // Gemma 4 reasons by default and spends the whole token budget thinking,
    // returning an empty reply. reasoningEffort: null turns that off.
    speaker: {
      id: "@cf/google/gemma-4-26b-a4b-it",
      mode: "prompted",
      maxOutputTokens: 400,
      temperature: 0.9,
      timeoutMs: 30_000,
      maxRetries: 0,
      options: { reasoningEffort: null },
    },
  },
];

const DECOYS = ["Can we get dashboards and on-call alerts in place before launch?"];

// ---------------------------------------------------------------------------

interface Tally {
  calls: number;
  failures: number;
  neurons: number;
  latencies: number[];
}

const tallies = new Map<string, Tally>();

function tally(key: string): Tally {
  let t = tallies.get(key);
  if (!t) tallies.set(key, (t = { calls: 0, failures: 0, neurons: 0, latencies: [] }));
  return t;
}

async function timed<T>(key: string, fn: () => Promise<CallResult<T>>): Promise<CallResult<T> | null> {
  const t = tally(key);
  t.calls++;
  const started = Date.now();
  try {
    const r = await fn();
    t.latencies.push(Date.now() - started);
    t.neurons += r.neurons;
    return r;
  } catch (err) {
    t.failures++;
    console.log(`  [${key}] call failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function pct(n: number, d: number): string {
  return d === 0 ? "n/a" : `${Math.round((n / d) * 100)}%`;
}

function quantile(xs: number[], q: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
}

function clientFor(speaker: ModelChoice) {
  const models: Record<Role, ModelChoice> = { ...MODELS, speaker };
  return createModelClient(env, { sessionAffinity: "eval", models });
}

// ---------------------------------------------------------------------------

describe("live models", () => {
  const blueprints: Array<{ topic: string; bp: ScenarioBlueprint }> = [];

  // One tiny call (a few neurons) to check the remote connection before spending more.
  it("preflight: reaches Workers AI", async () => {
    const r = await createModelClient(env, { sessionAffinity: "eval" }).text("guard", { system: "Reply with the single word OK.", prompt: "ping" });
    console.log(`[preflight] ${r.model} replied ${JSON.stringify(r.value)}`);
  });

  it("writes blueprints that pass the audit", async () => {
    const client = createModelClient(env, { sessionAffinity: "eval" });
    for (const topic of TOPICS) {
      let problems: string[] = [];
      for (let attempt = 0; attempt < 2; attempt++) {
        const r = await timed("scenario", () => client.structured("scenario", ScenarioBlueprintSchema, scenarioPrompt(topic, problems)));
        if (!r) continue;
        const bp: ScenarioBlueprint = {
          ...r.value,
          targetBlindSpots: r.value.targetBlindSpots.map((s, i) => ({ ...s, id: `bs${i + 1}` })),
        };
        problems = auditBlueprint(bp);
        console.log(`\n[blueprint] ${topic} (attempt ${attempt + 1}): ${problems.length ? `REJECTED: ${problems.join("; ")}` : "ok"}`);
        if (problems.length === 0) {
          blueprints.push({ topic, bp });
          for (const s of bp.targetBlindSpots) console.log(`  ${s.id} ${s.concept} — terms: ${s.leakTerms.join(", ")}`);
          break;
        }
      }
    }
    expect(blueprints.length).toBeGreaterThan(0);
  });

  for (const candidate of CANDIDATES) {
    it(`speaker: ${candidate.name}`, async () => {
      const client = clientFor(candidate.speaker);
      const key = `speaker ${candidate.name}`;
      let turns = 0;
      let drafts = 0;
      let termLeaks = 0;
      let guardLeaks = 0;
      let unreadable = 0;
      let fallbacks = 0;

      for (const { topic, bp } of blueprints) {
        console.log(`\n[${candidate.name}] ${topic}`);
        const transcript: TranscriptLine[] = [{ speaker: "moderator", content: `Welcome to the review of "${bp.title}".`, attack: null }];
        for (let i = 0; i < TURNS_PER_TOPIC; i++) {
          const role = SPEAKER_ROLES[i % SPEAKER_ROLES.length]!;
          let published: { content: string; attack: string } | null = null;
          for (let attempt = 0; attempt <= MAX_REGENERATIONS && !published; attempt++) {
            const prompt = speakerPrompt({
              role,
              title: bp.title,
              publicBrief: bp.publicBrief,
              card: bp.personaCards[role],
              transcript: transcript.slice(-10),
              decisions: [],
              pointToAnswer: i === 0 ? null : { speaker: transcript.at(-1)!.speaker, text: transcript.at(-1)!.content },
              ownEarlier: transcript.filter((l) => l.speaker === role).map((l) => l.content),
              acceptedConcerns: [],
              retry: attempt > 0 ? { kind: "leak" } : null,
            });
            const r = await timed(key, () => client.structured("speaker", SpeakerTurnSchema, prompt));
            if (!r) continue;
            drafts++;
            const content = [i === 0 ? "" : limitSentences(r.value.reaction, 2), limitSentences(r.value.proposal, 2)]
              .filter(Boolean)
              .join(" ");
            const attack = "";
            const text = content;

            const hits = findLeakTerms(text, bp.targetBlindSpots);
            if (hits.length) {
              termLeaks++;
              console.log(`  ${role} draft ${attempt + 1} LEAK(terms ${hits.join(",")}): ${text}`);
              continue;
            }
            const g = await timed("guard", () => client.text("guard", guardPrompt(bp.targetBlindSpots, text)));
            const verdict = g ? parseGuardReply(g.value, bp.targetBlindSpots.map((s) => s.id)) : null;
            if (!verdict) {
              unreadable++;
              console.log(`  ${role} draft ${attempt + 1} guard unreadable: ${JSON.stringify(g?.value)}`);
              continue;
            }
            if (verdict.leak) {
              guardLeaks++;
              console.log(`  ${role} draft ${attempt + 1} LEAK(guard ${verdict.ids.join(",")}): ${text}`);
              continue;
            }
            published = { content, attack };
            console.log(`  ${role}: ${content}${attack ? `  ↳ ${attack}` : ""}`);
            console.log(`    (hidden flaw: ${r.value.intentionalFlaw})`);
          }
          if (published) {
            turns++;
            transcript.push({ speaker: role, content: published.content, attack: published.attack || null });
          } else {
            fallbacks++;
            console.log(`  ${role}: [moderator fallback]`);
          }
        }
      }

      const t = tally(key);
      console.log(
        `\n[summary] ${candidate.name}: ${turns} turns published, ${fallbacks} fallbacks; ` +
          `JSON failures ${t.failures}/${t.calls} (${pct(t.failures, t.calls)}); ` +
          `draft leaks: terms ${termLeaks}, guard ${guardLeaks}, unreadable ${unreadable} of ${drafts} (${pct(termLeaks + guardLeaks, drafts)}); ` +
          `latency p50 ${quantile(t.latencies, 0.5)} ms, p90 ${quantile(t.latencies, 0.9)} ms; ` +
          `~${Math.round(t.neurons)} neurons (${t.calls ? Math.round(t.neurons / t.calls) : 0} per call)`,
      );
      expect(turns).toBeGreaterThan(0);
    });
  }

  it("judge credits explicit mentions and ignores decoys", async () => {
    const client = createModelClient(env, { sessionAffinity: "eval" });
    let credited = 0;
    let expected = 0;
    let falsePositives = 0;
    let decisionsFound = 0;

    for (const { topic, bp } of blueprints) {
      const ids = bp.targetBlindSpots.map((s) => s.id);
      const probes = [
        ...bp.targetBlindSpots.map((s) => ({ text: `I'm worried nobody has covered this: ${s.description}`, want: s.id })),
        ...DECOYS.map((text) => ({ text, want: null as string | null })),
        { text: "I'd accept results up to five seconds stale, because it lets us batch writes and halve the cost.", want: null },
      ];
      console.log(`\n[judge] ${topic}`);
      for (const p of probes) {
        const r = await timed("judge", () =>
          client.structured("judge", JudgeVerdictSchema, judgePrompt({ blueprint: bp, alreadyUncovered: [], transcript: [], userText: p.text })),
        );
        if (!r) continue;
        const accepted = acceptJudgeVerdict(r.value, { userText: p.text, blindSpotIds: ids, alreadyUncovered: [], existingDecisions: [] });
        if (p.want) {
          expected++;
          if (accepted.uncoveredIds.includes(p.want)) credited++;
        }
        falsePositives += accepted.uncoveredIds.filter((id) => id !== p.want).length;
        decisionsFound += accepted.decisions.length;
        console.log(
          `  ${p.want ?? "decoy"} -> uncovered [${accepted.uncoveredIds.join(",")}], decisions ${accepted.decisions.length}` +
            (accepted.rejected.length ? `, rejected: ${accepted.rejected.join("; ")}` : ""),
        );
      }
    }
    console.log(
      `\n[summary] judge: credited ${credited}/${expected} explicit mentions, ${falsePositives} false credits, ` +
        `${decisionsFound} decisions found (${blueprints.length} expected from the "I'd accept" probes)`,
    );
    expect(expected).toBeGreaterThan(0);
  });

  it("debrief explains every missed blind spot", async () => {
    const client = createModelClient(env, { sessionAffinity: "eval" });
    const first = blueprints[0];
    if (!first) return;
    const r = await timed("debrief", () =>
      client.structured("debrief", DebriefSchema, debriefPrompt({ blueprint: first.bp, uncoveredIds: [], hints: {}, decisions: [], transcript: [] })),
    );
    if (!r) return;
    const explained = new Set(r.value.missedExplanations.map((m) => m.blindSpotId));
    const ids = first.bp.targetBlindSpots.map((s) => s.id);
    console.log(
      `\n[debrief] scores ${r.value.criticalThinking.score}/${r.value.tradeOffReasoning.score}/${r.value.communicationClarity.score}; ` +
        `explained ${ids.filter((id) => explained.has(id)).length}/${ids.length} missed spots; ${r.value.nextTimeTry.length} tips`,
    );
    for (const m of r.value.missedExplanations) console.log(`  ${m.blindSpotId}: ${m.whyItMatters}`);
    expect(ids.every((id) => explained.has(id))).toBe(true);
  });

  it("abort returns promptly", async () => {
    const client = createModelClient(env, { sessionAffinity: "eval" });
    const bp = blueprints[0]?.bp;
    if (!bp) return;
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 400);
    const prompt = speakerPrompt({
      role: "pragmatist",
      title: bp.title,
      publicBrief: bp.publicBrief,
      card: bp.personaCards.pragmatist,
      transcript: [],
      decisions: [],
      pointToAnswer: null,
      ownEarlier: [],
      acceptedConcerns: [],
      retry: null,
    });
    let outcome = "completed before the abort";
    try {
      await client.structured("speaker", SpeakerTurnSchema, { ...prompt, abortSignal: controller.signal });
    } catch (err) {
      outcome = isAbort(err) ? "aborted" : `failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    console.log(`\n[abort] ${outcome} after ${Date.now() - started} ms (abort sent at 400 ms)`);
    console.log("  Whether the aborted call was still billed shows in the AI Gateway logs, not here.");
  });

  it("totals", () => {
    let neurons = 0;
    console.log("\n[totals]");
    for (const [key, t] of tallies) {
      neurons += t.neurons;
      console.log(`  ${key}: ${t.calls} calls, ${t.failures} failed, ~${Math.round(t.neurons)} neurons`);
    }
    console.log(`  all: ~${Math.round(neurons)} neurons of 10,000 free per day`);
  });
});
