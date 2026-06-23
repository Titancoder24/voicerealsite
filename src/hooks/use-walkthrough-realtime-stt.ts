"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useChromeSpeechRecognition } from "@/hooks/use-chrome-speech-recognition";
import { useScribe, type CommitStrategy } from "@/hooks/use-scribe";
import { toScribeLanguageCode } from "@/lib/speech-language-codes";
import { readJsonResponse } from "@/lib/http-json";

const SCRIBE_MODEL = "scribe_v2_realtime";
const MAX_CONNECT_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1500;

export function useWalkthroughRealtimeStt({
  enabled,
  commitPaused = false,
  languageCode,
  organizationId,
  onCommitted,
  onPartial,
  onListeningChange,
  onError,
}: {
  enabled: boolean;
  /** When true, ignore committed transcripts (e.g. while agent speaks) without tearing down mic. */
  commitPaused?: boolean;
  languageCode: string;
  organizationId?: string;
  onCommitted: (text: string) => void;
  onPartial?: (text: string) => void;
  onListeningChange?: (listening: boolean) => void;
  onError?: (message: string) => void;
}) {
  const [chromeInterim, setChromeInterim] = useState("");
  const generationRef = useRef(0);
  const scribeConnectedRef = useRef(false);
  const connectingRef = useRef(false);
  const commitPausedRef = useRef(commitPaused);
  commitPausedRef.current = commitPaused;

  const onCommittedRef = useRef(onCommitted);
  onCommittedRef.current = onCommitted;
  const onPartialRef = useRef(onPartial);
  onPartialRef.current = onPartial;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onListeningChangeRef = useRef(onListeningChange);
  onListeningChangeRef.current = onListeningChange;

  const reportError = useCallback((message: string) => {
    onErrorRef.current?.(message);
  }, []);

  const scribe = useScribe({
    modelId: SCRIBE_MODEL,
    microphone: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
    commitStrategy: "vad" as CommitStrategy,
    vadSilenceThresholdSecs: 0.65,
    vadThreshold: 0.4,
    minSpeechDurationMs: 150,
    minSilenceDurationMs: 400,
    onPartialTranscript: (data) => {
      onPartialRef.current?.(data.text);
    },
    onCommittedTranscript: (data) => {
      if (commitPausedRef.current) return;
      const text = data.text.trim();
      if (text) onCommittedRef.current(text);
    },
    onConnect: () => {
      scribeConnectedRef.current = true;
    },
    onDisconnect: () => {
      scribeConnectedRef.current = false;
    },
    onError: (err) => {
      const message = err instanceof Error ? err.message : String(err);
      reportError(message);
    },
    onAuthError: (data) => reportError(data.error),
    onQuotaExceededError: (data) => reportError(data.error),
  });

  const scribeRef = useRef(scribe);
  scribeRef.current = scribe;

  const chrome = useChromeSpeechRecognition({
    enabled,
    paused: false,
    languageCode,
    onInterim: (text) => {
      setChromeInterim(text);
      if (!scribeConnectedRef.current) onPartialRef.current?.(text);
    },
    onFinal: (text) => {
      setChromeInterim("");
      if (!scribeConnectedRef.current && text.trim() && !commitPausedRef.current) {
        onCommittedRef.current(text.trim());
      }
    },
    onError: (message) => {
      if (message !== "not-allowed" && message !== "network") {
        reportError(`Chrome STT: ${message}`);
      }
    },
  });

  const disconnectScribe = useCallback(() => {
    scribeRef.current.disconnect();
    scribeConnectedRef.current = false;
  }, []);

  const connectScribe = useCallback(async () => {
    if (connectingRef.current) return;
    connectingRef.current = true;

    const generation = ++generationRef.current;
    let lastError = "Scribe realtime failed";

    try {
      for (let attempt = 1; attempt <= MAX_CONNECT_ATTEMPTS; attempt += 1) {
        if (generation !== generationRef.current) return;

        try {
          const res = await fetch("/api/walkthrough/elevenlabs/scribe-token", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ organizationId }),
          });
          const data = await readJsonResponse<{ token?: string; error?: string }>(res);
          if (!res.ok || !data.token) {
            throw new Error(data.error ?? "Scribe token unavailable");
          }
          if (generation !== generationRef.current) return;

          scribeRef.current.clearTranscripts();
          await scribeRef.current.connect({
            token: data.token,
            languageCode: toScribeLanguageCode(languageCode),
          });
          return;
        } catch (err) {
          lastError = err instanceof Error ? err.message : "Scribe realtime failed";
          if (attempt < MAX_CONNECT_ATTEMPTS) {
            await new Promise((resolve) => window.setTimeout(resolve, RETRY_DELAY_MS * attempt));
          }
        }
      }

      reportError(lastError);
      disconnectScribe();
    } finally {
      connectingRef.current = false;
    }
  }, [disconnectScribe, languageCode, organizationId, reportError]);

  useEffect(() => {
    if (!enabled) {
      generationRef.current += 1;
      disconnectScribe();
      onListeningChangeRef.current?.(false);
      return;
    }

    void connectScribe();

    return () => {
      generationRef.current += 1;
      disconnectScribe();
    };
  }, [enabled, languageCode, connectScribe, disconnectScribe]);

  const listening =
    enabled && (scribe.isConnected || scribe.isTranscribing || chrome.listening);

  useEffect(() => {
    onListeningChangeRef.current?.(listening);
  }, [listening]);

  const livePartial = scribe.partialTranscript || chromeInterim;

  useEffect(() => {
    if (livePartial) onPartialRef.current?.(livePartial);
  }, [livePartial]);

  return {
    connected: scribe.isConnected,
    listening,
    livePartial,
    chromeAvailable: chrome.available,
    scribeStatus: scribe.status,
    error: scribe.error,
  };
}
