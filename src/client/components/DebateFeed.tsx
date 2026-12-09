import { useEffect, useRef, useState } from "react";
import { SPEAKER_LABELS, type PublicMessage, type Speaker, type SpeakerRole } from "../../schemas";

const INITIALS: Record<Speaker, string> = {
  pragmatist: "P",
  overengineer: "OE",
  sre: "SRE",
  moderator: "M",
  user: "You",
};

export function Avatar({ speaker }: { speaker: Speaker }) {
  return (
    <span className={`avatar av-${speaker}`} aria-hidden>
      {INITIALS[speaker]}
    </span>
  );
}

const CHARS_PER_SECOND = 110;

/** Reveals text gradually, then reports that it's done. */
function useTypewriter(full: string, animate: boolean, onDone: () => void): string {
  const [count, setCount] = useState(animate ? 0 : full.length);
  const done = useRef(!animate);

  useEffect(() => {
    if (!animate) {
      setCount(full.length);
      return;
    }
    const started = performance.now();
    const timer = setInterval(() => {
      const n = Math.min(full.length, Math.ceil(((performance.now() - started) / 1000) * CHARS_PER_SECOND));
      setCount(n);
      if (n >= full.length) {
        clearInterval(timer);
        if (!done.current) {
          done.current = true;
          onDone();
        }
      }
    }, 30);
    return () => clearInterval(timer);
    // onDone is stable for a given message
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [full, animate]);

  return animate ? full.slice(0, count) : full;
}

function Bubble({ message, animate, onDone }: { message: PublicMessage; animate: boolean; onDone: () => void }) {
  const full = message.attack ? `${message.content}\n${message.attack}` : message.content;
  const shown = useTypewriter(full, animate, onDone);
  const [content, attack] = message.attack ? [shown.slice(0, message.content.length), shown.slice(message.content.length + 1)] : [shown, ""];

  return (
    <article className={`bubble b-${message.speaker}`}>
      <Avatar speaker={message.speaker} />
      <div className="bubble-body">
        <div className="bubble-name">{SPEAKER_LABELS[message.speaker]}</div>
        <p className="bubble-text">{content}</p>
        {attack && <p className="bubble-attack">↳ {attack}</p>}
      </div>
    </article>
  );
}

export function DebateFeed({
  messages,
  revealQueue,
  speakingNow,
  onRevealDone,
}: {
  messages: PublicMessage[];
  revealQueue: string[];
  speakingNow: SpeakerRole | null;
  onRevealDone: (id: string) => void;
}) {
  const end = useRef<HTMLDivElement>(null);
  const head = revealQueue[0];
  const waiting = new Set(revealQueue.slice(1));

  useEffect(() => {
    end.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, head, speakingNow]);

  return (
    <section className="feed" aria-live="polite">
      {messages
        .filter((m) => !waiting.has(m.id))
        .map((m) => (
          <Bubble key={m.id} message={m} animate={m.id === head} onDone={() => onRevealDone(m.id)} />
        ))}
      {speakingNow && revealQueue.length === 0 && (
        <article className={`bubble b-${speakingNow} thinking`}>
          <Avatar speaker={speakingNow} />
          <div className="bubble-body">
            <div className="bubble-name">{SPEAKER_LABELS[speakingNow]}</div>
            <p className="bubble-text dots">
              <span />
              <span />
              <span />
            </p>
          </div>
        </article>
      )}
      <div ref={end} />
    </section>
  );
}
