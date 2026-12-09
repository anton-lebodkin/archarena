import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Voice input through the browser's own speech recognition (the Web Speech
 * API). It costs nothing and needs no server, but not every browser has it:
 * Chrome, Edge and Safari do, Firefox doesn't. Where it's missing the mic
 * button isn't shown. Chrome and Edge send the audio to their speech service.
 */

interface RecognitionResult {
  readonly isFinal: boolean;
  readonly 0: { readonly transcript: string };
}

interface RecognitionEvent {
  readonly results: ArrayLike<RecognitionResult>;
}

interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: RecognitionEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type RecognitionClass = new () => Recognition;

/** The browser's recognizer, under its standard or WebKit name. (globalThis, so this file also loads in unit tests.) */
function recognitionClass(): RecognitionClass | null {
  const g = globalThis as { SpeechRecognition?: RecognitionClass; webkitSpeechRecognition?: RecognitionClass };
  return g.SpeechRecognition ?? g.webkitSpeechRecognition ?? null;
}

/** Everything heard so far in this session: the settled words, then the guess still being revised. */
export function transcriptOf(results: ArrayLike<RecognitionResult>): { final: string; interim: string } {
  let final = "";
  let interim = "";
  for (let i = 0; i < results.length; i++) {
    const r = results[i]!;
    if (r.isFinal) final += r[0].transcript;
    else interim += r[0].transcript;
  }
  return { final: final.trim(), interim: interim.trim() };
}

const ERRORS: Record<string, string> = {
  "not-allowed": "Microphone access is blocked. Allow it in your browser's site settings to dictate.",
  "service-not-allowed": "Microphone access is blocked. Allow it in your browser's site settings to dictate.",
  "audio-capture": "No microphone was found.",
  network: "Voice input needs your browser's speech service, which couldn't be reached.",
  "no-speech": "Didn't catch anything. Try again a little closer to the mic.",
  "language-not-supported": "Your browser can't take dictation in this language.",
};

export function useDictation(onHeard: (heard: { final: string; interim: string }) => void) {
  const [supported] = useState(() => recognitionClass() !== null);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recognition = useRef<Recognition | null>(null);
  const heard = useRef(onHeard);
  heard.current = onHeard;

  const stop = useCallback(() => recognition.current?.stop(), []);

  const start = useCallback(() => {
    const Klass = recognitionClass();
    if (!Klass || recognition.current) return;
    const r = new Klass();
    r.lang = (globalThis as { navigator?: { language?: string } }).navigator?.language || "en-US";
    r.continuous = true;
    r.interimResults = true;
    r.onresult = (e) => heard.current(transcriptOf(e.results));
    r.onerror = (e) => {
      // "aborted" is us stopping it.
      if (e.error !== "aborted") setError(ERRORS[e.error] ?? "Voice input stopped unexpectedly.");
    };
    r.onend = () => {
      recognition.current = null;
      setListening(false);
    };
    recognition.current = r;
    setError(null);
    try {
      r.start();
      setListening(true);
    } catch {
      recognition.current = null;
      setError("Voice input couldn't start.");
    }
  }, []);

  // Leaving the meeting stops the microphone.
  useEffect(() => () => recognition.current?.abort(), []);

  return { supported, listening, error, start, stop, clearError: () => setError(null) };
}
