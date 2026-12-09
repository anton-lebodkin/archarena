import { useAgent } from "agents/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MeetingRoomAgent } from "../agent";
import { INITIAL_PUBLIC_STATE, QuotaStatusSchema, type PublicMeetingState, type PublicMessage, type QuotaStatus } from "../schemas";
import { finishReveal, mergeMessages, newCredits, parseServerEvent, spokenLine, type Notice } from "./feed";

/** How long a toast stays up. */
const NOTICE_MS = 6000;

/**
 * Connects to one meeting's agent. Keeps the synced public state, the message
 * list (history plus live turns), and a queue of live turns that the feed
 * reveals one at a time with a typing animation.
 */
export function useMeeting(meetingId: string) {
  const [state, setState] = useState<PublicMeetingState>(INITIAL_PUBLIC_STATE);
  /** False until the first state sync, so the page doesn't flash the setup screen for a running meeting. */
  const [synced, setSynced] = useState(false);
  const [messages, setMessages] = useState<PublicMessage[]>([]);
  const [revealQueue, setRevealQueue] = useState<string[]>([]);
  const [connected, setConnected] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const [notices, setNotices] = useState<Notice[]>([]);
  /** The latest finished turn or credit, for the screen-reader announcer. */
  const [announcement, setAnnouncement] = useState("");
  const historyLoaded = useRef(false);
  const stateRef = useRef<PublicMeetingState | null>(null);
  const messagesRef = useRef<PublicMessage[]>([]);
  messagesRef.current = messages;

  const merge = useCallback((incoming: PublicMessage[]) => setMessages((prev) => mergeMessages(prev, incoming)), []);

  const pushNotices = useCallback((list: Notice[]) => {
    if (list.length === 0) return;
    setNotices((prev) => [...prev, ...list]);
    setAnnouncement(list.map((n) => n.text).join(". "));
    for (const n of list) setTimeout(() => setNotices((prev) => prev.filter((x) => x.id !== n.id)), NOTICE_MS);
  }, []);

  const agent = useAgent<MeetingRoomAgent, PublicMeetingState>({
    agent: "MeetingRoomAgent",
    name: meetingId,
    onStateUpdate: (s) => {
      // Credits from the judge become toasts, but not the ones already there when the page loaded.
      if (stateRef.current) pushNotices(newCredits(stateRef.current, s));
      stateRef.current = s;
      setState(s);
      setSynced(true);
    },
    onOpen: () => {
      setConnected(true);
      setActionError(null);
    },
    onClose: () => setConnected(false),
    onMessage: (event: MessageEvent) => {
      const parsed = parseServerEvent(event.data);
      if (parsed?.type !== "archarena:turn") return;
      merge([parsed.message]);
      // Only turns that arrive live get the typing animation, and never your own.
      if (historyLoaded.current && parsed.message.speaker !== "user") {
        setRevealQueue((q) => [...q, parsed.message.id]);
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

  /** Runs one action; returns whether it succeeded, so the caller can undo optimistic UI. */
  const run = useCallback(async (fn: () => Promise<unknown>): Promise<boolean> => {
    setActionError(null);
    try {
      await fn();
      return true;
    } catch (e) {
      setActionError(errorText(e));
      return false;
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
      hint: () => run(() => agent.stub.requestHint()),
      interrupt: () => {
        setRevealQueue([]); // show whatever was being typed out in full
        return run(() => agent.stub.interrupt());
      },
      end: () => {
        setRevealQueue([]);
        return run(() => agent.stub.endMeeting());
      },
      revealDone: (id: string) => {
        setRevealQueue((q) => finishReveal(q, id));
        const m = messagesRef.current.find((x) => x.id === id);
        if (m) setAnnouncement(spokenLine(m));
      },
    }),
    [agent, run],
  );

  // An action's error wins; the meeting's own error shows until it is dismissed or replaced.
  const serverError = state.error && state.error !== dismissedError ? state.error : null;
  const error = actionError ?? serverError;
  const dismissError = useCallback(() => {
    setActionError(null);
    setDismissedError(state.error);
  }, [state.error]);

  return { state, synced, messages, revealQueue, connected, error, dismissError, notices, announcement, actions };
}

/** Today's app-wide meeting allowance. Refreshed on demand (after starting or finishing a meeting). */
export function useQuota() {
  const [quota, setQuota] = useState<QuotaStatus | null>(null);
  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/quota", { cache: "no-store" });
      if (!res.ok) return;
      const parsed = QuotaStatusSchema.safeParse(await res.json());
      if (parsed.success) setQuota(parsed.data);
    } catch {
      // Offline or the endpoint is down: the server still enforces the limit, so just show nothing.
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  return { quota, refresh };
}

function errorText(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.replace(/^Error:\s*/, "");
}
