import { useEffect, useRef, useState } from "react";
import { formatWait } from "../../limits";
import { TOPIC_PRESETS, type QuotaStatus } from "../../schemas";

/** One line on today's shared allowance, or null while it's unknown. */
export function QuotaLine({ quota }: { quota: QuotaStatus | null }) {
  if (!quota) return null;
  if (quota.fakeModels) {
    return (
      <p className="quota" role="status">
        Running on scripted fake models: meetings are free and unlimited.
      </p>
    );
  }
  if (quota.exhausted || quota.meetingsLeft <= 0) {
    return (
      <p className="quota quota-out" role="status">
        Today's free meetings are used up. New ones open at 00:00 UTC, in {formatWait(quota.resetsAt - Date.now())}.
      </p>
    );
  }
  return (
    <p className="quota" role="status">
      {quota.meetingsLeft} of {quota.meetingsPerDay} free meetings left today, shared by everyone trying this demo.
    </p>
  );
}

function Preparing() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <section className="setup">
      <div className="preparing" role="status">
        <div className="spinner" aria-hidden />
        <h2>Preparing the meeting</h2>
        <p>Writing the brief, briefing three engineers, and hiding three blind spots for you to find.</p>
        <p className="muted small">
          {seconds} s · usually 20–40 seconds
        </p>
      </div>
    </section>
  );
}

export function Setup({
  preparing,
  quota,
  onStart,
}: {
  preparing: boolean;
  quota: QuotaStatus | null;
  onStart: (topic: string) => Promise<boolean>;
}) {
  const [topic, setTopic] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const valid = topic.trim().length >= 3;
  const noneLeft = quota !== null && (quota.exhausted || quota.meetingsLeft <= 0);

  if (preparing) return <Preparing />;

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
          if (valid && !noneLeft) void onStart(topic.trim());
        }}
      >
        <input
          ref={input}
          autoFocus
          value={topic}
          maxLength={200}
          onChange={(e) => setTopic(e.target.value)}
          placeholder="What should the team design? e.g. Distributed rate limiter"
          aria-label="Design topic"
        />
        <button type="submit" className="primary" disabled={!valid || noneLeft}>
          Start meeting
        </button>
      </form>
      <div className="presets" role="group" aria-label="Example topics">
        {TOPIC_PRESETS.map((p) => (
          <button
            key={p}
            type="button"
            className="chip"
            aria-pressed={topic === p}
            onClick={() => {
              setTopic(p);
              input.current?.focus();
            }}
          >
            {p}
          </button>
        ))}
      </div>
      <QuotaLine quota={quota} />
    </section>
  );
}
