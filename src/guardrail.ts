import { retryUntil } from "./async";
import type { ModelClient } from "./models";
import { guardPrompt } from "./prompts";
import { SPEAKER_ROLES, type BlindSpot, type PersonaCard, type ScenarioBlueprint } from "./schemas";
import { normalize } from "./text";

/** Regenerations allowed after a speaker turn leaks; after that the moderator speaks instead. */
export const MAX_REGENERATIONS = 2;

type SpotTerms = Pick<BlindSpot, "id" | "concept" | "leakTerms">;

/** Every phrase that counts as hinting at a blind spot: its leak terms plus its short name. */
const termsFor = (spot: SpotTerms): string[] =>
  [...spot.leakTerms, ...(spot.concept.split(/\s+/).length <= 4 ? [spot.concept] : [])]
    .map(normalize)
    .filter((t) => t.length >= 3);

/** Plural and singular spellings of a term. */
const variants = (term: string): string[] => [
  term,
  `${term}s`,
  `${term}es`,
  ...(term.endsWith("y") ? [`${term.slice(0, -1)}ies`] : []),
  ...(term.endsWith("s") ? [term.slice(0, -1)] : []),
];

/**
 * The free first pass: plain phrase matching, run before any model check.
 * Returns the ids of blind spots whose terms appear in the text. A term that
 * also appears in `alreadySaid` (what the trainee just said) doesn't count:
 * repeating someone's own words back to them gives nothing away.
 */
export function findLeakTerms(text: string, spots: SpotTerms[], alreadySaid = ""): string[] {
  const contains = (haystack: string) => (term: string) => variants(term).some((v) => haystack.includes(` ${v} `));
  const inText = contains(` ${normalize(text)} `);
  const inSaid = contains(` ${normalize(alreadySaid)} `);
  return spots.filter((spot) => termsFor(spot).some((term) => inText(term) && !inSaid(term))).map((spot) => spot.id);
}

/**
 * Parse the guard model's reply. It is asked to answer exactly `CLEAN` or
 * `LEAK: bs1, bs2`. Returns null when the reply can't be read, which the
 * caller treats as a leak (the check fails closed).
 */
export function parseGuardReply(reply: string, validIds: string[]): { leak: boolean; ids: string[] } | null {
  // Whichever verdict word comes first decides; ids are read from the same line.
  const m = reply.match(/\b(LEAK|CLEAN)\b/i);
  if (!m || m.index === undefined) return null;
  if (m[1]!.toUpperCase() === "CLEAN") return { leak: false, ids: [] };
  const line = reply.slice(m.index + m[0].length).split("\n")[0] ?? "";
  return { leak: true, ids: validIds.filter((id) => new RegExp(`\\b${id}\\b`, "i").test(line)) };
}

export type GuardVerdict = { leak: boolean; ids: string[]; source: "terms" | "model" | "model_unreadable" };

/**
 * Free phrase match first; the guard model only runs when that finds nothing. Fails closed.
 * `alreadySaid` is the trainee's message the text answers: only what the text adds to it can leak.
 */
export async function guard(models: ModelClient, text: string, spots: BlindSpot[], signal: AbortSignal, alreadySaid = ""): Promise<GuardVerdict> {
  if (spots.length === 0) return { leak: false, ids: [], source: "terms" };
  const termHits = findLeakTerms(text, spots, alreadySaid);
  if (termHits.length > 0) return { leak: true, ids: termHits, source: "terms" };

  const ids = spots.map((s) => s.id);
  const ask = async () => parseGuardReply((await models.text("guard", { ...guardPrompt(spots, text, alreadySaid), abortSignal: signal })).value, ids);
  const reply = await retryUntil(2, ask, (parsed) => (parsed ? null : "unreadable"));
  return reply ? { ...reply, source: "model" } : { leak: true, ids: [], source: "model_unreadable" };
}

/**
 * Drops the persona focus areas that use a blind spot's terms, so one leaky
 * phrase doesn't cost a whole new blueprint. A persona left with none keeps
 * them all, and the audit sends the blueprint back.
 */
export function dropLeakyFocusAreas(bp: ScenarioBlueprint): ScenarioBlueprint {
  const clean = (card: PersonaCard): PersonaCard => {
    const kept = card.focusAreas.filter((area) => findLeakTerms(area, bp.targetBlindSpots).length === 0);
    return kept.length > 0 ? { ...card, focusAreas: kept } : card;
  };
  const personaCards = Object.fromEntries(SPEAKER_ROLES.map((role) => [role, clean(bp.personaCards[role])]));
  return { ...bp, personaCards: personaCards as ScenarioBlueprint["personaCards"] };
}

/**
 * Check that the parts of a blueprint the browser and the speakers will see
 * don't already give a blind spot away. Returns a description of each problem.
 */
export function auditBlueprint(bp: ScenarioBlueprint): string[] {
  const spots = bp.targetBlindSpots;
  const visible: Array<[string, string]> = [
    ["title", bp.title],
    ["publicBrief", bp.publicBrief],
    ...SPEAKER_ROLES.flatMap((role): Array<[string, string]> => [
      [`${role}.stance`, bp.personaCards[role].stance],
      [`${role}.focusAreas`, bp.personaCards[role].focusAreas.join(". ")],
    ]),
  ];
  const leaks = visible.flatMap(([field, text]) => findLeakTerms(text, spots).map((id) => `${field} hints at ${id}`));
  const unique = new Set(spots.map((s) => s.id)).size === spots.length;
  return unique ? leaks : [...leaks, "blind spot ids are not unique"];
}
