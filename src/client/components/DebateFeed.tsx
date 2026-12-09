import { useEffect, useEffectEvent, useRef, useState } from "react";
import { SPEAKER_LABELS, type PublicMessage, type Speaker, type SpeakerRole, type UncoveredSpot } from "../../schemas";
import { isNearBottom, visibleMessages } from "../feed";
import { NoteCard } from "./NoteCard";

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

  const hint = message.kind === "hint";
  const replyTo = message.replyTo && message.replyTo !== "moderator" ? message.replyTo : null;
  return (
    <article className={`bubble b-${message.speaker}${hint ? " b-hint" : ""}`} aria-busy={animate && shown.length < full.length}>
      {hint ? (
        <span className="avatar av-hint" aria-hidden>
          💡
        </span>
      ) : (
        <Avatar speaker={message.speaker} />
      )}
      <div className="bubble-body">
        <div className="bubble-name">
          {hint ? "Hint" : SPEAKER_LABELS[message.speaker]}
          {replyTo && (
            <span className="reply-to">
              {" "}
              ↩ to {replyTo === "user" ? "you" : SPEAKER_LABELS[replyTo]}
            </span>
          )}
        </div>
        <p className="bubble-text">{content}</p>
        {attack && <p className="bubble-attack">↳ {attack}</p>}
      </div>
    </article>
  );
}

/** A write-up appears whole; it still takes its turn in the reveal queue so the order stays right. */
function Note({ message, animate, onDone, hints }: { message: PublicMessage; animate: boolean; onDone: () => void; hints: number }) {
  const done = useEffectEvent(onDone);
  useEffect(() => {
    if (animate) done();
  }, [animate]);
  return message.note ? <NoteCard note={message.note} hints={hints} /> : null;
}

/** "Someone is working on it" bubble: a speaker thinking, or the moderator writing a hint. */
function Thinking({ who, label }: { who: SpeakerRole | "hint"; label: string }) {
  return (
    <article className={`bubble ${who === "hint" ? "b-moderator b-hint" : `b-${who}`} thinking`} aria-busy="true">
      {who === "hint" ? (
        <span className="avatar av-hint" aria-hidden>
          💡
        </span>
      ) : (
        <Avatar speaker={who} />
      )}
      <div className="bubble-body">
        <div className="bubble-name">{who === "hint" ? "Hint" : SPEAKER_LABELS[who]}</div>
        <p className="bubble-text dots" aria-label={label}>
          <span />
          <span />
          <span />
        </p>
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
  hinting,
  notesPending,
  uncovered,
  onRevealDone,
}: {
  messages: PublicMessage[];
  revealQueue: string[];
  speakingNow: SpeakerRole | null;
  hinting: boolean;
  notesPending: number;
  uncovered: UncoveredSpot[];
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
          {shown.map((m) =>
            m.kind === "note" ? (
              <Note
                key={m.id}
                message={m}
                animate={m.id === head}
                onDone={() => onRevealDone(m.id)}
                hints={uncovered.find((u) => u.id === m.note?.spotId)?.hints ?? 0}
              />
            ) : (
              <Bubble key={m.id} message={m} animate={m.id === head} onDone={() => onRevealDone(m.id)} />
            ),
          )}
          {notesPending > 0 && revealQueue.length === 0 && (
            <p className="note-pending" role="status">
              Writing up what you found…
            </p>
          )}
          {hinting && revealQueue.length === 0 && <Thinking who="hint" label="The moderator is thinking of a hint" />}
          {speakingNow && revealQueue.length === 0 && (
            <Thinking who={speakingNow} label={`${SPEAKER_LABELS[speakingNow]} is thinking`} />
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
