import { useState } from "react";
import { TOPIC_PRESETS } from "../../schemas";

export function Setup({ preparing, onStart }: { preparing: boolean; onStart: (topic: string) => void }) {
  const [topic, setTopic] = useState("");
  const valid = topic.trim().length >= 3;

  if (preparing) {
    return (
      <section className="setup">
        <div className="preparing">
          <div className="spinner" aria-hidden />
          <h2>Preparing the meeting</h2>
          <p>Writing the brief, briefing three engineers, and hiding three blind spots for you to find.</p>
        </div>
      </section>
    );
  }

  return (
    <section className="setup">
      <h1>Architecture review, with three engineers who each miss something.</h1>
      <p className="lede">
        Pick a system. The Pragmatist, the Over-Engineer and the Paranoid SRE will argue about it, each blind to
        different flaws. Interrupt, push back, and find the three blind spots before the meeting ends.
      </p>
      <form
        className="topic-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) onStart(topic.trim());
        }}
      >
        <input
          autoFocus
          value={topic}
          maxLength={200}
          onChange={(e) => setTopic(e.target.value)}
          placeholder="What should the team design? e.g. Distributed rate limiter"
          aria-label="Design topic"
        />
        <button type="submit" className="primary" disabled={!valid}>
          Start meeting
        </button>
      </form>
      <div className="presets">
        {TOPIC_PRESETS.map((p) => (
          <button key={p} className="chip" onClick={() => onStart(p)}>
            {p}
          </button>
        ))}
      </div>
    </section>
  );
}
