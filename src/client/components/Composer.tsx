import { useState } from "react";
import type { Phase } from "../../schemas";

export function Composer({
  phase,
  onSend,
  onInterrupt,
  onContinue,
  onEnd,
}: {
  phase: Phase;
  /** Resolves false when the message wasn't accepted; the text is then put back. */
  onSend: (text: string) => Promise<boolean>;
  onInterrupt: () => Promise<boolean>;
  onContinue: () => Promise<boolean>;
  onEnd: () => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const open = phase === "debating" || phase === "awaiting_user";
  const canSend = open && text.trim().length > 0;

  const send = async () => {
    if (!canSend) return;
    const value = text.trim();
    setText("");
    const ok = await onSend(value);
    // Don't lose what was written; keep anything typed since, too.
    if (!ok) setText((now) => (now ? `${value}\n${now}` : value));
  };

  return (
    <div className="composer">
      <textarea
        value={text}
        maxLength={2000}
        rows={3}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          // Enter sends, Shift+Enter adds a line; Enter that confirms an IME composition does neither.
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          }
        }}
        placeholder={
          phase === "awaiting_user"
            ? "The floor is yours. Point out a flaw, ask a hard question, or propose a compromise."
            : "Type to cut in. Sending interrupts whoever is talking."
        }
        aria-label="Your message"
      />
      {/* Every button keeps its slot across phases, so a click that lands just
          after the phase flips can't hit a different action. */}
      <div className="composer-actions">
        <button className="danger" onClick={() => void onInterrupt()} disabled={phase !== "debating"}>
          ✋ Interrupt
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
  );
}
