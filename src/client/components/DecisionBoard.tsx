import { useState } from "react";
import { TURNS_PER_ROUND } from "../../moderator";
import type { PublicMeetingState } from "../../schemas";
import { plural } from "../../text";
import { prefersReducedMotion } from "../dom";
import { noteAnchor } from "./NoteCard";

/** Scroll a found blind spot's write-up into view, if it's on the page. */
function showNote(spotId: string) {
  const el = document.getElementById(noteAnchor(spotId));
  if (!el) return;
  if (el instanceof HTMLDetailsElement) el.open = true;
  el.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
}

/**
 * The brief, what you've found, what was agreed, and how much meeting is left.
 * On narrow screens it collapses to a one-line summary under the debate.
 */
export function DecisionBoard({ state }: { state: PublicMeetingState }) {
  const [open, setOpen] = useState(false);
  const found = state.uncovered.length;
  const hidden = Math.max(0, state.blindSpotTotal - found);
  const usedShare = Math.min(100, Math.round((state.usage.estimatedNeurons / Math.max(1, state.meetingNeuronCap)) * 100));

  return (
    <aside className={`board ${open ? "open" : ""}`} aria-label="Decision Board">
      <button className="board-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span>
          {found} of {state.blindSpotTotal} blind spots · {plural(state.decisions.length, "decision")}
        </span>
        <span aria-hidden>{open ? "▾" : "▴"}</span>
      </button>

      {state.publicBrief && (
        <details className="card brief" open>
          <summary>The brief</summary>
          <p>{state.publicBrief}</p>
        </details>
      )}

      <section className="card">
        <h2>
          Blind spots <span className="count">{found} of {state.blindSpotTotal} found</span>
        </h2>
        <ul className="spots">
          {state.uncovered.map((s) => (
            <li key={s.id}>
              <button className="spot found" onClick={() => showNote(s.id)} title="Read the write-up">
                <span>✓ {s.concept}</span>
                {(s.hints ?? 0) > 0 && <span className="spot-hints">{plural(s.hints ?? 0, "hint")}</span>}
              </button>
            </li>
          ))}
          {state.debrief
            ? state.debrief.blindSpots
                .filter((b) => !b.uncoveredByUser)
                .map((b) => (
                  <li key={b.id} className="spot missed">
                    ✗ {b.concept}
                  </li>
                ))
            : Array.from({ length: hidden }, (_, i) => (
                <li key={`hidden-${i}`} className="spot hidden">
                  ? Still hidden
                </li>
              ))}
        </ul>
        {state.judging && <p className="muted small">The judge is reviewing your last point…</p>}
        {state.notesPending > 0 && <p className="muted small">Writing up what you found…</p>}
        {state.uncovered.length > 0 && state.notesPending === 0 && (
          <p className="muted small">Select a found blind spot to read its write-up.</p>
        )}
        {state.phase !== "debrief" && (
          <p className="muted small">
            Hints: {state.hintsUsed} of {state.maxHints} used. Each one lowers what that blind spot is worth.
          </p>
        )}
      </section>

      <section className="card">
        <h2>Decisions</h2>
        {state.decisions.length === 0 ? (
          <p className="muted small">Nothing agreed yet. Propose a choice and name its cost to get it on the board.</p>
        ) : (
          <ul className="decisions">
            {state.decisions.map((d) => (
              <li key={d.id}>
                <strong>{d.summary}</strong>
                <span className="tradeoff">Trade-off: {d.tradeOffAcknowledged}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card">
        <h2>Progress</h2>
        <div
          className="progress"
          role="progressbar"
          aria-label="Progress score"
          aria-valuenow={state.progressScore}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className="progress-fill" style={{ width: `${state.progressScore}%` }} />
        </div>
        <div className="progress-label">{state.progressScore} / 100</div>
      </section>

      {state.phase !== "debrief" && (
        <section className="card">
          <h2>
            Meeting clock{" "}
            <span className="count">{state.round === 0 ? "Opening" : `Round ${state.round} of ${state.maxRounds}`}</span>
          </h2>
          <div className="tension">
            {Array.from({ length: TURNS_PER_ROUND }, (_, i) => (
              <span key={i} className={`tdot ${i < state.tensionCount ? "on" : ""}`} />
            ))}
            <span className="muted small">
              {state.phase === "awaiting_user" ? "Paused for you" : `They pause for you every ${TURNS_PER_ROUND} turns`}
            </span>
          </div>
        </section>
      )}

      <section className="card usage">
        <h2>Model time</h2>
        <div className="progress thin" aria-hidden>
          <div className="progress-fill" style={{ width: `${usedShare}%` }} />
        </div>
        <p className="small">
          ~{state.usage.estimatedNeurons.toLocaleString()} of {state.meetingNeuronCap.toLocaleString()} neurons this
          meeting can use
          <span className="muted"> · {state.usage.calls} model calls</span>
        </p>
      </section>
    </aside>
  );
}
