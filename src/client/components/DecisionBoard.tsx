import type { PublicMeetingState } from "../../schemas";

const FREE_DAILY_NEURONS = 10_000;

export function DecisionBoard({ state }: { state: PublicMeetingState }) {
  const found = state.uncovered.length;
  const hidden = Math.max(0, state.blindSpotTotal - found);

  return (
    <aside className="board" aria-label="Decision Board">
      <section className="card">
        <h3>Progress</h3>
        <div className="progress" role="progressbar" aria-valuenow={state.progressScore} aria-valuemin={0} aria-valuemax={100}>
          <div className="progress-fill" style={{ width: `${state.progressScore}%` }} />
        </div>
        <div className="progress-label">{state.progressScore} / 100</div>
      </section>

      <section className="card">
        <h3>
          Blind spots <span className="count">{found} of {state.blindSpotTotal} found</span>
        </h3>
        <ul className="spots">
          {state.uncovered.map((s) => (
            <li key={s.id} className="spot found">
              ✓ {s.concept}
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
      </section>

      <section className="card">
        <h3>Decisions</h3>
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

      {state.phase !== "debrief" && (
        <section className="card">
          <h3>Tension</h3>
          <div className="tension">
            {Array.from({ length: state.tensionLimit }, (_, i) => (
              <span key={i} className={`tdot ${i < state.tensionCount ? "on" : ""}`} />
            ))}
            <span className="muted small">
              {state.phase === "awaiting_user" ? "Paused for you" : "They pause for you after each exchange"}
            </span>
          </div>
        </section>
      )}

      {state.publicBrief && (
        <details className="card brief" open>
          <summary>The brief</summary>
          <p>{state.publicBrief}</p>
        </details>
      )}

      <section className="card usage">
        <h3>Model usage</h3>
        <p className="small">
          {state.usage.calls} calls · ~{state.usage.estimatedNeurons.toLocaleString()} neurons
          <span className="muted"> of {FREE_DAILY_NEURONS.toLocaleString()} free per day</span>
        </p>
      </section>
    </aside>
  );
}
