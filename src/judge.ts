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

/** 75 points for blind spots, up to 25 for decisions with a stated trade-off. */
export function progressScore(uncovered: number, total: number, decisions: number): number {
  const spots = total > 0 ? Math.round((uncovered / total) * 75) : 0;
  return Math.min(100, spots + Math.min(decisions, 5) * 5);
}
