import { useState } from "react";
import { SPEAKER_LABELS, type PublicMeetingState, type PublicMessage } from "../../schemas";
import { Avatar } from "./DebateFeed";

export function DebriefPanel({ state, messages }: { state: PublicMeetingState; messages: PublicMessage[] }) {
  const [showTranscript, setShowTranscript] = useState(false);
  const d = state.debrief;

  if (!d) {
    return (
      <section className="debrief">
        <div className="preparing">
          <div className="spinner" aria-hidden />
          <h2>Writing your debrief</h2>
          <p>The judge is going through the meeting.</p>
        </div>
      </section>
    );
  }

  return (
    <section className="debrief">
      <h2>Debrief</h2>

      {d.scores && (
        <div className="scores">
          {(
            [
              ["Critical thinking", d.scores.criticalThinking],
              ["Trade-off reasoning", d.scores.tradeOffReasoning],
              ["Communication", d.scores.communicationClarity],
            ] as const
          ).map(([label, s]) => (
            <div className="score card" key={label}>
              <div className="score-num">
                {s.score}
                <span>/5</span>
              </div>
              <div className="score-label">{label}</div>
              <p className="small">{s.comment}</p>
            </div>
          ))}
        </div>
      )}

      <h3>The blind spots</h3>
      <ul className="reveal">
        {d.blindSpots.map((b) => (
          <li key={b.id} className={`card ${b.uncoveredByUser ? "found" : "missed"}`}>
            <div className="reveal-head">
              <strong>{b.concept}</strong>
              <span className={`tag ${b.uncoveredByUser ? "tag-found" : "tag-missed"}`}>
                {b.uncoveredByUser ? "You found it" : "Missed"}
              </span>
            </div>
            <p>{b.description}</p>
            {b.whyItMatters && <p className="small muted">Why it matters: {b.whyItMatters}</p>}
          </li>
        ))}
      </ul>

      {d.strongestMoment && (
        <>
          <h3>Your strongest moment</h3>
          <p>{d.strongestMoment}</p>
        </>
      )}

      {d.nextTimeTry.length > 0 && (
        <>
          <h3>Next time, try</h3>
          <ul>
            {d.nextTimeTry.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        </>
      )}

      <h3>What each engineer was quietly ignoring</h3>
      <div className="flaws">
        {d.personaFlaws
          .filter((p) => p.flaws.length > 0)
          .map((p) => (
            <div key={p.speaker} className="card flaw">
              <div className="flaw-head">
                <Avatar speaker={p.speaker} /> {SPEAKER_LABELS[p.speaker]}
              </div>
              <ul>
                {p.flaws.map((f, i) => (
                  <li key={i} className="small">
                    {f}
                  </li>
                ))}
              </ul>
            </div>
          ))}
      </div>

      <button className="ghost" onClick={() => setShowTranscript((v) => !v)}>
        {showTranscript ? "Hide transcript" : "Show transcript"}
      </button>
      {showTranscript && (
        <ol className="transcript">
          {messages.map((m) => (
            <li key={m.id}>
              <strong>{SPEAKER_LABELS[m.speaker]}:</strong> {m.content}
              {m.attack && <em> {m.attack}</em>}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
