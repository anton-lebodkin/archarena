import { useAgent } from "agents/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MeetingRoomAgent } from "../agent";
import { INITIAL_PUBLIC_STATE, type PublicMeetingState, type PublicMessage, type ServerEvent } from "../schemas";

/**
 * Connects to one meeting's agent. Keeps the synced public state, the message
 * list (history plus live turns), and a queue of live turns that the feed
 * reveals one at a time with a typing animation.
 */
export function useMeeting(meetingId: string) {
  const [state, setState] = useState<PublicMeetingState>(INITIAL_PUBLIC_STATE);
  const [messages, setMessages] = useState<PublicMessage[]>([]);
  const [revealQueue, setRevealQueue] = useState<string[]>([]);
  const [connected, setConnected] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const historyLoaded = useRef(false);

  const merge = useCallback((incoming: PublicMessage[]) => {
    setMessages((prev) => {
      const byId = new Map(prev.map((m) => [m.id, m]));
      for (const m of incoming) byId.set(m.id, m);
      return [...byId.values()].sort((a, b) => a.seq - b.seq);
    });
  }, []);

  const agent = useAgent<MeetingRoomAgent, PublicMeetingState>({
    agent: "MeetingRoomAgent",
    name: meetingId,
    onStateUpdate: (s) => setState(s),
    onOpen: () => setConnected(true),
    onClose: () => setConnected(false),
    onMessage: (event: MessageEvent) => {
      let parsed: ServerEvent;
      try {
        parsed = JSON.parse(String(event.data)) as ServerEvent;
      } catch {
        return;
      }
      if (parsed.type === "archarena:turn") {
        merge([parsed.message]);
        // Only turns that arrive live get the typing animation, and never your own.
        if (historyLoaded.current && parsed.message.speaker !== "user") {
          setRevealQueue((q) => [...q, parsed.message.id]);
        }
      }
    },
  });

  // Load the transcript on every (re)connect; live turns are merged by id.
  useEffect(() => {
    if (!connected) return;
    let cancelled = false;
    agent.stub
      .getHistory()
      .then((history) => {
        if (cancelled) return;
        merge(history);
        historyLoaded.current = true;
      })
      .catch((e: unknown) => setActionError(errorText(e)));
    return () => {
      cancelled = true;
    };
  }, [connected, agent, merge]);

  const run = useCallback(async (fn: () => Promise<unknown>) => {
    setActionError(null);
    try {
      await fn();
    } catch (e) {
      setActionError(errorText(e));
    }
  }, []);

  const actions = useMemo(
    () => ({
      start: (topic: string) => run(() => agent.stub.startMeeting(topic)),
      send: (text: string) => {
        setRevealQueue([]); // cutting in shows the current turn in full
        return run(() => agent.stub.sendUserMessage(text));
      },
      continueDebate: () => run(() => agent.stub.continueDebate()),
      interrupt: () => {
        setRevealQueue([]); // show whatever was being typed out in full
        return run(() => agent.stub.interrupt());
      },
      end: () => {
        setRevealQueue([]);
        return run(() => agent.stub.endMeeting());
      },
      revealDone: (id: string) => setRevealQueue((q) => (q[0] === id ? q.slice(1) : q.filter((x) => x !== id))),
    }),
    [agent, run],
  );

  return { state, messages, revealQueue, connected, actionError, actions };
}

function errorText(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.replace(/^Error:\s*/, "");
}
