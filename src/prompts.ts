import {
  SPEAKER_LABELS,
  type BlindSpot,
  type Decision,
  type PersonaCard,
  type ScenarioBlueprint,
  type Speaker,
  type SpeakerRole,
} from "./schemas";
import { plural } from "./text";

/**
 * Prompts for every model role. Speakers only ever receive the public brief
 * and their own persona card: the blind spots are never in a speaker prompt,
 * because naming a topic to avoid makes a model more likely to mention it.
 */

export interface TranscriptLine {
  speaker: Speaker;
  content: string;
  attack: string | null;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Names used inside prompts. Your lines are "Trainee", not "You": every speaker
 * prompt starts "You are The Pragmatist", so a transcript line labelled "You"
 * reads to the model as its own.
 */
export const PROMPT_LABELS: Record<Speaker, string> = { ...SPEAKER_LABELS, user: "Trainee" };

/** A bulleted list, or `empty` when there's nothing to list. */
const listOr = <T>(items: T[], line: (item: T) => string, empty: string): string =>
  items.length === 0 ? empty : items.map(line).join("\n");

export const formatTranscript = (lines: TranscriptLine[], maxChars = 400): string =>
  listOr(lines, (l) => `${PROMPT_LABELS[l.speaker]}: ${clip(l.attack ? `${l.content} ${l.attack}` : l.content, maxChars)}`, "(nothing said yet)");

const formatDecisions = (decisions: Decision[]): string =>
  listOr(decisions, (d) => `- ${d.summary} (trade-off: ${d.tradeOffAcknowledged})`, "(none yet)");

const formatBlindSpots = (spots: BlindSpot[]): string => listOr(spots, (s) => `- ${s.id}: ${s.concept}. ${s.description}`, "");

// ---------------------------------------------------------------------------
// Scenario generator
// ---------------------------------------------------------------------------

const BLUEPRINT_SHAPE = `{
  "title": "string",
  "publicBrief": "string",
  "targetBlindSpots": [
    { "id": "string", "concept": "string", "description": "string", "leakTerms": ["string", "..."] }
  ],
  "personaCards": {
    "pragmatist": { "stance": "string", "focusAreas": ["string", "..."] },
    "overengineer": { "stance": "string", "focusAreas": ["string", "..."] },
    "sre": { "stance": "string", "focusAreas": ["string", "..."] }
  }
}`;

export function scenarioPrompt(topic: string, previousProblems: string[] = []) {
  const system = `You design training scenarios for architecture review meetings. A trainee sits in a meeting with three biased AI engineers and must discover three blind spots that the engineers never mention.

Produce a scenario blueprint:
- title: a short plain-text name for the system.
- publicBrief: 3 to 5 sentences of plain statements about the system: what to build, concrete scale numbers (users, requests per second, data volume), a latency or freshness target, team size and a monthly budget, and the facts about its clients, traffic and infrastructure that a strong engineer would need to spot each blind spot: how often clients send and whether they resend, how many nodes or regions hold state, which keys get the most traffic. Write them as facts about this system, never as advice or things to consider, and never name the failures or use their leakTerms.
- targetBlindSpots: exactly 3 failures that a strong engineer would raise about THIS system. Draw them from failures that bite real systems of this kind: duplicate processing on retries, lost updates from concurrent writes, hot keys or partitions, cache stampedes, retry storms, clock skew, split brain, data lost from memory on a crash, unbounded queues, events arriving out of order. Each is told as a concrete failure story in this system, not as a textbook category:
  - id: any short id.
  - concept: 2 to 5 words that name the failure itself: "Duplicate ledger entry on retry", not "Idempotency".
  - description: 2 sentences. First the trigger: which component, key, client or event in this system, in what situation, using the brief's numbers. Then what goes wrong and who notices: money, lost data, an outage or a security hole. Never write "may not handle" or "issues arise"; say what happens.
  - It must be able to happen at the brief's scale (no 64-bit counter overflowing) and be an engineering failure, not a product question such as what counts as a view.
  - The three must be different failures in different parts of the system, for example one about retries, duplicates or concurrent writes, one about load or skew, and one about partial failure or recovery. Never the same failure in other words.
  - leakTerms: 4 to 8 specific words or short phrases someone would use when hinting at it. Avoid generic words such as "cache", "database", "scale" or "latency" that any discussion of the brief would use.

A weak blind spot, never write one like it: "Partition skew: data may be unevenly distributed, causing hot partitions." A strong one, for a ride-hailing dispatcher: "Double-booked driver: two dispatch workers can read the same idle driver within the same 50 ms and both assign them a ride. One rider waits for a car that never comes."
- personaCards for pragmatist, overengineer and sre: a one-sentence biased stance and 3 to 4 concrete focusAreas they will argue about. Focus areas must steer each persona AWAY from the blind spots and must never name or hint at them.

Persona biases:
- pragmatist: simple and fast to ship (monolith, basic SQL, synchronous REST). Blind to scale bottlenecks and race conditions.
- overengineer: distributed complexity immediately (Kafka, microservices, multi-region caching). Blind to operational overhead, cost and consistency edge cases.
- sre: failure modes, security and outages; blocks progress without offering compromises. Its focus areas must still avoid the three blind spots.`;

  const fix =
    previousProblems.length > 0
      ? `\n\nYour previous blueprint gave the blind spots away in these places: ${previousProblems.join("; ")}. Rewrite those fields so they don't.`
      : "";
  return { system, prompt: `Topic: ${topic}${fix}`, shapeHint: BLUEPRINT_SHAPE };
}

// ---------------------------------------------------------------------------
// Speakers
// ---------------------------------------------------------------------------

const PERSONAS: Record<SpeakerRole, string> = {
  pragmatist:
    "You are The Pragmatist, a product-minded engineer. You push for the simplest thing that ships this sprint: a monolith, basic SQL, synchronous REST. You distrust anything that adds moving parts, but you accept one when someone shows you the numbers.",
  overengineer:
    "You are The Over-Engineer. You push for distributed systems from day one: Kafka, microservices, multi-region caching. You think the others are building something that will fall over at 10x scale, though you scale an idea back when someone shows it costs more than it saves.",
  sre:
    "You are The Paranoid SRE. You care about outages, security and abuse, and you are quick to block a proposal until it is observable and protected. You sign off once someone says how it fails and how the team would notice.",
};

const SPEAKER_SHAPE = `{ "reaction": "string", "proposal": "string", "intentionalFlaw": "string" }`;

/** Why a speaker's draft was sent back. */
export type SpeakerRetry = null | { kind: "leak" } | { kind: "repeat"; earlier: string };

/** What the speaker is told about its rejected draft. */
const retryNote = (retry: NonNullable<SpeakerRetry>): string =>
  retry.kind === "leak"
    ? "Your previous draft went into a topic that is off-limits in this exercise. Answer the same point from a different angle."
    : `Your previous draft repeated what you already said ("${clip(retry.earlier, 200)}"). Say something new: concede, refine your idea, or answer with a different argument.`;

export function speakerPrompt(args: {
  role: SpeakerRole;
  title: string;
  publicBrief: string;
  card: PersonaCard;
  transcript: TranscriptLine[];
  decisions: Decision[];
  /** The point this speaker has to answer: your message in a round you started, else the previous speaker's line. */
  pointToAnswer: { speaker: Speaker; text: string } | null;
  /** This speaker's own earlier lines, so it moves on instead of repeating them. */
  ownEarlier: string[];
  /** Blind spots you've already found: no longer secret, so the team can discuss them. */
  acceptedConcerns: string[];
  retry: SpeakerRetry;
}) {
  const { role, title, publicBrief, card } = args;
  const system = `${PERSONAS[role]}

You are in an architecture review meeting about: ${title}.
Brief: ${publicBrief}
Your stance: ${card.stance}
Your usual concerns: ${card.focusAreas.join("; ")}.

This is a live conversation, not a speech. Your turn has three parts:
- reaction: 1 or 2 sentences that answer the point you are given. Show you heard it: restate its specific claim in your own words, then agree, concede part of it, or push back with a concrete reason (a number from the brief, a cost, an effort estimate, or a failure you expect). Speak to the trainee as "you". Leave it empty only when you are opening the meeting.
- proposal: 1 sentence on what you now want the team to do next. It must move the discussion forward: adapt your earlier idea to what was just said, answer an open question, or put a new trade-off on the table. Never restate something you already proposed.
- intentionalFlaw: privately, one edge case you are choosing to ignore right now. Never mention it in reaction or proposal.

Stay in character: your bias shapes what you notice and what you would trade away. When the trainee makes a good point, say so and adjust; good engineers change their minds for a reason. Plain sentences only: no markdown, lists, greetings or speaker names.`;

  const point = args.pointToAnswer
    ? `The point you must answer, from ${PROMPT_LABELS[args.pointToAnswer.speaker]}:\n"""${clip(args.pointToAnswer.text, 900)}"""`
    : "You are opening the meeting: leave reaction empty and make your first proposal.";
  const earlier = listOr(args.ownEarlier, (l) => `- ${clip(l, 300)}`, "(you haven't spoken yet)");
  const retry = args.retry ? `\n\n${retryNote(args.retry)}` : "";

  const prompt = `Meeting so far:
${formatTranscript(args.transcript)}

Decisions agreed so far:
${formatDecisions(args.decisions)}

Concerns the trainee raised that the team accepts as real: ${args.acceptedConcerns.length > 0 ? args.acceptedConcerns.join("; ") : "none yet"}

Your earlier lines in this meeting (don't repeat them):
${earlier}

${point}

It's your turn, ${SPEAKER_LABELS[role]}.${retry}`;
  return { system, prompt, shapeHint: SPEAKER_SHAPE };
}

// ---------------------------------------------------------------------------
// Hints
// ---------------------------------------------------------------------------

const HINT_SHAPE = `{ "hint": "string" }`;

export function hintPrompt(args: {
  title: string;
  publicBrief: string;
  target: BlindSpot;
  level: 1 | 2;
  earlierHints: string[];
  transcript: TranscriptLine[];
  retryBecause?: string;
}) {
  const banned = [args.target.concept, ...args.target.leakTerms].map((t) => `"${t}"`).join(", ");
  const system = `You moderate an architecture review training session and act like a good interviewer. The trainee is looking for a hidden weakness in the design. Give them ONE hint that moves them toward it without giving it away.

Level 1, a gentle nudge: point at the part of the system and the situation to think about (a kind of event, load pattern or timing), as a question. Don't say what goes wrong.
Level 2, a pointed question: walk through a concrete situation in this system, step by step, and ask what happens at the end. Still don't name the problem.

Rules:
- Never use any of these words or phrases: ${banned}.
- Build on what the trainee has already said when you can ("You mentioned ...").
- Don't repeat an earlier hint; go one step further than it.
- 1 or 2 sentences, plain words, speaking to the trainee as "you".`;
  const prompt = `System under review: ${args.title}
Brief: ${args.publicBrief}

The hidden weakness (secret, never name it): ${args.target.concept}. ${args.target.description}

Hint level: ${args.level}
Earlier hints for it: ${args.earlierHints.length > 0 ? args.earlierHints.map((h) => `"${h}"`).join(" ") : "none"}

Recent meeting:
${formatTranscript(args.transcript, 300)}${args.retryBecause ? `\n\nYour previous hint was rejected: ${args.retryBecause}. Write a different one.` : ""}`;
  return { system, prompt, shapeHint: HINT_SHAPE };
}

/** Used when the hint model fails or keeps giving the answer away. They fit any system. */
export const FALLBACK_HINTS: Record<1 | 2, string> = {
  1: "Pick the busiest path in this design and ask what happens at its worst moment: a burst of traffic, a slow or failed component, or two requests arriving at once.",
  2: "Walk one request through the design end to end and stop at every step: what if this step runs twice, runs late, or never finishes?",
};

// ---------------------------------------------------------------------------
// Blind spot write-up
// ---------------------------------------------------------------------------

const NOTE_SHAPE = `{
  "whatYouSpotted": "string",
  "theProblem": "string",
  "example": "string",
  "approaches": [{ "name": "string", "howItWorks": "string", "tradeOff": "string" }],
  "inThisSystem": "string"
}`;

export function notePrompt(args: {
  title: string;
  publicBrief: string;
  spot: BlindSpot;
  /** What you wrote when the judge credited it. */
  traineeWords: string;
  /** Blind spots still hidden: the write-up must not wander into them. */
  stillHidden: BlindSpot[];
}) {
  const avoid =
    args.stillHidden.length > 0
      ? `\nStay on this one problem. Don't discuss these other topics; the trainee hasn't found them yet: ${args.stillHidden.map((s) => s.concept).join("; ")}.`
      : "";
  const system = `You write the sidebar a good systems book prints when the reader meets an important idea, in the spirit of "Designing Data-Intensive Applications": calm, precise and plain, building from first principles. Define every technical term the first time you use it. Prefer one concrete example to abstractions. No hype, no filler, no markdown.

A trainee in an architecture review has just spotted a real weakness in a design. Write it up:
- whatYouSpotted: 1 or 2 sentences that connect the trainee's own words to the problem. Credit what they saw; add the part they didn't say if it matters.
- theProblem: one paragraph of 4 to 6 sentences: what the problem is, the mechanism that causes it, and why it is easy to miss.
- example: a short numbered timeline in THIS system ("1. ... 2. ... 3. ..."), with concrete actors and numbers from the brief, ending with the damage a user or the business would see.
- approaches: 2 or 3 standard ways to handle it. For each: name; howItWorks in 1 or 2 sentences; tradeOff in 1 sentence saying what it costs.
- inThisSystem: 1 or 2 sentences recommending where this team should start, given the brief's numbers, team size and budget.${avoid}`;
  const prompt = `System: ${args.title}
Brief: ${args.publicBrief}

The weakness: ${args.spot.concept}. ${args.spot.description}

What the trainee said:
"""${clip(args.traineeWords, 1200)}"""`;
  return { system, prompt, shapeHint: NOTE_SHAPE };
}

// ---------------------------------------------------------------------------
// Spoiler guardrail
// ---------------------------------------------------------------------------

/**
 * The guard's question. A line gives a hidden weakness away only when it names
 * both the situation that triggers it and what goes wrong. The earlier prompt
 * ("mentions, describes or clearly hints at") flagged every line on a nearby
 * topic: in a real meeting it replaced five of nine turns with the moderator.
 * `alreadySaid` is the trainee's message that the line answers.
 */
export function guardPrompt(spots: BlindSpot[], text: string, alreadySaid = "") {
  const system = `You protect a training exercise. A trainee is trying to discover hidden weaknesses in a design. Decide whether one line from the meeting gives a weakness away.
For each hidden weakness, ask two questions:
1. Does the line describe the specific situation that triggers it, as its description states it?
2. Does the line say what goes wrong as a result?
The line gives that weakness away only if both answers are yes. Answering or repeating what the trainee said never counts, and neither does talking about the same component, retries, regions, consistency or failures in general.
Reply with exactly "CLEAN" or "LEAK: <ids>", nothing else.`;
  const said = alreadySaid.trim() ? `\n\nWhat the trainee just said:\n"""${clip(alreadySaid, 900)}"""` : "";
  const prompt = `Hidden weaknesses:
${spots.map((s) => `- ${s.id}: ${s.concept}. ${s.description}`).join("\n")}${said}

Line:
"""${text}"""`;
  return { system, prompt };
}

// ---------------------------------------------------------------------------
// Shadow judge
// ---------------------------------------------------------------------------

const JUDGE_SHAPE = `{
  "uncovered": [{ "reason": "string", "blindSpotId": "string", "evidenceQuote": "string" }],
  "decisions": [{ "summary": "string", "tradeOffAcknowledged": "string", "evidenceQuote": "string" }]
}`;

export function judgePrompt(args: {
  blueprint: ScenarioBlueprint;
  alreadyUncovered: string[];
  transcript: TranscriptLine[];
  userText: string;
}) {
  const system = `You are a silent judge in an architecture review training session. Decide whether the trainee's latest message identifies any hidden blind spot, and whether it settles a design decision with an acknowledged trade-off.

Crediting a blind spot:
- Credit it only if the message describes the same failure as the blind spot's description: what goes wrong and why. A paraphrase, or a pointed question about that failure, counts.
- Words from the same area are not enough. Proposing a cache is not raising cache stampedes; adding retries is not raising retry storms; asking for replicas is not raising replication lag. The trainee has to point at the failure itself.
- For each candidate, write "reason" first: one sentence on which failure in the message matches which failure in the description. If you can't write that sentence honestly, leave the blind spot out.
- When unsure, leave it out. The trainee can still earn it later; a wrong credit spoils the game.
- Skip blind spots that are already uncovered.
- evidenceQuote must be copied word for word from the trainee's latest message.

Decisions:
- A decision counts only if the trainee proposes or accepts a concrete design choice AND states its cost or trade-off.

If nothing qualifies, return empty arrays.`;
  const prompt = `System under review: ${args.blueprint.title}
Brief: ${args.blueprint.publicBrief}

Hidden blind spots:
${formatBlindSpots(args.blueprint.targetBlindSpots)}

Already uncovered: ${args.alreadyUncovered.length > 0 ? args.alreadyUncovered.join(", ") : "none"}

Recent meeting context:
${formatTranscript(args.transcript, 300)}

Trainee's latest message:
"""${args.userText}"""`;
  return { system, prompt, shapeHint: JUDGE_SHAPE };
}

// ---------------------------------------------------------------------------
// Debrief
// ---------------------------------------------------------------------------

const DEBRIEF_SHAPE = `{
  "criticalThinking": { "score": 1-5, "comment": "string" },
  "tradeOffReasoning": { "score": 1-5, "comment": "string" },
  "communicationClarity": { "score": 1-5, "comment": "string" },
  "missedExplanations": [{ "blindSpotId": "string", "whyItMatters": "string" }],
  "strongestMoment": "string",
  "nextTimeTry": ["string"]
}`;

export function debriefPrompt(args: {
  blueprint: ScenarioBlueprint;
  uncoveredIds: string[];
  /** Hints used per blind spot. */
  hints: Record<string, number>;
  decisions: Decision[];
  transcript: TranscriptLine[];
}) {
  const uncovered = new Set(args.uncoveredIds);
  const status = (id: string) => {
    const n = args.hints[id] ?? 0;
    const help = n > 0 ? ` after ${plural(n, "hint")}` : "";
    return uncovered.has(id) ? `uncovered by trainee${help}` : `MISSED${help ? `, even${help}` : ""}`;
  };
  const system = `You are a staff engineer giving a debrief after an architecture review training session. Be specific, quote the trainee where useful, and be honest but encouraging.

Score each from 1 to 5:
- criticalThinking: did they find real flaws and ask probing questions?
- tradeOffReasoning: did they weigh costs and alternatives?
- communicationClarity: were they concise and specific?
Each comment is 1 or 2 sentences, under 45 words; quote the trainee briefly where it helps.
For every blind spot the trainee did NOT uncover, explain in 2 sentences why it matters for this system (missedExplanations).
strongestMoment: one sentence. nextTimeTry: up to 3 short tips.`;
  const prompt = `System: ${args.blueprint.title}
Brief: ${args.blueprint.publicBrief}

Blind spots:
${args.blueprint.targetBlindSpots.map((s) => `- ${s.id}: ${s.concept} (${status(s.id)}). ${s.description}`).join("\n")}

Decisions recorded:
${formatDecisions(args.decisions)}

Transcript:
${formatTranscript(args.transcript, 300)}`;
  return { system, prompt, shapeHint: DEBRIEF_SHAPE };
}
