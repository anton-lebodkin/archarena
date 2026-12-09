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
  const seen = new Set(ctx.alreadyUncovered);
  const rejected: string[] = [];
  const uncoveredIds: string[] = [];

  for (const u of verdict.uncovered) {
    const id = u.blindSpotId.trim();
    if (!known.has(id)) rejected.push(`unknown blind spot "${id}"`);
    else if (seen.has(id)) rejected.push(`${id} already uncovered`);
    else if (!quoteAppearsIn(u.evidenceQuote, ctx.userText)) rejected.push(`${id}: quote not in user text`);
    else {
      seen.add(id);
      uncoveredIds.push(id);
    }
  }

  const summaries = new Set(ctx.existingDecisions.map(normalize));
  const decisions: AcceptedVerdict["decisions"] = [];
  for (const d of verdict.decisions) {
    const key = normalize(d.summary);
    if (!quoteAppearsIn(d.evidenceQuote, ctx.userText)) rejected.push(`decision "${d.summary}": quote not in user text`);
    else if (summaries.has(key)) rejected.push(`decision "${d.summary}": duplicate`);
    else {
      summaries.add(key);
      decisions.push({ summary: d.summary.trim(), tradeOffAcknowledged: d.tradeOffAcknowledged.trim() });
    }
  }
  return { uncoveredIds, decisions, rejected };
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
