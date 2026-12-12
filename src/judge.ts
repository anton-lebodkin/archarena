import type { JudgeVerdict } from "./schemas";
import { normalize, quoteAppearsIn } from "./text";

export interface AcceptedVerdict {
  uncoveredIds: string[];
  decisions: Array<{ summary: string; tradeOffAcknowledged: string }>;
  /** Why parts of the verdict were thrown away, for the private log. */
  rejected: string[];
}

/**
 * The judge model proposes; code decides. A blind spot counts as uncovered
 * only if it exists, wasn't already found, and the quoted evidence is really
 * in what you wrote. Decisions need a real quote from you too.
 */
export function acceptJudgeVerdict(
  verdict: JudgeVerdict,
  ctx: { userText: string; blindSpotIds: string[]; alreadyUncovered: Iterable<string>; existingDecisions: string[] },
): AcceptedVerdict {
  const known = new Set(ctx.blindSpotIds);
  const found = new Set(ctx.alreadyUncovered);
  const existing = new Set(ctx.existingDecisions.map(normalize));
  const quoted = (quote: string) => quoteAppearsIn(quote, ctx.userText);

  // Folded in order: a second credit for the same blind spot in one verdict counts as already found.
  const spots = verdict.uncovered.reduce<{ ids: string[]; rejected: string[] }>(
    (acc, u) => {
      const id = u.blindSpotId.trim();
      const problem = !known.has(id)
        ? `unknown blind spot "${id}"`
        : found.has(id) || acc.ids.includes(id)
          ? `${id} already uncovered`
          : !quoted(u.evidenceQuote)
            ? `${id}: quote not in user text`
            : null;
      return problem ? { ...acc, rejected: [...acc.rejected, problem] } : { ...acc, ids: [...acc.ids, id] };
    },
    { ids: [], rejected: [] },
  );

  const decisions = verdict.decisions.reduce<{ kept: AcceptedVerdict["decisions"]; rejected: string[] }>(
    (acc, d) => {
      const key = normalize(d.summary);
      const problem = !quoted(d.evidenceQuote)
        ? `decision "${d.summary}": quote not in user text`
        : existing.has(key) || acc.kept.some((k) => normalize(k.summary) === key)
          ? `decision "${d.summary}": duplicate`
          : null;
      return problem
        ? { ...acc, rejected: [...acc.rejected, problem] }
        : { ...acc, kept: [...acc.kept, { summary: d.summary.trim(), tradeOffAcknowledged: d.tradeOffAcknowledged.trim() }] };
    },
    { kept: [], rejected: [] },
  );

  return { uncoveredIds: spots.ids, decisions: decisions.kept, rejected: [...spots.rejected, ...decisions.rejected] };
}

/** What a found blind spot is worth after 0, 1 or 2 hints, as a share of its full points. */
export const HINT_FACTORS = [1, 0.6, 0.4] as const;

/**
 * 75 points for blind spots, shared equally and reduced by the hints you used
 * on each, plus up to 25 for decisions with a stated trade-off.
 */
export function progressScore(found: Array<{ hints?: number }>, total: number, decisions: number): number {
  const each = total > 0 ? 75 / total : 0;
  const spots = found.reduce((sum, f) => sum + each * (HINT_FACTORS[Math.min(f.hints ?? 0, 2)] ?? 0.4), 0);
  return Math.min(100, Math.round(spots) + Math.min(decisions, 5) * 5);
}
