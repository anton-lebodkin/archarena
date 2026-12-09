import { useEffect, useEffectEvent, useRef, useState } from "react";
import { SPEAKER_LABELS, type PublicMessage, type Speaker, type SpeakerRole } from "../../schemas";
import { isNearBottom, visibleMessages } from "../feed";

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

const prefersReducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Reveals text gradually, then reports that it's done. With reduced motion it shows the text at once. */
function useTypewriter(full: string, animate: boolean, onDone: () => void): string {
  const [count, setCount] = useState(animate ? 0 : full.length);
  const finished = useRef(!animate);
  const done = useEffectEvent(() => {
    if (finished.current) return;
    finished.current = true;
    onDone();
  });

  useEffect(() => {
    if (!animate) {
      setCount(full.length);
      return;
    }
    if (prefersReducedMotion()) {
      setCount(full.length);
      done();
      return;
    }
    const started = performance.now();
    const timer = setInterval(() => {
      const n = Math.min(full.length, Math.ceil(((performance.now() - started) / 1000) * CHARS_PER_SECOND));
      setCount(n);
      if (n >= full.length) {
        clearInterval(timer);
        done();
      }
    }, 30);
    return () => clearInterval(timer);
  }, [full, animate]);

  return animate ? full.slice(0, count) : full;
}

function Bubble({ message, animate, onDone }: { message: PublicMessage; animate: boolean; onDone: () => void }) {
  const full = message.attack ? `${message.content}\n${message.attack}` : message.content;
  const shown = useTypewriter(full, animate, onDone);
  const [content, attack] = message.attack
    ? [shown.slice(0, message.content.length), shown.slice(message.content.length + 1)]
    : [shown, ""];

  return (
    <article className={`bubble b-${message.speaker}`} aria-busy={animate && shown.length < full.length}>
      <Avatar speaker={message.speaker} />
      <div className="bubble-body">
        <div className="bubble-name">{SPEAKER_LABELS[message.speaker]}</div>
        <p className="bubble-text">{content}</p>
        {attack && <p className="bubble-attack">↳ {attack}</p>}
      </div>
    </article>
  );
}

/**
 * The transcript. It follows new text only while you're at the bottom; scroll
 * up to reread and it stays put, with a button to jump back to the latest.
 * Screen readers get finished turns from the announcer in App, not from here,
 * so the typing animation isn't read out character by character.
 */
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
  const scroller = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [hasNewBelow, setHasNewBelow] = useState(false);
  const head = revealQueue[0];
  const shown = visibleMessages(messages, revealQueue);
  const last = shown.at(-1);

  const jumpToLatest = () => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    following.current = true;
    setHasNewBelow(false);
  };

  // Content grew: a new turn, a typing tick, the thinking bubble. Follow it only if you were at the bottom.
  const onGrow = useEffectEvent(() => {
    if (following.current) jumpToLatest();
    else setHasNewBelow(true);
  });

  useEffect(() => {
    const el = content.current;
    if (!el) return;
    const observer = new ResizeObserver(() => onGrow());
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Your own message always brings you back to the bottom.
  const lastIsYours = last?.speaker === "user";
  const lastId = last?.id;
  const onOwnMessage = useEffectEvent(() => {
    if (lastIsYours) jumpToLatest();
  });
  useEffect(() => onOwnMessage(), [lastId]);

  return (
    <div className="feed-wrap">
      <section
        className="feed"
        ref={scroller}
        aria-label="Debate transcript"
        tabIndex={0}
        onScroll={(e) => {
          following.current = isNearBottom(e.currentTarget);
          if (following.current) setHasNewBelow(false);
        }}
      >
        <div className="feed-list" ref={content}>
          {shown.map((m) => (
            <Bubble key={m.id} message={m} animate={m.id === head} onDone={() => onRevealDone(m.id)} />
          ))}
          {speakingNow && revealQueue.length === 0 && (
            <article className={`bubble b-${speakingNow} thinking`} aria-busy="true">
              <Avatar speaker={speakingNow} />
              <div className="bubble-body">
                <div className="bubble-name">{SPEAKER_LABELS[speakingNow]}</div>
                <p className="bubble-text dots" aria-label={`${SPEAKER_LABELS[speakingNow]} is thinking`}>
                  <span />
                  <span />
                  <span />
                </p>
              </div>
            </article>
          )}
        </div>
      </section>
      {hasNewBelow && (
        <button className="jump" onClick={jumpToLatest}>
          ↓ Jump to latest
        </button>
      )}
    </div>
  );
}
