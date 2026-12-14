import { z } from "zod";

// ---------------------------------------------------------------------------
// Speakers
// ---------------------------------------------------------------------------

export const SPEAKER_ROLES = ["pragmatist", "overengineer", "sre"] as const;
export type SpeakerRole = (typeof SPEAKER_ROLES)[number];
export type Speaker = SpeakerRole | "moderator" | "user";

export const SPEAKER_LABELS: Record<Speaker, string> = {
  pragmatist: "The Pragmatist",
  overengineer: "The Over-Engineer",
  sre: "The Paranoid SRE",
  moderator: "Moderator",
  user: "You",
};

// ---------------------------------------------------------------------------
// Model outputs. Every one is validated before the app uses it.
// ---------------------------------------------------------------------------

export const BlindSpotSchema = z.object({
  id: z.string().max(40).describe("Short id; the app replaces it with bs1..bs3"),
  concept: z.string().min(2).max(80),
  description: z.string().min(10).max(600),
  leakTerms: z
    .array(z.string().min(2).max(48))
    .min(2)
    .max(12)
    .describe("Words or short phrases someone would use when hinting at this blind spot"),
});
export type BlindSpot = z.infer<typeof BlindSpotSchema>;

export const PersonaCardSchema = z.object({
  stance: z.string().min(10).max(500),
  focusAreas: z.array(z.string().min(2).max(100)).min(2).max(6),
});
export type PersonaCard = z.infer<typeof PersonaCardSchema>;

export const ScenarioBlueprintSchema = z.object({
  title: z.string().min(3).max(100),
  publicBrief: z.string().min(40).max(1500),
  targetBlindSpots: z.array(BlindSpotSchema).length(3),
  personaCards: z.object({
    pragmatist: PersonaCardSchema,
    overengineer: PersonaCardSchema,
    sre: PersonaCardSchema,
  }),
});
export type ScenarioBlueprint = z.infer<typeof ScenarioBlueprintSchema>;

export const SpeakerTurnSchema = z.object({
  /** Answers the point the moderator handed this speaker (your message, or the previous speaker's). Empty only when opening. */
  reaction: z.string().max(500),
  /** Where the speaker now stands: a concrete next step that moves the discussion on. */
  proposal: z.string().min(5).max(400),
  intentionalFlaw: z.string().min(3).max(400),
});
export type SpeakerTurn = z.infer<typeof SpeakerTurnSchema>;

/** A nudge toward a blind spot you haven't found, without naming it. */
export const HintSchema = z.object({ hint: z.string().min(10).max(400) });

/** The write-up shown once you find a blind spot, in the plain, careful style of a systems book. */
export const BlindSpotNoteSchema = z.object({
  /** How what you said points at the problem. */
  whatYouSpotted: z.string().min(10).max(500),
  /** The underlying principle, explained from the ground up. */
  theProblem: z.string().min(20).max(1400),
  /** A concrete step-by-step failure in this system. */
  example: z.string().min(20).max(900),
  approaches: z
    .array(z.object({ name: z.string().min(2).max(80), howItWorks: z.string().min(5).max(400), tradeOff: z.string().min(5).max(300) }))
    .min(1)
    .max(4),
  /** What to do here, given the brief's numbers and the team. */
  inThisSystem: z.string().min(10).max(600),
});
export type BlindSpotNote = z.infer<typeof BlindSpotNoteSchema>;

export const JudgeVerdictSchema = z.object({
  uncovered: z
    .array(
      z.object({
        /** Written first, so the model has to connect the quote to the failure before naming an id. */
        reason: z.string().max(400).optional(),
        blindSpotId: z.string(),
        evidenceQuote: z.string().min(3).max(400),
      }),
    )
    .max(3),
  decisions: z
    .array(
      z.object({
        summary: z.string().min(5).max(240),
        tradeOffAcknowledged: z.string().min(3).max(240),
        evidenceQuote: z.string().min(3).max(400),
      }),
    )
    .max(3),
});
export type JudgeVerdict = z.infer<typeof JudgeVerdictSchema>;

const ScoreSchema = z.object({
  score: z.number().int().min(1).max(5),
  comment: z.string().min(3).max(700),
});

export const DebriefSchema = z.object({
  criticalThinking: ScoreSchema,
  tradeOffReasoning: ScoreSchema,
  communicationClarity: ScoreSchema,
  missedExplanations: z
    .array(z.object({ blindSpotId: z.string(), whyItMatters: z.string().min(3).max(500) }))
    .max(3),
  strongestMoment: z.string().max(500),
  nextTimeTry: z.array(z.string().min(3).max(240)).max(3),
});
export type Debrief = z.infer<typeof DebriefSchema>;

// ---------------------------------------------------------------------------
// What the browser may see. Nothing in here may contain a blind spot before
// the debrief: the agent's state is broadcast to every connected client.
// ---------------------------------------------------------------------------

export type Phase = "setup" | "debating" | "awaiting_user" | "debrief";

export interface Decision {
  id: string;
  summary: string;
  tradeOffAcknowledged: string;
}

export interface UncoveredSpot {
  id: string;
  concept: string;
  /** Hints used on this blind spot before you found it; each one lowers what it's worth. */
  hints?: number;
}

export interface UsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  estimatedNeurons: number;
}

export interface PublicDebrief {
  scores: {
    criticalThinking: { score: number; comment: string };
    tradeOffReasoning: { score: number; comment: string };
    communicationClarity: { score: number; comment: string };
  } | null;
  strongestMoment: string;
  nextTimeTry: string[];
  blindSpots: Array<{
    id: string;
    concept: string;
    description: string;
    uncoveredByUser: boolean;
    /** Hints used on it. */
    hints: number;
    whyItMatters: string | null;
  }>;
  personaFlaws: Array<{ speaker: SpeakerRole; flaws: string[] }>;
}

export interface PublicMeetingState {
  phase: Phase;
  topic: string | null;
  title: string | null;
  publicBrief: string | null;
  preparing: boolean;
  speakingNow: SpeakerRole | null;
  judging: boolean;
  decisions: Decision[];
  /** Blind spots you found, with how many hints you'd used on each by then. */
  uncovered: UncoveredSpot[];
  blindSpotTotal: number;
  /** A hint is being written. */
  hinting: boolean;
  hintsUsed: number;
  /** Two per blind spot: a gentle nudge, then a pointed question. */
  maxHints: number;
  /** Write-ups of found blind spots still being written. */
  notesPending: number;
  progressScore: number;
  tensionCount: number;
  /** Rounds started so far (each message or "let them continue"); the meeting wraps up at maxRounds. */
  round: number;
  maxRounds: number;
  /** This meeting wraps up once its estimated usage reaches this many neurons. */
  meetingNeuronCap: number;
  epoch: number;
  error: string | null;
  usage: UsageTotals;
  debrief: PublicDebrief | null;
  debriefPending: boolean;
}

export const INITIAL_PUBLIC_STATE: PublicMeetingState = {
  phase: "setup",
  topic: null,
  title: null,
  publicBrief: null,
  preparing: false,
  speakingNow: null,
  judging: false,
  decisions: [],
  uncovered: [],
  blindSpotTotal: 3,
  hinting: false,
  hintsUsed: 0,
  maxHints: 6,
  notesPending: 0,
  progressScore: 0,
  tensionCount: 0,
  round: 0,
  maxRounds: 10,
  meetingNeuronCap: 2_000,
  epoch: 0,
  error: null,
  usage: { calls: 0, inputTokens: 0, outputTokens: 0, estimatedNeurons: 0 },
  debrief: null,
  debriefPending: false,
};

const SpeakerSchema = z.enum([...SPEAKER_ROLES, "moderator", "user"]);

/** say: a line in the debate. hint: the moderator's nudge. note: the write-up of a blind spot you found. */
export const MESSAGE_KINDS = ["say", "hint", "note"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

/** A published write-up. Looser than the model's schema: sentences that touched a hidden blind spot may have been cut. */
export const PublicNoteSchema = z.object({
  spotId: z.string(),
  concept: z.string(),
  whatYouSpotted: z.string(),
  theProblem: z.string(),
  example: z.string(),
  approaches: z.array(z.object({ name: z.string(), howItWorks: z.string(), tradeOff: z.string() })),
  inThisSystem: z.string(),
});
export type PublicNote = z.infer<typeof PublicNoteSchema>;

export const PublicMessageSchema = z.object({
  id: z.string(),
  seq: z.number(),
  speaker: SpeakerSchema,
  content: z.string(),
  /** Only in meetings from before reactions replaced the separate attack line. */
  attack: z.string().nullable(),
  ts: z.number(),
  kind: z.enum(MESSAGE_KINDS).default("say"),
  /** Whose point a speaker is answering. */
  replyTo: SpeakerSchema.nullable().default(null),
  note: PublicNoteSchema.nullable().default(null),
});
export type PublicMessage = z.infer<typeof PublicMessageSchema>;

/** Events the agent broadcasts besides state sync. Prefixed so they can't collide with the SDK's own frames. */
export const ServerEventSchema = z.object({ type: z.literal("archarena:turn"), message: PublicMessageSchema });
export type ServerEvent = z.infer<typeof ServerEventSchema>;

/** Today's app-wide meeting allowance, served at GET /api/quota. */
export const QuotaStatusSchema = z.object({
  meetingsPerDay: z.number(),
  meetingsUsed: z.number(),
  meetingsLeft: z.number(),
  /** True once the app has stopped calling models today. */
  exhausted: z.boolean(),
  /** The next 00:00 UTC, in epoch milliseconds. */
  resetsAt: z.number(),
  /** True when the app runs on scripted fake models: meetings cost nothing. */
  fakeModels: z.boolean().optional(),
});
export type QuotaStatus = z.infer<typeof QuotaStatusSchema>;

/** Inputs of the callable methods, checked on the server. */
export const TopicInputSchema = z
  .string({ error: "Pick a topic between 3 and 200 characters." })
  .trim()
  .min(3, "Pick a topic between 3 and 200 characters.")
  .max(200, "Pick a topic between 3 and 200 characters.");
export const MessageInputSchema = z
  .string({ error: "Write something first." })
  .trim()
  .min(1, "Write something first.")
  .max(2000, "Keep it under 2,000 characters.");

/** Parses a callable's argument; the message of the first problem goes back to the browser. */
export function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new Error(r.error.issues[0]?.message ?? "That input isn't valid.");
  return r.data;
}

export const TOPIC_PRESETS = [
  "Real-time video view counter",
  "Distributed rate limiter",
  "Collaborative whiteboard sync",
  "Payment webhook processor",
  "Notification fan-out for 50M users",
] as const;
