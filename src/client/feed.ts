// Pure helpers behind the meeting view, kept apart from React so they can be unit-tested.
import { isOpen } from "../moderator";
import { ServerEventSchema, SPEAKER_LABELS, type PublicMeetingState, type PublicMessage, type ServerEvent } from "../schemas";

/** Meeting URLs are /m/<16 lowercase hex characters>, the same ids the server accepts. */
const MEETING_PATH = /^\/m\/([a-f0-9]{16})\/?$/;

export const meetingIdFromPath = (pathname: string): string | null => MEETING_PATH.exec(pathname)?.[1] ?? null;

export const newMeetingId = (): string => crypto.randomUUID().replace(/-/g, "").slice(0, 16);

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The agent's own frames (state sync, RPC replies) are not ours: anything that isn't a valid event is ignored. */
export function parseServerEvent(data: unknown): ServerEvent | null {
  if (typeof data !== "string") return null;
  const r = ServerEventSchema.safeParse(parseJson(data));
  return r.success ? r.data : null;
}

/** Merge messages by id, in transcript order. A message seen again replaces the earlier copy. */
export const mergeMessages = (prev: PublicMessage[], incoming: PublicMessage[]): PublicMessage[] =>
  [...new Map([...prev, ...incoming].map((m) => [m.id, m])).values()].sort((a, b) => a.seq - b.seq);

/** Drop a finished reveal from the queue. Normally it's the head; a stale id is removed wherever it is. */
export const finishReveal = (queue: string[], id: string): string[] => (queue[0] === id ? queue.slice(1) : queue.filter((x) => x !== id));

/** Messages to render: everything except live turns still waiting behind the one being typed out. */
export function visibleMessages(messages: PublicMessage[], queue: string[]): PublicMessage[] {
  const waiting = new Set(queue.slice(1));
  return messages.filter((m) => !waiting.has(m.id));
}

/** How close to the bottom (in px) still counts as "reading the latest", so new text keeps the view pinned. */
export const STICK_THRESHOLD_PX = 80;

type ScrollBox = { scrollTop: number; clientHeight: number; scrollHeight: number };

export const isNearBottom = (el: ScrollBox): boolean => el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_THRESHOLD_PX;

/**
 * Whether the feed keeps following new text after a scroll event. Only scrolling
 * up, away from the bottom, stops it. A scroll that moves down is the feed's own
 * jump to the latest or the reader coming back, even when more text has arrived
 * by the time the event fires and the bottom looks far away.
 */
export const keepsFollowing = (following: boolean, previousTop: number, el: ScrollBox): boolean =>
  isNearBottom(el) || (following && el.scrollTop >= previousTop);

export interface Notice {
  id: string;
  kind: "blind_spot" | "decision";
  text: string;
}

/** What the judge credited between two states: shown as toasts and read out to screen readers. */
export function newCredits(prev: PublicMeetingState, next: PublicMeetingState): Notice[] {
  const seenSpots = new Set(prev.uncovered.map((u) => u.id));
  const seenDecisions = new Set(prev.decisions.map((d) => d.id));
  return [
    ...next.uncovered
      .filter((u) => !seenSpots.has(u.id))
      .map((u): Notice => ({ id: `spot-${u.id}`, kind: "blind_spot", text: `Blind spot found: ${u.concept}` })),
    ...next.decisions
      .filter((d) => !seenDecisions.has(d.id))
      .map((d): Notice => ({ id: `decision-${d.id}`, kind: "decision", text: `Decision recorded: ${d.summary}` })),
  ];
}

/** One line for screen readers when a turn has finished appearing. */
export function spokenLine(m: PublicMessage): string {
  if (m.kind === "hint") return `Hint: ${m.content}`;
  if (m.kind === "note" && m.note) return `Write-up of the blind spot you found: ${m.note.concept}. ${m.note.whatYouSpotted}`;
  return `${SPEAKER_LABELS[m.speaker]}: ${m.content}${m.attack ? ` ${m.attack}` : ""}`;
}

/**
 * Split a write-up's numbered timeline ("1. A phone sends... 2. The reply...")
 * into its steps. Returns null when the text isn't numbered.
 */
export function timelineSteps(text: string): string[] | null {
  const parts = text
    .split(/(?:^|\s)(?=\d{1,2}[.)]\s)/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 2 || !parts.every((p) => /^\d{1,2}[.)]\s/.test(p))) return null;
  return parts.map((p) => p.replace(/^\d{1,2}[.)]\s+/, ""));
}

/** How many hints are left, and whether one can be asked for now. */
export function hintStatus(state: PublicMeetingState): { left: number; available: boolean } {
  const left = Math.max(0, state.maxHints - state.hintsUsed);
  return { left, available: isOpen(state.phase) && !state.hinting && left > 0 };
}

export const PHASE_LABELS: Record<PublicMeetingState["phase"], string> = {
  setup: "New meeting",
  debating: "Debating",
  awaiting_user: "Your turn",
  debrief: "Debrief",
};

/** The tab title, so a background tab shows when the floor is yours. */
export function documentTitle(state: PublicMeetingState): string {
  if (state.phase === "setup") return state.preparing ? "Preparing… · ArchArena" : "ArchArena";
  const prefix = state.phase === "awaiting_user" ? "● " : "";
  return `${prefix}${PHASE_LABELS[state.phase]} · ${state.title ?? "Meeting"} · ArchArena`;
}
