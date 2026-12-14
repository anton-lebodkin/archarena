import type { Reservation } from "./budget";
import { findLeakTerms } from "./guardrail";
import { progressScore, type AcceptedVerdict } from "./judge";
import { formatWait } from "./limits";
import type { UsageReport } from "./models";
import type { EndReason } from "./moderator";
import {
  SPEAKER_ROLES,
  type BlindSpot,
  type BlindSpotNote,
  type Debrief,
  type PublicDebrief,
  type PublicMeetingState,
  type PublicNote,
  type ScenarioBlueprint,
  type Speaker,
  type SpeakerTurn,
  type UsageTotals,
} from "./schemas";
import { cleanLead, dropSentences, limitSentences, limitWords, normalize } from "./text";

/**
 * The rules of a meeting as pure functions: no storage, no models, no clock,
 * no randomness (ids are passed in). The agent reads its tables, calls these,
 * and writes back what they return.
 */

/** Hints per blind spot: a gentle nudge, then a pointed question. */
export const HINTS_PER_SPOT = 2;

/** One speaker turn as it is shown and stored: the reaction, then the proposal. */
export const spokenText = (turn: SpeakerTurn): string => [turn.reaction, turn.proposal].filter(Boolean).join(" ");

/** Words allowed in each part of a turn: about what two plain sentences take. */
export const TURN_WORDS = { reaction: 55, proposal: 45 } as const;

/** Models ignore length rules often enough that code enforces them. The opener has nothing to react to. */
export const tidyTurn = (turn: SpeakerTurn, answering: boolean): SpeakerTurn => ({
  reaction: answering ? limitWords(limitSentences(cleanLead(turn.reaction), 2), TURN_WORDS.reaction) : "",
  proposal: limitWords(limitSentences(cleanLead(turn.proposal), 2), TURN_WORDS.proposal),
  intentionalFlaw: turn.intentionalFlaw.trim(),
});

export type Line = { speaker: Speaker; text: string };

/**
 * The point the next speaker answers, from the debate's lines newest first.
 * In a round you started (by writing), every speaker answers you. Otherwise
 * it's the latest line in this round; in a round with nothing said yet, the
 * last line before the moderator spoke. Null when the meeting is just opening.
 */
export function pointToAnswer(newestFirst: Line[]): Line | null {
  const cut = newestFirst.findIndex((l) => l.speaker === "moderator");
  const round = cut === -1 ? newestFirst : newestFirst.slice(0, cut);
  const before = cut === -1 ? [] : newestFirst.slice(cut);
  return round.find((l) => l.speaker === "user") ?? round[0] ?? before.find((l) => l.speaker !== "moderator") ?? null;
}

/** The blind spots you haven't found yet: the only ones that still need guarding. */
export const hiddenSpots = (bp: ScenarioBlueprint, uncovered: ReadonlyArray<{ id: string }>): BlindSpot[] =>
  bp.targetBlindSpots.filter((s) => !uncovered.some((u) => u.id === s.id));

/** Keep going on the blind spot you already had a hint for; otherwise start on the next hidden one. */
export function pickHintTarget(hidden: BlindSpot[], used: Record<string, number>): { spot: BlindSpot; level: 1 | 2 } | null {
  const count = (s: BlindSpot) => used[s.id] ?? 0;
  const open = hidden.filter((s) => count(s) < HINTS_PER_SPOT);
  const spot = open.find((s) => count(s) > 0) ?? open[0];
  return spot ? { spot, level: count(spot) === 0 ? 1 : 2 } : null;
}

/** Why a drafted hint can't be shown, or null if it's fine. */
export function hintProblem(text: string, spot: BlindSpot, otherHidden: BlindSpot[]): string | null {
  if (normalize(text).includes(normalize(spot.concept)) || findLeakTerms(text, [spot]).length > 0) {
    return "it used one of the banned words";
  }
  return findLeakTerms(text, otherHidden).length > 0 ? "it pointed at a different weakness" : null;
}

/** Cut every sentence of a write-up that touches a blind spot that's still hidden. */
export function scrubNote(note: BlindSpotNote, hidden: BlindSpot[]): Omit<PublicNote, "spotId" | "concept"> {
  const touches = (text: string) => findLeakTerms(text, hidden).length > 0;
  const scrub = (text: string) => dropSentences(text, touches);
  return {
    whatYouSpotted: scrub(note.whatYouSpotted),
    theProblem: scrub(note.theProblem),
    example: scrub(note.example),
    approaches: note.approaches
      .filter((a) => !touches(`${a.name}. ${a.howItWorks} ${a.tradeOff}`))
      .map((a) => ({ name: a.name.trim(), howItWorks: a.howItWorks.trim(), tradeOff: a.tradeOff.trim() })),
    inThisSystem: scrub(note.inThisSystem),
  };
}

/** What the board shows after the judge's verdict is accepted. Only the found blind spots' names become public. */
export function credit(
  state: Pick<PublicMeetingState, "uncovered" | "decisions">,
  accepted: AcceptedVerdict,
  bp: ScenarioBlueprint,
  hints: Record<string, number>,
  newId: () => string,
): Pick<PublicMeetingState, "uncovered" | "decisions" | "progressScore"> {
  const concept = (id: string) => bp.targetBlindSpots.find((s) => s.id === id)?.concept ?? id;
  const uncovered = [...state.uncovered, ...accepted.uncoveredIds.map((id) => ({ id, concept: concept(id), hints: hints[id] ?? 0 }))];
  const decisions = [...state.decisions, ...accepted.decisions.map((d) => ({ id: newId(), ...d }))];
  return { uncovered, decisions, progressScore: progressScore(uncovered, bp.targetBlindSpots.length, decisions.length) };
}

/**
 * The debrief the browser gets. The reveal (blind spots and each persona's
 * hidden flaws) comes from the private tables, so it doesn't depend on the
 * model: `written` is null when the written feedback failed.
 */
export function publicDebrief(
  bp: ScenarioBlueprint,
  written: Debrief | null,
  found: ReadonlySet<string>,
  hints: Record<string, number>,
  flaws: ReadonlyArray<{ speaker: string; flaw: string | null }>,
): PublicDebrief {
  const missed = (id: string) => written?.missedExplanations.find((m) => m.blindSpotId === id)?.whyItMatters ?? null;
  return {
    scores: written && {
      criticalThinking: written.criticalThinking,
      tradeOffReasoning: written.tradeOffReasoning,
      communicationClarity: written.communicationClarity,
    },
    strongestMoment: written?.strongestMoment ?? "",
    nextTimeTry: written?.nextTimeTry ?? [],
    blindSpots: bp.targetBlindSpots.map(({ id, concept, description }) => ({
      id,
      concept,
      description,
      uncoveredByUser: found.has(id),
      hints: hints[id] ?? 0,
      whyItMatters: found.has(id) ? null : missed(id),
    })),
    personaFlaws: SPEAKER_ROLES.map((speaker) => ({
      speaker,
      flaws: [...new Set(flaws.flatMap((f) => (f.speaker === speaker && f.flaw ? [f.flaw.trim()] : [])))],
    })),
  };
}

export const addUsage = (total: UsageTotals, u: UsageReport): UsageTotals => ({
  calls: total.calls + 1,
  inputTokens: total.inputTokens + u.inputTokens,
  outputTokens: total.outputTokens + u.outputTokens,
  estimatedNeurons: Math.round(total.estimatedNeurons + u.neurons),
});

/** Why the meeting has to wrap up before the next model call, if it does. */
export const budgetReason = (dailyBudgetSpent: boolean, used: number, cap: number): EndReason | null =>
  dailyBudgetSpent ? "daily_budget" : used >= cap ? "meeting_budget" : null;

export function quotaMessage(r: Extract<Reservation, { ok: false }>, now: number): string {
  const wait = formatWait(r.quota.resetsAt - now);
  return r.reason === "exhausted"
    ? `Today's free model time is used up. It resets at 00:00 UTC, in ${wait}.`
    : `All ${r.quota.meetingsPerDay} of today's free meetings have been used. New ones open at 00:00 UTC, in ${wait}.`;
}
