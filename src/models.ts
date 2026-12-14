import { CloudflareAIError, createAI, type ModelOptions } from "agents/models/ai-sdk";
import { generateText, NoObjectGeneratedError, Output } from "ai";
import { ZodError, type z } from "zod";
import { createFakeModelClient } from "./fakes";
import { extractJsonObject } from "./text";

export type Role = "scenario" | "speaker" | "guard" | "judge" | "debrief" | "hint" | "note";

/**
 * json:     Workers AI JSON mode through the AI SDK's Output.object (documented for Llama 3.3).
 *           Constrained decoding favours the shortest valid output, so an optional
 *           array comes back empty: the live eval saw the judge credit 0 of 9 blind
 *           spots this way. Use it only where every field is required text.
 * prompted: ask for JSON in the prompt, then extract and validate it in code.
 * text:     plain text (the guard answers CLEAN or LEAK: ...).
 */
export type CallMode = "json" | "prompted" | "text";

export interface ModelChoice {
  /** A Workers AI id (`@cf/...`) or an AI Gateway catalog id (`openai/...`, `google/...`, `anthropic/...`). */
  id: string;
  mode: CallMode;
  maxOutputTokens: number;
  temperature: number;
  /** Each request is cancelled after this long, so a hung call can't leave a meeting stuck. */
  timeoutMs: number;
  /** The AI SDK's own retries on failed requests. 0 where the caller already retries (speakers, guard). */
  maxRetries: number;
  options?: ModelOptions;
}

const LLAMA_33 = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const GLM_47_FLASH = "@cf/zai-org/glm-4.7-flash";
const GPT_OSS_120B = "@cf/openai/gpt-oss-120b";
const GPT_OSS_20B = "@cf/openai/gpt-oss-20b";

const LOW_REASONING: Pick<ModelChoice, "options"> = { options: { reasoningEffort: "low" } };

/**
 * Which model plays which role. This is the one place to change it. Moving a
 * role to an outside provider is a matter of changing `id` to its AI Gateway
 * catalog name; that provider then bills per token.
 *
 * maxOutputTokens is always set: without it Workers AI stops at 256 tokens
 * without saying so (cloudflare/agents#2681).
 *
 * Reasoning models (GLM-4.7, Gemma 4, gpt-oss) think by default. With a short
 * token budget they can spend all of it thinking and return an empty reply, so
 * give them `options: { reasoningEffort: null }` unless the role needs reasoning.
 */
export const MODELS: Record<Role, ModelChoice> = {
  scenario: { id: LLAMA_33, mode: "json", maxOutputTokens: 2000, temperature: 0.8, timeoutMs: 60_000, maxRetries: 1 },
  // Speakers regenerate on their own (see produceTurn), so the SDK doesn't retry them too.
  speaker: { id: LLAMA_33, mode: "json", maxOutputTokens: 400, temperature: 0.9, timeoutMs: 30_000, maxRetries: 0 },
  // gpt-oss-20b guards: on eval/guard.eval.ts it passed 6 of 6 real answers to the trainee and caught
  // 4 of 4 paraphrased leaks; GLM-4.7-Flash flagged all 6 answers whatever the prompt said.
  // maxOutputTokens covers its reasoning as well as the one-line verdict.
  guard: { id: GPT_OSS_20B, mode: "text", maxOutputTokens: 600, temperature: 0, timeoutMs: 15_000, maxRetries: 0, ...LOW_REASONING },
  // The judge and debrief return lists, which JSON mode leaves empty (see CallMode).
  // gpt-oss-120b judges: on eval/judge.eval.ts it made 1 false credit on 10
  // near-miss messages where Llama 3.3 made 3-4, at the same cost per call.
  // maxOutputTokens covers its reasoning as well as the JSON.
  judge: { id: GPT_OSS_120B, mode: "prompted", maxOutputTokens: 3000, temperature: 0, timeoutMs: 45_000, maxRetries: 1, ...LOW_REASONING },
  debrief: { id: LLAMA_33, mode: "prompted", maxOutputTokens: 1600, temperature: 0.3, timeoutMs: 60_000, maxRetries: 1 },
  // Hints must steer without naming the answer, a negative constraint gpt-oss keeps better than Llama.
  // The caller retries a hint that gives too much away, so the SDK doesn't retry too.
  hint: { id: GPT_OSS_120B, mode: "prompted", maxOutputTokens: 1500, temperature: 0.5, timeoutMs: 30_000, maxRetries: 0, ...LOW_REASONING },
  // The write-up of a found blind spot: the longest prose in the app, so it gets the stronger writer.
  note: { id: GPT_OSS_120B, mode: "prompted", maxOutputTokens: 3000, temperature: 0.4, timeoutMs: 60_000, maxRetries: 1, ...LOW_REASONING },
};

/** Neurons per million tokens [input, output], from each model's published price ($0.011 per 1,000 neurons). */
const NEURONS_PER_MILLION: Record<string, [number, number]> = {
  [LLAMA_33]: [26_668, 204_805],
  [GLM_47_FLASH]: [5_500, 36_364],
  "@cf/google/gemma-4-26b-a4b-it": [9_091, 27_273],
  [GPT_OSS_120B]: [31_818, 68_182],
  [GPT_OSS_20B]: [18_182, 27_273],
};

export function estimateNeurons(model: string, inputTokens: number, outputTokens: number): number {
  const [input, output] = NEURONS_PER_MILLION[model] ?? [0, 0];
  return (inputTokens * input + outputTokens * output) / 1e6;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface CallResult<T> {
  value: T;
  model: string;
  /** Summed over every request the call made (a repair attempt or a fallback adds one). */
  usage: Usage;
  neurons: number;
}

/** One request's usage, reported as soon as the response arrives, whether or not its output was usable. */
export interface UsageReport extends Usage {
  role: Role;
  model: string;
  neurons: number;
}

export interface ModelRequest {
  system: string;
  prompt: string;
  abortSignal?: AbortSignal;
  /** Only the fake client reads this (which speaker, which user message). */
  tag?: string;
}

export interface ModelClient {
  structured<T>(role: Role, schema: z.ZodType<T>, req: ModelRequest & { shapeHint: string }): Promise<CallResult<T>>;
  text(role: Role, req: ModelRequest): Promise<CallResult<string>>;
}

export interface ModelEnv {
  AI: Ai;
  AI_GATEWAY_ID: string;
  USE_FAKE_MODELS: string;
  /** Set only by `npm run dev:fake`, so fake speakers "think" long enough to click Interrupt. */
  FAKE_SPEAKER_DELAY_MS?: string;
}

export interface ModelClientOptions {
  sessionAffinity?: string;
  /** Replaces the role table; only the live evals pass it, to compare candidates. */
  models?: Record<Role, ModelChoice>;
  /** Called once per model request with its usage. Awaited, so the caller can enforce budgets. */
  onUsage?: (report: UsageReport) => void | Promise<void>;
}

export function createModelClient(env: ModelEnv, opts: ModelClientOptions = {}): ModelClient {
  if (String(env.USE_FAKE_MODELS) === "true") {
    const delay = Number(env.FAKE_SPEAKER_DELAY_MS);
    return createFakeModelClient({ speakerDelayMs: delay > 0 ? delay : undefined, onUsage: opts.onUsage });
  }
  return createWorkersAIClient(env, opts.models ?? MODELS, opts);
}

const toUsage = (u: { inputTokens?: number | undefined; outputTokens?: number | undefined } | undefined): Usage => ({
  inputTokens: u?.inputTokens ?? 0,
  outputTokens: u?.outputTokens ?? 0,
});

const addUsage = (a: Usage, b: Usage): Usage => ({ inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens });

const NO_USAGE: Usage = { inputTokens: 0, outputTokens: 0 };

/** The most an abandoned request could cost: about 3 characters a token, and every output token allowed. */
export const abandonedUsage = (choice: ModelChoice, system: string, prompt: string): Usage => ({
  inputTokens: Math.ceil((system.length + prompt.length) / 3),
  outputTokens: choice.maxOutputTokens,
});

/** The model answered, but not with output that passes the schema. Carries what the attempts used. */
export class ModelOutputError extends Error {
  override name = "ModelOutputError";
  constructor(
    message: string,
    readonly usage: Usage,
  ) {
    super(message);
  }
}

/** Whether a failed JSON-mode call is worth retrying as prompted JSON: only when the output was the problem. */
export function isOutputProblem(err: unknown): boolean {
  if (NoObjectGeneratedError.isInstance(err) || err instanceof ZodError || err instanceof ModelOutputError) return true;
  const message = err instanceof Error ? err.message : "";
  return /json mode|couldn.t be met|does not match (the )?schema/i.test(message);
}

function createWorkersAIClient(env: ModelEnv, models: Record<Role, ModelChoice>, opts: ModelClientOptions): ModelClient {
  // Every call goes through AI Gateway: free logs, caching and rate limits.
  const ai = createAI({ binding: env.AI, gateway: { id: env.AI_GATEWAY_ID || "default" } });

  /** What every request for a role shares: the model, its limits, its timeout joined with the caller's abort signal. */
  const settings = (choice: ModelChoice, req: ModelRequest) => ({
    model: ai.languageModel(choice.id, {
      ...choice.options,
      // Same-meeting requests go to the same replica for prompt-cache hits (Workers AI only).
      ...(opts.sessionAffinity && choice.id.startsWith("@cf/") ? { sessionAffinity: opts.sessionAffinity } : {}),
    }),
    maxOutputTokens: choice.maxOutputTokens,
    temperature: choice.temperature,
    abortSignal: req.abortSignal ? AbortSignal.any([req.abortSignal, AbortSignal.timeout(choice.timeoutMs)]) : AbortSignal.timeout(choice.timeoutMs),
    maxRetries: choice.maxRetries,
  });

  const report = async (role: Role, choice: ModelChoice, usage: Usage) =>
    opts.onUsage?.({ role, model: choice.id, ...usage, neurons: estimateNeurons(choice.id, usage.inputTokens, usage.outputTokens) });

  /**
   * Runs one request. A request the app abandons (an interrupt or its timeout) is still
   * billed in full: Workers AI finishes the generation anyway, as the AI Gateway logs
   * of a real meeting show. Its usage never arrives, so it is charged the most it could
   * cost, and the budgets stay on the safe side.
   */
  async function run<R>(role: Role, choice: ModelChoice, req: ModelRequest, system: string, prompt: string, call: (s: ReturnType<typeof settings>) => Promise<R>) {
    const s = settings(choice, req);
    try {
      return await call(s);
    } catch (err) {
      // A failing usage hook must not hide why the request failed.
      if (s.abortSignal.aborted) await report(role, choice, abandonedUsage(choice, system, prompt)).catch(() => undefined);
      throw err;
    }
  }

  const result = <T>(choice: ModelChoice, value: T, usage: Usage): CallResult<T> => ({
    value,
    model: choice.id,
    usage,
    neurons: estimateNeurons(choice.id, usage.inputTokens, usage.outputTokens),
  });

  async function plain(role: Role, choice: ModelChoice, req: ModelRequest, system: string, prompt: string) {
    const r = await run(role, choice, req, system, prompt, (s) => generateText({ ...s, system, prompt }));
    const usage = toUsage(r.totalUsage);
    await report(role, choice, usage);
    return { text: r.text, usage };
  }

  /**
   * JSON mode. Output that fails the schema resolves to what the request cost
   * (already reported), so the caller can fall back and still count it; anything else throws.
   */
  async function jsonMode<T>(role: Role, choice: ModelChoice, schema: z.ZodType<T>, req: ModelRequest): Promise<CallResult<T> | { spent: Usage }> {
    try {
      const r = await run(role, choice, req, req.system, req.prompt, (s) =>
        generateText({ ...s, system: req.system, prompt: req.prompt, output: Output.object({ schema }) }),
      );
      const usage = toUsage(r.totalUsage);
      await report(role, choice, usage);
      const parsed = schema.safeParse(r.output);
      return parsed.success ? result(choice, parsed.data, usage) : { spent: usage };
    } catch (err) {
      // Only bad output is worth a second try as prompted JSON; a failed request, a timeout
      // or an exhausted allowance would just fail again and cost more.
      if (!isOutputProblem(err)) throw err;
      const spent = NoObjectGeneratedError.isInstance(err) && err.usage ? toUsage(err.usage) : NO_USAGE;
      if (spent !== NO_USAGE) await report(role, choice, spent);
      return { spent };
    }
  }

  /** Ask for JSON in the prompt, validate it, and give the model one repair attempt that says what was wrong. */
  async function prompted<T>(role: Role, choice: ModelChoice, schema: z.ZodType<T>, req: ModelRequest & { shapeHint: string }, spent: Usage) {
    const system = `${req.system}\n\nRespond with ONE JSON object and nothing else. Shape:\n${req.shapeHint}`;
    const first = await plain(role, choice, req, system, req.prompt);
    const parsed = tryParse(schema, first.text);
    if (parsed.ok) return result(choice, parsed.value, addUsage(spent, first.usage));
    const repair = await plain(
      role,
      choice,
      req,
      system,
      `${req.prompt}\n\nYour previous reply was not valid: ${parsed.error}\nPrevious reply:\n${first.text.slice(0, 2000)}\n\nReturn the corrected JSON object only.`,
    );
    const usage = addUsage(addUsage(spent, first.usage), repair.usage);
    const second = tryParse(schema, repair.text);
    if (second.ok) return result(choice, second.value, usage);
    throw new ModelOutputError(`Model returned invalid JSON twice: ${second.error}`, usage);
  }

  return {
    async structured<T>(role: Role, schema: z.ZodType<T>, req: ModelRequest & { shapeHint: string }) {
      const choice = models[role];
      const json = choice.mode === "json" ? await jsonMode(role, choice, schema, req) : { spent: NO_USAGE };
      return "spent" in json ? prompted(role, choice, schema, req, json.spent) : json;
    },

    async text(role: Role, req: ModelRequest) {
      const choice = models[role];
      const r = await plain(role, choice, req, req.system, req.prompt);
      return result(choice, r.text, r.usage);
    },
  };
}

export function tryParse<T>(schema: z.ZodType<T>, text: string): { ok: true; value: T } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = extractJsonObject(text);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  const r = schema.safeParse(raw);
  if (r.success) return { ok: true, value: r.data };
  return {
    ok: false,
    error: r.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; "),
  };
}

const errorName = (err: unknown) => (typeof err === "object" && err !== null && "name" in err ? String(err.name) : "");

/** Cancelled on purpose (Interrupt, a new round, the meeting ending). */
export function isAbort(err: unknown): boolean {
  return errorName(err) === "AbortError";
}

/** Cancelled because the model took longer than its role's timeout. */
export function isTimeout(err: unknown): boolean {
  return errorName(err) === "TimeoutError";
}

/** Workers AI error 3036: the account's daily free allocation is used up until 00:00 UTC. */
export function isAllowanceExhausted(err: unknown): boolean {
  const text = err instanceof Error ? `${err.message} ${(err as { responseBody?: string }).responseBody ?? ""}` : String(err);
  return /3036|daily free allocation/i.test(text);
}

/** A message for the person using the app, or null when the error isn't theirs to act on. */
export function friendlyAIError(err: unknown): string | null {
  if (isAllowanceExhausted(err)) {
    return "Today's free Workers AI allowance is used up. It resets at 00:00 UTC.";
  }
  if (isTimeout(err)) {
    return "The model took too long to answer.";
  }
  if (err instanceof CloudflareAIError && err.code === "auth") {
    return "Workers AI rejected the request: sign in with `npx wrangler login` (local) or check the deployment.";
  }
  if (err instanceof CloudflareAIError && err.code === "rate-limit") {
    return "Workers AI is rate limiting requests. Wait a minute and try again.";
  }
  return null;
}
