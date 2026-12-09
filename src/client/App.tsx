import { useEffect, useState } from "react";
import { Composer } from "./components/Composer";
import { DebateFeed } from "./components/DebateFeed";
import { DebriefPanel } from "./components/DebriefPanel";
import { DecisionBoard } from "./components/DecisionBoard";
import { Setup } from "./components/Setup";
import { useMeeting } from "./useMeeting";

const PATH = /^\/m\/([A-Za-z0-9_-]{6,64})\/?$/;

function meetingIdFromPath(): string | null {
  return location.pathname.match(PATH)?.[1] ?? null;
}

function newMeetingId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

export function App() {
  const [meetingId, setMeetingId] = useState(() => meetingIdFromPath() ?? newMeetingId());

  useEffect(() => {
    if (meetingIdFromPath() !== meetingId) history.replaceState(null, "", `/m/${meetingId}`);
    const onPop = () => {
      const id = meetingIdFromPath();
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
  const { state, messages, revealQueue, connected, actionError, actions } = useMeeting(meetingId);
  const error = actionError ?? state.error;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo" aria-hidden>◆</span> ArchArena
        </div>
        {state.title && <div className="meeting-title">{state.title}</div>}
        <div className="topbar-right">
          {state.phase !== "setup" && <span className={`phase phase-${state.phase}`}>{PHASE_LABEL[state.phase]}</span>}
          <span className={`conn ${connected ? "on" : "off"}`} title={connected ? "Connected" : "Reconnecting"} />
          <button className="ghost" onClick={onNewMeeting}>
            New meeting
          </button>
        </div>
      </header>

      {error && (
        <div className="banner" role="alert">
          {error}
        </div>
      )}

      {state.phase === "setup" ? (
        <Setup preparing={state.preparing} onStart={actions.start} />
      ) : (
        <div className="layout">
          <main className="main">
            {state.phase === "debrief" ? (
              <DebriefPanel state={state} messages={messages} />
            ) : (
              <>
                <DebateFeed
                  messages={messages}
                  revealQueue={revealQueue}
                  speakingNow={state.speakingNow}
                  onRevealDone={actions.revealDone}
                />
                <Composer
                  phase={state.phase}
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
    </div>
  );
}
