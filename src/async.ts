/** Small async combinators shared by the agent, the guardrail and the fakes. */

export type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Runs `run` and returns its outcome as a value, so a failure can be handled
 * without try/catch. It takes a function, not a promise, so a throw while the
 * call is being set up is caught too.
 */
export async function settle<T>(run: () => PromiseLike<T> | T): Promise<Settled<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error };
  }
}

const abortReason = (signal: AbortSignal): unknown => signal.reason ?? new DOMException("Aborted", "AbortError");

/** Resolves after `ms`; rejects as soon as `signal` aborts. Leaves no listener behind either way. */
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortReason(signal));
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** Polls until `done()` holds or `timeoutMs` passes. Giving up is not an error; an abort is. */
export async function waitFor(
  done: () => boolean,
  { timeoutMs, signal, everyMs = 200 }: { timeoutMs: number; signal?: AbortSignal; everyMs?: number },
): Promise<void> {
  const until = Date.now() + timeoutMs;
  const poll = async (): Promise<void> => {
    signal?.throwIfAborted();
    if (done() || Date.now() >= until) return;
    await sleep(everyMs, signal);
    return poll();
  };
  return poll();
}

/**
 * Drafts up to `times` candidates until one has no problem. Each new draft is
 * told what was wrong with the last. Resolves null when every draft failed.
 */
export async function retryUntil<T, P>(
  times: number,
  draft: (problem?: P) => Promise<T>,
  problemWith: (candidate: T) => P | null,
  problem?: P,
): Promise<T | null> {
  if (times <= 0) return null;
  const candidate = await draft(problem);
  const next = problemWith(candidate);
  return next === null ? candidate : retryUntil(times - 1, draft, problemWith, next);
}
