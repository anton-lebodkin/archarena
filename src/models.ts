import { CloudflareAIError, createAI, type ModelOptions } from "agents/models/ai-sdk";
import { generateText, Output } from "ai";
import type { z } from "zod";
import { createFakeModelClient, FAKE_CONFIG } from "./fakes";
import { extractJsonObject } from "./text";

export type Role = "scenario" | "speaker" | "guard" | "judge" | "debrief";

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
  options?: ModelOptions;
}

const LLAMA_33 = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const GLM_47_FLASH = "@cf/zai-org/glm-4.7-flash";
const GPT_OSS_120B = "@cf/openai/gpt-oss-120b";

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
  scenario: { id: LLAMA_33, mode: "json", maxOutputTokens: 2000, temperature: 0.8 },
  speaker: { id: LLAMA_33, mode: "json", maxOutputTokens: 400, temperature: 0.9 },
  guard: { id: GLM_47_FLASH, mode: "text", maxOutputTokens: 24, temperature: 0, options: { reasoningEffort: null } },
  // The judge and debrief return lists, which JSON mode leaves empty (see CallMode).
  // gpt-oss-120b judges: on eval/judge.eval.ts it made 1 false credit on 10
  // near-miss messages where Llama 3.3 made 3-4, at the same cost per call.
  // maxOutputTokens covers its reasoning as well as the JSON.
  judge: { id: GPT_OSS_120B, mode: "prompted", maxOutputTokens: 3000, temperature: 0, options: { reasoningEffort: "low" } },
  debrief: { id: LLAMA_33, mode: "prompted", maxOutputTokens: 1600, temperature: 0.3 },
};

/** Neurons per million tokens [input, output], from each model's published price ($0.011 per 1,000 neurons). */
const NEURONS_PER_MILLION: Record<string, [number, number]> = {
  [LLAMA_33]: [26_668, 204_805],
  [GLM_47_FLASH]: [5_500, 36_364],
  "@cf/google/gemma-4-26b-a4b-it": [9_091, 27_273],
  [GPT_OSS_120B]: [31_818, 68_182],
};

export function estimateNeurons(model: string, inputTokens: number, outputTokens: number): number {
  const rate = NEURONS_PER_MILLION[model];
  if (!rate) return 0;
  return (inputTokens / 1e6) * rate[0] + (outputTokens / 1e6) * rate[1];
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface CallResult<T> {
  value: T;
  model: string;
  usage: Usage;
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
}

/** `models` replaces the role table; only the live eval passes it, to compare candidates. */
export function createModelClient(env: ModelEnv, sessionAffinity?: string, models: Record<Role, ModelChoice> = MODELS): ModelClient {
  if (String(env.USE_FAKE_MODELS) === "true") {
    // Set only by `npm run dev:fake`, so speakers "think" long enough to click Interrupt.
    const delay = Number((env as { FAKE_SPEAKER_DELAY_MS?: string }).FAKE_SPEAKER_DELAY_MS);
    if (delay > 0) FAKE_CONFIG.speakerDelayMs = delay;
    return createFakeModelClient();
  }
  return createWorkersAIClient(env, models, sessionAffinity);
}

function toUsage(u: { inputTokens: number | undefined; outputTokens: number | undefined } | undefined): Usage {
  return { inputTokens: u?.inputTokens ?? 0, outputTokens: u?.outputTokens ?? 0 };
}

function addUsage(a: Usage, b: Usage): Usage {
  return { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens };
}

function createWorkersAIClient(env: ModelEnv, models: Record<Role, ModelChoice>, sessionAffinity?: string): ModelClient {
  // Every call goes through AI Gateway: free logs, caching and rate limits.
  const ai = createAI({ binding: env.AI, gateway: { id: env.AI_GATEWAY_ID || "default" } });
  const modelFor = (choice: ModelChoice) =>
    ai.languageModel(choice.id, {
      ...choice.options,
      // Same-meeting requests go to the same replica for prompt-cache hits (Workers AI only).
      ...(sessionAffinity && choice.id.startsWith("@cf/") ? { sessionAffinity } : {}),
    });

  async function plain(choice: ModelChoice, req: ModelRequest, system: string, prompt: string) {
    const r = await generateText({
      model: modelFor(choice),
      system,
      prompt,
      maxOutputTokens: choice.maxOutputTokens,
      temperature: choice.temperature,
      abortSignal: req.abortSignal,
      maxRetries: 1,
    });
    return { text: r.text, usage: toUsage(r.totalUsage) };
  }

  async function prompted<T>(choice: ModelChoice, schema: z.ZodType<T>, req: ModelRequest & { shapeHint: string }) {
    const system = `${req.system}\n\nRespond with ONE JSON object and nothing else. Shape:\n${req.shapeHint}`;
    let usage: Usage = { inputTokens: 0, outputTokens: 0 };
    const first = await plain(choice, req, system, req.prompt);
    usage = addUsage(usage, first.usage);
    const parsed = tryParse(schema, first.text);
    if (parsed.ok) return { value: parsed.value, usage };
    // One repair attempt, telling the model exactly what was wrong.
    const repair = await plain(
      choice,
      req,
      system,
      `${req.prompt}\n\nYour previous reply was not valid: ${parsed.error}\nPrevious reply:\n${first.text.slice(0, 2000)}\n\nReturn the corrected JSON object only.`,
    );
    usage = addUsage(usage, repair.usage);
    const second = tryParse(schema, repair.text);
    if (second.ok) return { value: second.value, usage };
    throw new Error(`Model returned invalid JSON twice: ${second.error}`);
  }

  return {
    async structured<T>(role: Role, schema: z.ZodType<T>, req: ModelRequest & { shapeHint: string }) {
      const choice = models[role];
      if (choice.mode === "json") {
        try {
          const r = await generateText({
            model: modelFor(choice),
            system: req.system,
            prompt: req.prompt,
            output: Output.object({ schema }),
            maxOutputTokens: choice.maxOutputTokens,
            temperature: choice.temperature,
            abortSignal: req.abortSignal,
            maxRetries: 1,
          });
          return { value: schema.parse(r.output), model: choice.id, usage: toUsage(r.totalUsage) };
        } catch (err) {
          if (isAbort(err) || friendlyAIError(err)) throw err;
          // JSON mode can fail ("couldn't be met"); fall back to prompting for JSON once.
        }
      }
      const r = await prompted(choice, schema, req);
      return { ...r, model: choice.id };
    },

    async text(role: Role, req: ModelRequest) {
      const choice = models[role];
      const r = await plain(choice, req, req.system, req.prompt);
      return { value: r.text, model: choice.id, usage: r.usage };
    },
  };
}

function tryParse<T>(schema: z.ZodType<T>, text: string): { ok: true; value: T } | { ok: false; error: string } {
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

export function isAbort(err: unknown): boolean {
  return (
    (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) ||
    (typeof DOMException !== "undefined" && err instanceof DOMException && err.name === "AbortError")
  );
}

/** A message for the person using the app, or null when the error isn't theirs to act on. */
export function friendlyAIError(err: unknown): string | null {
  const text = err instanceof Error ? `${err.message} ${(err as { responseBody?: string }).responseBody ?? ""}` : String(err);
  if (/3036|daily free allocation/i.test(text)) {
    return "Today's free Workers AI allowance (10,000 neurons) is used up. It resets at 00:00 UTC.";
  }
  if (err instanceof CloudflareAIError && err.code === "auth") {
    return "Workers AI rejected the request: sign in with `npx wrangler login` (local) or check the deployment.";
  }
  if (err instanceof CloudflareAIError && err.code === "rate-limit") {
    return "Workers AI is rate limiting requests. Wait a minute and try again.";
  }
  return null;
}
