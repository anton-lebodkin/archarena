import { SPEAKER_LABELS, type Phase, type SpeakerRole } from "./schemas";

/**
 * The moderator is a pure state machine: who speaks next, when the meeting
 * pauses for you, and when it ends. No model is involved, so it is predictable
 * and fully testable.
 */
export interface ModeratorState {
  phase: Phase;
  /** Speakers still to talk before the meeting pauses for you. */
  queue: SpeakerRole[];
  /** Speaker turns since you last spoke or passed. */
  tensionCount: number;
  /** How many times you have spoken or passed; picks the next response order. */
  rounds: number;
  /** Bumped whenever in-flight work must be thrown away (interrupt, new round, end). */
  epoch: number;
}

/** Speaker turns per round before the floor goes back to you. Every order below has this many. */
export const TURNS_PER_ROUND = 2;

export const OPENING: readonly SpeakerRole[] = ["pragmatist", "overengineer"];

/** After you speak, two personas respond; the SRE joins in two of every three rounds. */
export const RESPONSE_ORDERS: readonly (readonly SpeakerRole[])[] = [
  ["sre", "pragmatist"],
  ["overengineer", "sre"],
  ["pragmatist", "overengineer"],
];

export const INITIAL_MODERATOR: ModeratorState = {
  phase: "setup",
  queue: [],
  tensionCount: 0,
  rounds: 0,
  epoch: 0,
};

export type ModeratorEvent =
  | { type: "start" }
  | { type: "speaker_done"; speaker: SpeakerRole }
  | { type: "user_message" }
  | { type: "user_pass" }
  | { type: "interrupt" }
  | { type: "end" };

export function reduce(s: ModeratorState, e: ModeratorEvent): ModeratorState {
  switch (e.type) {
    case "start":
      if (s.phase !== "setup") return s;
      return { ...s, phase: "debating", queue: [...OPENING], tensionCount: 0, epoch: s.epoch + 1 };

    case "speaker_done": {
      if (s.phase !== "debating" || s.queue[0] !== e.speaker) return s;
      const queue = s.queue.slice(1);
      return {
        ...s,
        queue,
        tensionCount: s.tensionCount + 1,
        phase: queue.length === 0 ? "awaiting_user" : "debating",
      };
    }

    case "user_message":
    case "user_pass": {
      const allowed = e.type === "user_message" ? s.phase === "debating" || s.phase === "awaiting_user" : s.phase === "awaiting_user";
      if (!allowed) return s;
      const order = RESPONSE_ORDERS[s.rounds % RESPONSE_ORDERS.length] ?? OPENING;
      return {
        ...s,
        phase: "debating",
        queue: [...order],
        tensionCount: 0,
        rounds: s.rounds + 1,
        epoch: s.epoch + 1,
      };
    }

    case "interrupt":
      if (s.phase !== "debating") return s;
      return { ...s, phase: "awaiting_user", queue: [], epoch: s.epoch + 1 };

    case "end":
      if (s.phase !== "debating" && s.phase !== "awaiting_user") return s;
      return { ...s, phase: "debrief", queue: [], epoch: s.epoch + 1 };
  }
}

export function nextSpeaker(s: ModeratorState): SpeakerRole | null {
  return s.phase === "debating" ? (s.queue[0] ?? null) : null;
}

const PAUSE_LINES = [
  "Let's pause. You've heard both positions. Where is this design weakest?",
  "Floor's yours. What are they both missing, and what would you trade off to fix it?",
  "Before we go further: what breaks first when this hits real traffic?",
  "Your turn. Push back on any of them, or propose a compromise we can write down.",
];

/** Why a meeting ended. */
export type EndReason = "user" | "all_uncovered" | "rounds" | "meeting_budget" | "daily_budget";

const END_LINES: Record<EndReason, string> = {
  user: "Meeting closed. Preparing your debrief.",
  all_uncovered: "You've found every blind spot in this design. Let's stop here and go through the debrief.",
  rounds: "We're out of time for this review. Let's go through the debrief.",
  meeting_budget: "That's all the model time this meeting gets. Let's go through the debrief.",
  daily_budget: "That's all the model time the app has today. Let's go through the debrief.",
};

export const moderatorLines = {
  opening: (title: string) =>
    `Welcome to the architecture review for "${title}". Pragmatist, open with a proposal; Over-Engineer, respond.`,
  pause: (rounds: number) => PAUSE_LINES[rounds % PAUSE_LINES.length] ?? PAUSE_LINES[0]!,
  fallback: (speaker: SpeakerRole) =>
    `${SPEAKER_LABELS[speaker]} is reconsidering their point. Let's keep moving.`,
  end: (reason: EndReason) => END_LINES[reason],
};
