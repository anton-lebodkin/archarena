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

type EventOf<T extends ModeratorEvent["type"]> = Extract<ModeratorEvent, { type: T }>;

/** When an event applies (the phases it's allowed in, and an optional extra condition) and the state it leads to. */
interface Transition<E extends ModeratorEvent> {
  from: readonly Phase[];
  when?: (s: ModeratorState, e: E) => boolean;
  to: (s: ModeratorState, e: E) => ModeratorState;
}

/** You spoke or passed: a new round, with the next pair of responders. */
const newRound = (s: ModeratorState): ModeratorState => ({
  ...s,
  phase: "debating",
  queue: [...(RESPONSE_ORDERS[s.rounds % RESPONSE_ORDERS.length] ?? OPENING)],
  tensionCount: 0,
  rounds: s.rounds + 1,
  epoch: s.epoch + 1,
});

/** The whole state machine, one entry per event. An event outside its phases changes nothing. */
export const TRANSITIONS: { readonly [T in ModeratorEvent["type"]]: Transition<EventOf<T>> } = {
  start: {
    from: ["setup"],
    to: (s) => ({ ...s, phase: "debating", queue: [...OPENING], tensionCount: 0, epoch: s.epoch + 1 }),
  },
  speaker_done: {
    from: ["debating"],
    when: (s, e) => s.queue[0] === e.speaker,
    to: (s) => {
      const queue = s.queue.slice(1);
      return { ...s, queue, tensionCount: s.tensionCount + 1, phase: queue.length === 0 ? "awaiting_user" : "debating" };
    },
  },
  user_message: { from: ["debating", "awaiting_user"], to: newRound },
  user_pass: { from: ["awaiting_user"], to: newRound },
  interrupt: { from: ["debating"], to: (s) => ({ ...s, phase: "awaiting_user", queue: [], epoch: s.epoch + 1 }) },
  end: { from: ["debating", "awaiting_user"], to: (s) => ({ ...s, phase: "debrief", queue: [], epoch: s.epoch + 1 }) },
};

/** The next state, or the same object when the event doesn't apply (callers compare by identity). */
export function reduce(s: ModeratorState, e: ModeratorEvent): ModeratorState {
  const t = TRANSITIONS[e.type] as Transition<ModeratorEvent>;
  return t.from.includes(s.phase) && (t.when?.(s, e) ?? true) ? t.to(s, e) : s;
}

export const nextSpeaker = (s: ModeratorState): SpeakerRole | null => (s.phase === "debating" ? (s.queue[0] ?? null) : null);

/** While the meeting runs you can speak, ask for hints and end it. */
export const isOpen = (phase: Phase): boolean => phase === "debating" || phase === "awaiting_user";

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
