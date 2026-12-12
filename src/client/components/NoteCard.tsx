import type { PublicNote } from "../../schemas";
import { plural } from "../../text";
import { timelineSteps } from "../feed";

/** Where a found blind spot's write-up lives on the page, so the Decision Board can jump to it. */
export const noteAnchor = (spotId: string) => `note-${spotId}`;

/**
 * The write-up of a blind spot you found, set like a sidebar in a systems
 * book: what you saw, the mechanism, a concrete failure, the usual remedies
 * and what they cost, and where this team should start.
 */
export function NoteCard({
  note,
  hints = 0,
  compact = false,
}: {
  note: PublicNote;
  hints?: number;
  /** In the debrief the card sits under the blind spot's own heading: it starts folded, with a plain label. */
  compact?: boolean;
}) {
  const steps = timelineSteps(note.example);
  return (
    <details className={`note ${compact ? "note-compact" : ""}`} id={noteAnchor(note.spotId)} open={!compact}>
      <summary>
        {compact ? (
          <span className="note-kicker">Read the write-up</span>
        ) : (
          <>
            <span className="note-kicker">
              Blind spot found{hints > 0 ? ` · after ${plural(hints, "hint")}` : ""}
            </span>
            <span className="note-title">{note.concept}</span>
          </>
        )}
      </summary>
      <div className="note-body">
        {note.whatYouSpotted && <p className="note-lede">{note.whatYouSpotted}</p>}
        {note.theProblem && (
          <section>
            <h4>The problem</h4>
            <p>{note.theProblem}</p>
          </section>
        )}
        {note.example && (
          <section>
            <h4>How it goes wrong here</h4>
            {steps ? (
              <ol className="note-steps">
                {steps.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ol>
            ) : (
              <p>{note.example}</p>
            )}
          </section>
        )}
        {note.approaches.length > 0 && (
          <section>
            <h4>Ways to handle it</h4>
            <dl className="note-approaches">
              {note.approaches.map((a) => (
                <div key={a.name}>
                  <dt>{a.name}</dt>
                  <dd>
                    {a.howItWorks} <span className="note-cost">The cost: {a.tradeOff}</span>
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        )}
        {note.inThisSystem && (
          <section className="note-advice">
            <h4>For this system</h4>
            <p>{note.inThisSystem}</p>
          </section>
        )}
      </div>
    </details>
  );
}
