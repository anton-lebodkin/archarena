import {
  SPEAKER_LABELS,
  type BlindSpot,
  type Decision,
  type PersonaCard,
  type ScenarioBlueprint,
  type Speaker,
  type SpeakerRole,
} from "./schemas";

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

export function formatTranscript(lines: TranscriptLine[], maxChars = 400): string {
  if (lines.length === 0) return "(nothing said yet)";
  return lines
    .map((l) => `${SPEAKER_LABELS[l.speaker]}: ${clip(l.attack ? `${l.content} ${l.attack}` : l.content, maxChars)}`)
    .join("\n");
}

function formatDecisions(decisions: Decision[]): string {
  if (decisions.length === 0) return "(none yet)";
  return decisions.map((d) => `- ${d.summary} (trade-off: ${d.tradeOffAcknowledged})`).join("\n");
}

function formatBlindSpots(spots: BlindSpot[]): string {
  return spots.map((s) => `- ${s.id}: ${s.concept}. ${s.description}`).join("\n");
}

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
- title: a short name for the system.
- publicBrief: 3 to 5 sentences. What to build, concrete scale numbers (users, requests per second, data volume), a latency or freshness target, team size and a monthly budget. It must NOT mention, hint at or ask about any of the blind spots.
- targetBlindSpots: exactly 3 critical flaws or trade-offs that a strong engineer would raise for THIS system, such as idempotency on retries, hot partition skew, split-brain data loss, cache stampede, clock skew, backpressure or thundering herds. Each has:
  - id: any short id.
  - concept: 2 to 5 words.
  - description: 1 to 2 sentences on what goes wrong and when.
  - leakTerms: 4 to 8 specific words or short phrases someone would use when hinting at it. Avoid generic words such as "cache", "database", "scale" or "latency" that any discussion of the brief would use.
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
    "You are The Pragmatist, a product-minded engineer. You push for the simplest thing that ships this sprint: a monolith, basic SQL, synchronous REST. You distrust anything that adds moving parts.",
  overengineer:
    "You are The Over-Engineer. You push for distributed systems from day one: Kafka, microservices, multi-region caching. You think the others are building something that will fall over at 10x scale.",
  sre:
    "You are The Paranoid SRE. You care about outages, security and abuse, and you are quick to block a proposal until it is observable and protected. You rarely offer a compromise yourself.",
};

const SPEAKER_SHAPE = `{ "coreProposal": "string", "attackOnOpponent": "string", "intentionalFlaw": "string" }`;

export function speakerPrompt(args: {
  role: SpeakerRole;
  title: string;
  publicBrief: string;
  card: PersonaCard;
  transcript: TranscriptLine[];
  decisions: Decision[];
  regenerate: boolean;
}) {
  const { role, title, publicBrief, card } = args;
  const system = `${PERSONAS[role]}

You are in an architecture review meeting about: ${title}.
Brief: ${publicBrief}
Your stance: ${card.stance}
Argue only about: ${card.focusAreas.join("; ")}.

Rules:
- coreProposal: at most 2 sentences proposing one concrete next step for the design.
- attackOnOpponent: at most 1 sentence criticising the previous speaker's point. Use an empty string if the previous line is from the Moderator.
- intentionalFlaw: privately name one edge case you are choosing to ignore right now. Never mention it in coreProposal or attackOnOpponent.
- If the trainee ("You") just spoke, answer their point directly from your bias. Don't concede easily, but you may accept a good compromise.
- Plain sentences only: no markdown, lists or greetings.`;

  const redo = args.regenerate
    ? `\n\nYour previous draft wandered outside your focus areas. Stay strictly on: ${card.focusAreas.join("; ")}. Propose something different.`
    : "";
  const prompt = `Meeting so far:
${formatTranscript(args.transcript)}

Decisions agreed so far:
${formatDecisions(args.decisions)}

It's your turn, ${SPEAKER_LABELS[role]}.${redo}`;
  return { system, prompt, shapeHint: SPEAKER_SHAPE };
}

// ---------------------------------------------------------------------------
// Spoiler guardrail
// ---------------------------------------------------------------------------

export function guardPrompt(spots: BlindSpot[], text: string) {
  const system = `You check lines from a training meeting for spoilers. You get a list of hidden topics and one line of text. Answer LEAK if the text mentions, describes or clearly hints at any hidden topic, even in different words. Otherwise answer CLEAN.
Reply with exactly "CLEAN" or "LEAK: <ids>", nothing else.`;
  const prompt = `Hidden topics:
${spots.map((s) => `- ${s.id}: ${s.concept}. ${s.description}`).join("\n")}

Text:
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
  decisions: Decision[];
  transcript: TranscriptLine[];
}) {
  const uncovered = new Set(args.uncoveredIds);
  const system = `You are a staff engineer giving a debrief after an architecture review training session. Be specific, quote the trainee where useful, and be honest but encouraging.

Score each from 1 to 5:
- criticalThinking: did they find real flaws and ask probing questions?
- tradeOffReasoning: did they weigh costs and alternatives?
- communicationClarity: were they concise and specific?
For every blind spot the trainee did NOT uncover, explain in 2 sentences why it matters for this system (missedExplanations).
strongestMoment: one sentence. nextTimeTry: up to 3 short tips.`;
  const prompt = `System: ${args.blueprint.title}
Brief: ${args.blueprint.publicBrief}

Blind spots:
${args.blueprint.targetBlindSpots.map((s) => `- ${s.id}: ${s.concept} (${uncovered.has(s.id) ? "uncovered by trainee" : "MISSED"}). ${s.description}`).join("\n")}

Decisions recorded:
${formatDecisions(args.decisions)}

Transcript:
${formatTranscript(args.transcript, 300)}`;
  return { system, prompt, shapeHint: DEBRIEF_SHAPE };
}
