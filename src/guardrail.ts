import type { BlindSpot, ScenarioBlueprint } from "./schemas";
import { normalize } from "./text";

/** Regenerations allowed after a speaker turn leaks; after that the moderator speaks instead. */
export const MAX_REGENERATIONS = 2;

type SpotTerms = Pick<BlindSpot, "id" | "concept" | "leakTerms">;

/** Every phrase that counts as hinting at a blind spot: its leak terms plus its short name. */
function termsFor(spot: SpotTerms): string[] {
  const terms = [...spot.leakTerms];
  if (spot.concept.split(/\s+/).length <= 4) terms.push(spot.concept);
  return terms
    .map(normalize)
    .filter((t) => t.length >= 3);
}

function variants(term: string): string[] {
  const out = [term, `${term}s`, `${term}es`];
  if (term.endsWith("y")) out.push(`${term.slice(0, -1)}ies`);
  if (term.endsWith("s")) out.push(term.slice(0, -1));
  return out;
}

/**
 * The free first pass: plain phrase matching, run before any model check.
 * Returns the ids of blind spots whose terms appear in the text.
 */
export function findLeakTerms(text: string, spots: SpotTerms[]): string[] {
  const haystack = ` ${normalize(text)} `;
  const hits: string[] = [];
  for (const spot of spots) {
    const found = termsFor(spot).some((term) =>
      variants(term).some((v) => haystack.includes(` ${v} `)),
    );
    if (found) hits.push(spot.id);
  }
  return hits;
}

/**
 * Parse the guard model's reply. It is asked to answer exactly `CLEAN` or
 * `LEAK: bs1, bs2`. Returns null when the reply can't be read, which the
 * caller treats as a leak (the check fails closed).
 */
export function parseGuardReply(
  reply: string,
  validIds: string[],
): { leak: boolean; ids: string[] } | null {
  // Whichever verdict word comes first decides; ids are read from the same line.
  const m = reply.match(/\b(LEAK|CLEAN)\b/i);
  if (!m || m.index === undefined) return null;
  if (m[1]!.toUpperCase() === "CLEAN") return { leak: false, ids: [] };
  const line = reply.slice(m.index + m[0].length).split("\n")[0] ?? "";
  const ids = validIds.filter((id) => new RegExp(`\\b${id}\\b`, "i").test(line));
  return { leak: true, ids };
}

/**
 * Check that the parts of a blueprint the browser and the speakers will see
 * don't already give a blind spot away. Returns a description of each problem.
 */
export function auditBlueprint(bp: ScenarioBlueprint): string[] {
  const problems: string[] = [];
  const spots = bp.targetBlindSpots;
  const visible: Array<[string, string]> = [
    ["title", bp.title],
    ["publicBrief", bp.publicBrief],
  ];
  for (const role of ["pragmatist", "overengineer", "sre"] as const) {
    const card = bp.personaCards[role];
    visible.push([`${role}.stance`, card.stance], [`${role}.focusAreas`, card.focusAreas.join(". ")]);
  }
  for (const [field, text] of visible) {
    for (const id of findLeakTerms(text, spots)) problems.push(`${field} hints at ${id}`);
  }
  const ids = new Set(spots.map((s) => s.id));
  if (ids.size !== spots.length) problems.push("blind spot ids are not unique");
  return problems;
}
