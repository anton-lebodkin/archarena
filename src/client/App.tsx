import { useEffect, useState } from "react";
import { Composer } from "./components/Composer";
import { DebateFeed } from "./components/DebateFeed";
import { DebriefPanel } from "./components/DebriefPanel";
import { DecisionBoard } from "./components/DecisionBoard";
import { Setup } from "./components/Setup";
import { documentTitle, hintStatus, meetingIdFromPath, newMeetingId } from "./feed";
import { useMeeting, useQuota } from "./useMeeting";

export function App() {
  const [meetingId, setMeetingId] = useState(() => meetingIdFromPath(location.pathname) ?? newMeetingId());

  useEffect(() => {
    if (meetingIdFromPath(location.pathname) !== meetingId) history.replaceState(null, "", `/m/${meetingId}`);
    const onPop = () => {
      const id = meetingIdFromPath(location.pathname);
      if (id) setMeetingId(id);
    };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, [meetingId]);

  const startNew = () => {
    const id = newMeetingId();
    history.pushState(null, "", `/m/${id}`);
    setMeetingId(id);
  };

  return <Meeting key={meetingId} meetingId={meetingId} onNewMeeting={startNew} />;
}

const PHASE_LABEL = {
  setup: "Setting up",
  debating: "Debating",
  awaiting_user: "Your turn",
  debrief: "Debrief",
} as const;

function Meeting({ meetingId, onNewMeeting }: { meetingId: string; onNewMeeting: () => void }) {
  const { state, synced, messages, revealQueue, connected, error, dismissError, notices, announcement, actions } =
    useMeeting(meetingId);
  const { quota, refresh: refreshQuota } = useQuota();

  useEffect(() => {
    document.title = documentTitle(state);
  }, [state]);

  // A meeting starting or ending changes today's allowance.
  useEffect(() => {
    void refreshQuota();
  }, [state.phase, state.preparing, refreshQuota]);

  return (
    <div className="app">
      <header className="topbar">
        <a
          className="brand"
          href="/"
          onClick={(e) => {
            e.preventDefault();
            onNewMeeting();
          }}
        >
          <span className="logo" aria-hidden>
            ◆
          </span>{" "}
          ArchArena
        </a>
        {state.title && state.phase !== "setup" && <h1 className="meeting-title">{state.title}</h1>}
        <div className="topbar-right">
          {state.phase !== "setup" && <span className={`phase phase-${state.phase}`}>{PHASE_LABEL[state.phase]}</span>}
          <span
            className={`conn ${connected ? "on" : "off"}`}
            role="img"
            aria-label={connected ? "Connected" : "Reconnecting"}
            title={connected ? "Connected" : "Reconnecting"}
          />
          {state.phase !== "setup" && (
            <button className="ghost" onClick={onNewMeeting}>
              New meeting
            </button>
          )}
        </div>
      </header>

      {error && (
        <div className="banner" role="alert">
          <span>{error}</span>
          <button className="banner-close" onClick={dismissError} aria-label="Dismiss">
            ×
          </button>
        </div>
      )}

      {!synced ? (
        <section className="setup">
          <div className="preparing" role="status">
            <div className="spinner" aria-hidden />
            <p>{connected ? "Loading the meeting…" : "Connecting…"}</p>
          </div>
        </section>
      ) : state.phase === "setup" ? (
        <Setup preparing={state.preparing} quota={quota} onStart={actions.start} />
      ) : (
        <div className="layout">
          <main className="main">
            {state.phase === "debrief" ? (
              <DebriefPanel state={state} messages={messages} quota={quota} onNewMeeting={onNewMeeting} />
            ) : (
              <>
                <DebateFeed
                  messages={messages}
                  revealQueue={revealQueue}
                  speakingNow={state.speakingNow}
                  hinting={state.hinting}
                  notesPending={state.notesPending}
                  uncovered={state.uncovered}
                  onRevealDone={actions.revealDone}
                />
                <Composer
                  phase={state.phase}
                  hint={{ ...hintStatus(state), pending: state.hinting }}
                  onHint={actions.hint}
                  onSend={actions.send}
                  onInterrupt={actions.interrupt}
                  onContinue={actions.continueDebate}
                  onEnd={actions.end}
                />
              </>
            )}
          </main>
          <DecisionBoard state={state} />
        </div>
      )}

      {/* Visual only: the announcer below reads the same credits out. */}
      <div className="toasts" aria-hidden>
        {notices.map((n) => (
          <div key={n.id} className={`toast toast-${n.kind}`}>
            {n.kind === "blind_spot" ? "✓ " : "◆ "}
            {n.text}
          </div>
        ))}
      </div>
      {/* Finished turns and credits, read out once each. */}
      <div className="sr-only" aria-live="polite">
        {announcement}
      </div>
    </div>
  );
}
