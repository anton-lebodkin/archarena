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
  onSend: (text: string) => Promise<void>;
  onInterrupt: () => Promise<void>;
  onContinue: () => Promise<void>;
  onEnd: () => Promise<void>;
}) {
  const [text, setText] = useState("");
  const open = phase === "debating" || phase === "awaiting_user";
  const canSend = open && text.trim().length > 0;

  const send = async () => {
    if (!canSend) return;
    const value = text.trim();
    setText("");
    await onSend(value);
  };

  return (
    <div className="composer">
      <textarea
        value={text}
        maxLength={2000}
        rows={3}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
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
