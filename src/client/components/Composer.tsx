import { useRef, useState } from "react";
import { isOpen } from "../../moderator";
import type { Phase } from "../../schemas";
import { useDictation } from "../dictation";

/** Joins dictated words onto what was already typed. */
const joinText = (base: string, spoken: string) => (base && spoken ? `${base.replace(/\s+$/, "")} ${spoken}` : base || spoken);

const placeholder = (listening: boolean, phase: Phase): string =>
  listening
    ? "Listening… say your point, then press the mic again to stop."
    : phase === "awaiting_user"
      ? "The floor is yours. Point out a flaw, ask a hard question, or propose a compromise."
      : "Type to cut in. Sending interrupts whoever is talking.";

const hintLabel = ({ pending, left }: { pending: boolean; left: number }): string =>
  pending ? "Thinking of a hint…" : left > 0 ? `💡 Hint (${left} left)` : "No hints left";

function MicIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
    </svg>
  );
}

export function Composer({
  phase,
  hint,
  onSend,
  onInterrupt,
  onContinue,
  onEnd,
  onHint,
}: {
  phase: Phase;
  hint: { left: number; available: boolean; pending: boolean };
  /** Resolves false when the message wasn't accepted; the text is then put back. */
  onSend: (text: string) => Promise<boolean>;
  onInterrupt: () => Promise<boolean>;
  onContinue: () => Promise<boolean>;
  onEnd: () => Promise<boolean>;
  onHint: () => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  /** What was in the box when dictation started; spoken words are added after it. */
  const base = useRef("");
  const dictation = useDictation(({ final, interim }) => setText(joinText(base.current, `${final} ${interim}`.trim())));
  const open = isOpen(phase);
  const canSend = open && text.trim().length > 0;

  const send = async () => {
    if (!canSend) return;
    dictation.stop();
    const value = text.trim();
    setText("");
    const ok = await onSend(value);
    // Don't lose what was written; keep anything typed since, too.
    if (!ok) setText((now) => (now ? `${value}\n${now}` : value));
  };

  const toggleDictation = () => {
    if (dictation.listening) return dictation.stop();
    base.current = text;
    dictation.start();
  };

  return (
    <div className="composer">
      <div className="composer-inner">
        <div className={`composer-field ${dictation.supported ? "has-mic" : ""}`}>
          <textarea
            value={text}
            maxLength={2000}
            rows={3}
            onChange={(e) => {
              // Typing takes over from dictation, so the next result can't overwrite the edit.
              if (dictation.listening) dictation.stop();
              setText(e.target.value);
            }}
            onKeyDown={(e) => {
              // Enter sends, Shift+Enter adds a line; Enter that confirms an IME composition does neither.
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
            placeholder={placeholder(dictation.listening, phase)}
            aria-label="Your message"
          />
          {dictation.supported && (
            <button
              type="button"
              className={`mic ${dictation.listening ? "listening" : ""}`}
              onClick={toggleDictation}
              disabled={!open}
              aria-pressed={dictation.listening}
              aria-label={dictation.listening ? "Stop dictating" : "Dictate your message"}
              title={dictation.listening ? "Stop dictating" : "Dictate your message"}
            >
              <MicIcon />
            </button>
          )}
        </div>
        {dictation.error && (
          <p className="composer-note" role="status">
            {dictation.error}
          </p>
        )}
        {/* Every button keeps its slot across phases, so a click that lands just
            after the phase flips can't hit a different action. */}
        <div className="composer-actions">
          <button className="danger" onClick={() => void onInterrupt()} disabled={phase !== "debating"}>
            ✋ Interrupt
          </button>
          <button
            className="ghost hint-button"
            onClick={() => void onHint()}
            disabled={!hint.available}
            title="A nudge toward a blind spot you haven't found. Each hint lowers what that blind spot is worth."
          >
            {hintLabel(hint)}
          </button>
          <button
            className="ghost"
            onClick={() => void onContinue()}
            disabled={phase !== "awaiting_user"}
            style={{ visibility: phase === "awaiting_user" ? "visible" : "hidden" }}
          >
            Let them continue
          </button>
          <button className="ghost" onClick={() => void onEnd()} disabled={!open}>
            End meeting
          </button>
          <button className="primary" onClick={() => void send()} disabled={!canSend}>
            {phase === "debating" ? "Cut in" : "Send"}
          </button>
        </div>
      </div>
    </div>
  );
}
