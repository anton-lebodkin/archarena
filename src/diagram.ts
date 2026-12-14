import { INITIAL_MODERATOR, reduce, type ModeratorEvent, type ModeratorState } from "./moderator";

/**
 * The moderator's state diagram, worked out by running `reduce` rather than
 * drawn by hand: every event is tried on a sample state for each phase, and
 * every event that changes the state becomes an edge. docs/architecture.md
 * embeds the result, and test/docs.test.ts fails when the two drift apart.
 */

/** One state per situation the moderator can be in; `note` names it when the phase alone doesn't. */
const SAMPLES: Array<{ state: ModeratorState; note?: string }> = [
  { state: INITIAL_MODERATOR },
  { state: { ...INITIAL_MODERATOR, phase: "debating", queue: ["pragmatist", "overengineer"], epoch: 1 }, note: "more speakers queued" },
  { state: { ...INITIAL_MODERATOR, phase: "debating", queue: ["overengineer"], tensionCount: 1, epoch: 1 }, note: "last speaker in the round" },
  { state: { ...INITIAL_MODERATOR, phase: "awaiting_user", tensionCount: 2, epoch: 1 } },
  { state: { ...INITIAL_MODERATOR, phase: "debrief", epoch: 2 } },
];

/** Every event, with the speaker who is due when it needs one. */
const eventsFor = (s: ModeratorState): ModeratorEvent[] => [
  { type: "start" },
  { type: "speaker_done", speaker: s.queue[0] ?? "pragmatist" },
  { type: "user_message" },
  { type: "user_pass" },
  { type: "interrupt" },
  { type: "end" },
];

interface Edge {
  from: string;
  to: string;
  event: string;
  bumpsEpoch: boolean;
  note?: string;
}

function edges(): Edge[] {
  const all = SAMPLES.flatMap(({ state, note }) =>
    eventsFor(state).flatMap((event) => {
      const next = reduce(state, event);
      return next === state ? [] : [{ from: state.phase, to: next.phase, event: event.type, bumpsEpoch: next.epoch > state.epoch, note }];
    }),
  );
  // A note only matters where the same event from the same phase can lead to different places.
  const ambiguous = (e: Edge) => new Set(all.filter((o) => o.from === e.from && o.event === e.event).map((o) => o.to)).size > 1;
  return all.map((e) => (ambiguous(e) ? e : { ...e, note: undefined }));
}

/** Mermaid source for the moderator's states: edges between the same two phases share a line. */
export function moderatorDiagram(): string {
  const groups = new Map<string, Edge[]>();
  for (const e of edges()) {
    const key = `${e.from}>${e.to}>${e.bumpsEpoch}`;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  const lines = [...groups.values()].map((group) => {
    const { from, to, bumpsEpoch } = group[0]!;
    const events = [...new Set(group.map((e) => (e.note ? `${e.event} (${e.note})` : e.event)))].join(", ");
    return `  ${from} --> ${to}: ${events}${bumpsEpoch ? " / epoch + 1" : ""}`;
  });
  return ["stateDiagram-v2", `  [*] --> ${INITIAL_MODERATOR.phase}`, ...lines, "  debrief --> [*]", ""].join("\n");
}

/** The markers around the generated block in docs/architecture.md. */
export const DIAGRAM_START = "<!-- moderator-diagram:start (generated from reduce by `npm run docs:diagram`; do not edit) -->";
export const DIAGRAM_END = "<!-- moderator-diagram:end -->";

export const diagramBlock = (): string => `${DIAGRAM_START}\n\`\`\`mermaid\n${moderatorDiagram()}\`\`\`\n${DIAGRAM_END}`;

/** The doc with its generated block replaced by the current one; null when the markers are missing. */
export function withDiagram(doc: string): string | null {
  const start = doc.indexOf(DIAGRAM_START);
  const end = doc.indexOf(DIAGRAM_END);
  if (start < 0 || end < start) return null;
  return doc.slice(0, start) + diagramBlock() + doc.slice(end + DIAGRAM_END.length);
}
