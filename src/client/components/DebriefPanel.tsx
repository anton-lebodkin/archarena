import { useEffect, useRef, useState } from "react";
import { SPEAKER_LABELS, type PublicMeetingState, type PublicMessage, type QuotaStatus } from "../../schemas";
import { Avatar } from "./DebateFeed";
import { NoteCard } from "./NoteCard";
import { QuotaLine } from "./Setup";

const hintText = (n: number) => `${n} hint${n === 1 ? "" : "s"}`;

export function DebriefPanel({
  state,
  messages,
  quota,
  onNewMeeting,
}: {
  state: PublicMeetingState;
  messages: PublicMessage[];
  quota: QuotaStatus | null;
  onNewMeeting: () => void;
}) {
  const [showTranscript, setShowTranscript] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const d = state.debrief;
  const ready = d !== null;

  // The controls you were using are gone once the meeting ends: move focus to the debrief.
  useEffect(() => {
    heading.current?.focus();
  }, [ready]);

  if (!d) {
    return (
      <div className="debrief-scroll">
        <section className="debrief">
          <div className="preparing" role="status">
            <div className="spinner" aria-hidden />
            <h2 ref={heading} tabIndex={-1}>
              Writing your debrief
            </h2>
            <p>The judge is going through the meeting.</p>
          </div>
        </section>
      </div>
    );
  }

  const notes = new Map(messages.filter((m) => m.kind === "note" && m.note).map((m) => [m.note!.spotId, m.note!]));

  return (
    <div className="debrief-scroll">
    <section className="debrief">
      <h2 ref={heading} tabIndex={-1}>
        Debrief
      </h2>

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
              <div className="score-num" aria-label={`${s.score} out of 5`}>
                {s.score}
                <span aria-hidden>/5</span>
              </div>
              <div className="score-label">{label}</div>
              <p className="small">{s.comment}</p>
            </div>
          ))}
        </div>
      )}

      <h3>The blind spots</h3>
      <ul className="reveal">
        {d.blindSpots.map((b) => {
          const note = b.uncoveredByUser ? notes.get(b.id) : undefined;
          const hints = b.hints ?? 0;
          return (
            <li key={b.id} className={`card ${b.uncoveredByUser ? "found" : "missed"}`}>
              <div className="reveal-head">
                <strong>{b.concept}</strong>
                <span className={`tag ${b.uncoveredByUser ? "tag-found" : "tag-missed"}`}>
                  {b.uncoveredByUser ? "You found it" : "Missed"}
                  {hints > 0 ? ` · ${hintText(hints)}` : ""}
                </span>
              </div>
              <p>{b.description}</p>
              {b.whyItMatters && <p className="small muted">Why it matters: {b.whyItMatters}</p>}
              {note && <NoteCard note={note} hints={hints} compact />}
            </li>
          );
        })}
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

      <div className="debrief-actions">
        <button className="ghost" aria-expanded={showTranscript} onClick={() => setShowTranscript((v) => !v)}>
          {showTranscript ? "Hide transcript" : "Show transcript"}
        </button>
        <button className="primary" onClick={onNewMeeting}>
          Start another meeting
        </button>
      </div>
      <QuotaLine quota={quota} />
      {showTranscript && (
        <ol className="transcript">
          {messages.filter((m) => m.kind !== "note").map((m) => (
            <li key={m.id}>
              <strong>{m.kind === "hint" ? "Hint" : SPEAKER_LABELS[m.speaker]}:</strong> {m.content}
              {m.attack && <em> {m.attack}</em>}
            </li>
          ))}
        </ol>
      )}
    </section>
    </div>
  );
}
