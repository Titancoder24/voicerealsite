"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@/components/ui/conversation";
import { Input } from "@/components/ui/input";
import { LiveWaveform } from "@/components/ui/live-waveform";
import { Message, MessageContent } from "@/components/ui/message";
import { Orb } from "@/components/ui/orb";
import { Response } from "@/components/ui/response";
import { ShimmeringText } from "@/components/ui/shimmering-text";
import { useContinuousVoiceCapture } from "@/hooks/use-continuous-voice-capture";
import { useElevenLabsConvaiVoice } from "@/hooks/use-elevenlabs-convai-voice";
import { useSamvaadVoice } from "@/hooks/use-samvaad-voice";
import { useSarvamRealtimeVoice } from "@/hooks/use-sarvam-realtime-voice";
import { useWalkthroughRealtimeStt } from "@/hooks/use-walkthrough-realtime-stt";
import { useVoiceAgentOrb } from "@/hooks/use-voice-agent-orb";
import { buildWalkthroughFirstMessage } from "@/lib/walkthrough-voice-greeting";
import {
  isNavigationIntent,
  isResumeIntent,
  isWaitIntent,
  matchSceneLocally,
  parseWaitDurationMs,
  type WalkthroughNavScene,
} from "@/lib/walkthrough-inference/fast-navigation";
import type { WalkthroughAICommand } from "@/lib/walkthrough-player-controller";
import { readJsonResponse } from "@/lib/http-json";
import {
  buyerVoicePreferences,
  type WalkthroughVoicePreferences,
  type WalkthroughVoiceProfile,
} from "@/lib/walkthrough-voice-providers";
import { isSamvaadConfigured } from "@/lib/sarvam-samvaad";
import { isElevenLabsConvaiConfigured } from "@/lib/elevenlabs-convai";
import { Loader2, Mic, MicOff, Send } from "lucide-react";

type ChatMessage = { role: "user" | "assistant"; content: string };

function decodeHeader(res: Response, key: string): string {
  const raw = res.headers.get(key);
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function voiceRequestBody(prefs: WalkthroughVoicePreferences, extra: Record<string, unknown>) {
  return {
    ...extra,
    voiceProfile: prefs.voiceProfile,
    speechLanguageCode: prefs.speechLanguageCode,
    chatLanguageCode: prefs.chatLanguageCode,
  };
}

export function WalkthroughVoiceAgent({
  organizationId,
  propertyId,
  experienceId,
  sessionId,
  propertyName,
  projectName,
  voiceProfile,
  viewerConfig,
  scenes,
  activeSceneId,
  onCommand,
  onTrack,
}: {
  organizationId: string;
  propertyId: string;
  experienceId: string;
  sessionId?: string;
  propertyName: string;
  projectName?: string;
  voiceProfile: WalkthroughVoiceProfile;
  viewerConfig?: Record<string, unknown> | null;
  scenes: WalkthroughNavScene[];
  activeSceneId?: string;
  onCommand: (cmd: WalkthroughAICommand) => void;
  onTrack?: (eventType: string, payload?: Record<string, unknown>) => void;
}) {
  const [prefs, setPrefs] = useState<WalkthroughVoicePreferences>(() =>
    buyerVoicePreferences(voiceProfile, experienceId, viewerConfig),
  );
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  useEffect(() => {
    setPrefs(buyerVoicePreferences(voiceProfile, experienceId, viewerConfig));
  }, [voiceProfile, experienceId, viewerConfig]);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [processing, setProcessing] = useState(false);
  const [micEnabled, setMicEnabled] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const [greeted, setGreeted] = useState(false);
  const [listening, setListening] = useState(false);
  const [liveTranscript, setLiveTranscript] = useState("");

  const agentSpeakingRef = useRef(false);
  const greetStartedRef = useRef(false);
  const convaiGreetingPlayedRef = useRef(false);
  const convaiDuplexRef = useRef(false);
  const pendingUtteranceRef = useRef<string | null>(null);
  const lastVoiceErrorRef = useRef({ message: "", at: 0 });
  const activeSceneRef = useRef(activeSceneId);
  const scenesRef = useRef(scenes);
  activeSceneRef.current = activeSceneId;
  scenesRef.current = scenes;

  const {
    agentState,
    inputVolumeRef,
    outputVolumeRef,
    playAudioBlob,
    setThinking,
    reset,
  } = useVoiceAgentOrb();

  const orbColors: [string, string] =
    voiceProfile === "indian-languages" ? ["#f97316", "#fdba74"] : ["#6366f1", "#a5b4fc"];

  const applyCommand = useCallback(
    (commandRaw: WalkthroughAICommand | string | undefined) => {
      if (!commandRaw || typeof commandRaw === "string") return;
      if (commandRaw.command && commandRaw.command !== "NONE") {
        onCommand(commandRaw);
        onTrack?.("ai_navigation_command", { command: commandRaw.command });
      }
    },
    [onCommand, onTrack],
  );

  const reportVoiceError = useCallback(
    (message: string, eventType: string) => {
      const trimmed = message.trim();
      if (!trimmed || trimmed.includes("not-allowed")) return;

      const now = Date.now();
      if (
        lastVoiceErrorRef.current.message === trimmed
        && now - lastVoiceErrorRef.current.at < 12_000
      ) {
        return;
      }
      lastVoiceErrorRef.current = { message: trimmed, at: now };

      setMessages((m) => [...m, { role: "assistant", content: trimmed }]);
      onTrack?.(eventType, { message: trimmed });
    },
    [onTrack],
  );

  const speakOnly = useCallback(
    async (text: string) => {
      if (convaiDuplexRef.current) return;
      agentSpeakingRef.current = true;
      setThinking();
      try {
        const res = await fetch("/api/walkthrough/voice", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            voiceRequestBody(prefsRef.current, {
              organizationId,
              propertyId,
              experienceId,
              speakOnly: true,
              text,
            }),
          ),
        });
        if (!res.ok) return;
        const blob = await res.blob();
        await playAudioBlob(blob);
      } catch {
        reset();
      } finally {
        agentSpeakingRef.current = false;
        reset();
      }
    },
    [organizationId, propertyId, experienceId, playAudioBlob, reset, setThinking],
  );

  const playVoiceResponse = useCallback(
    async (res: Response, appendAssistant = true) => {
      if (!res.ok) {
        const data = await readJsonResponse<{ error?: string }>(res).catch(() => ({}));
        throw new Error(data.error ?? "Voice request failed");
      }
      const answer = decodeHeader(res, "X-AI-Answer");
      const commandRaw = decodeHeader(res, "X-AI-Command");
      const transcript = decodeHeader(res, "X-AI-Transcript");
      const fastPath = res.headers.get("X-AI-Fast-Path") === "1";

      if (transcript) {
        setMessages((m) => [...m, { role: "user", content: transcript }]);
      }

      if (answer && appendAssistant) {
        setMessages((m) => [...m, { role: "assistant", content: answer }]);
      }

      if (commandRaw) {
        try {
          applyCommand(JSON.parse(commandRaw) as WalkthroughAICommand);
        } catch {
          // ignore
        }
      }

      if (fastPath) onTrack?.("ai_fast_path", {});

      if (convaiDuplexRef.current) {
        return answer;
      }

      agentSpeakingRef.current = true;
      const blob = await res.blob();
      await playAudioBlob(blob);
      agentSpeakingRef.current = false;

      return answer;
    },
    [applyCommand, onTrack, playAudioBlob],
  );

  const sendUserTextRef = useRef<(text: string) => boolean>(() => false);
  const lastUtteranceRef = useRef({ text: "", at: 0 });

  const tryLocalFastPath = useCallback(
    (text: string): boolean => {
      const trimmed = text.trim();
      if (!trimmed) return false;

      if (isWaitIntent(trimmed)) {
        const durationMs = parseWaitDurationMs(trimmed) ?? 120_000;
        const ack = "I'll pause the tour. Say resume when you're ready, or tell me which room to show.";
        setMessages((m) => [...m, { role: "user", content: trimmed }, { role: "assistant", content: ack }]);
        applyCommand({ command: "PAUSE_AUTOPLAY", durationMs });
        if (!convaiDuplexRef.current) void speakOnly(ack);
        onTrack?.("ai_local_fast_path", { intent: "pause" });
        return true;
      }

      if (isResumeIntent(trimmed)) {
        const ack = "Continuing your property tour.";
        setMessages((m) => [...m, { role: "user", content: trimmed }, { role: "assistant", content: ack }]);
        applyCommand({ command: "RESUME_AUTOPLAY" });
        if (!convaiDuplexRef.current) void speakOnly(ack);
        onTrack?.("ai_local_fast_path", { intent: "resume" });
        return true;
      }

      if (isNavigationIntent(trimmed)) {
        const match = matchSceneLocally(trimmed, scenesRef.current);
        if (match) {
          const ack = `Taking you to ${match.label}.`;
          setMessages((m) => [...m, { role: "user", content: trimmed }, { role: "assistant", content: ack }]);
          applyCommand({ command: "JUMP_TO_SCENE", sceneId: match.sceneId });
          if (!convaiDuplexRef.current) void speakOnly(ack);
          onTrack?.("ai_local_fast_path", { intent: "navigate", sceneId: match.sceneId });
          return true;
        }
      }

      return false;
    },
    [applyCommand, onTrack, speakOnly],
  );

  const processServerAudio = useCallback(
    async (blob: Blob) => {
      setProcessing(true);
      setThinking();
      try {
        const form = new FormData();
        form.append("audio", blob, "question.webm");
        form.append("organizationId", organizationId);
        form.append("propertyId", propertyId);
        form.append("experienceId", experienceId);
        if (sessionId) form.append("sessionId", sessionId);
        if (activeSceneRef.current) form.append("activeSceneId", activeSceneRef.current);
        form.append("voiceProfile", prefsRef.current.voiceProfile);
        form.append("speechLanguageCode", prefsRef.current.speechLanguageCode);
        form.append("chatLanguageCode", prefsRef.current.chatLanguageCode);
        const res = await fetch("/api/walkthrough/voice", { method: "POST", body: form });
        await playVoiceResponse(res);
        onTrack?.("ai_voice_response", {});
      } catch (e) {
        reset();
        const msg = e instanceof Error ? e.message : "Voice input failed";
        setMessages((m) => [...m, { role: "assistant", content: msg }]);
      } finally {
        setProcessing(false);
        reset();
      }
    },
    [
      organizationId,
      propertyId,
      experienceId,
      sessionId,
      playVoiceResponse,
      reset,
      setThinking,
      onTrack,
    ],
  );

  const handleUserText = useCallback(
    async (text: string) => {
      if (!text.trim() || processing) return;
      const trimmed = text.trim();
      setExpanded(true);

      if (tryLocalFastPath(trimmed)) return;

      if (
        voiceProfile === "global-voice"
        && isElevenLabsConvaiConfigured(viewerConfig)
        && sendUserTextRef.current(trimmed)
      ) {
        setMessages((m) => [...m, { role: "user", content: trimmed }]);
        setInput("");
        setElevenLabsOrbState("thinking");
        onTrack?.("ai_elevenlabs_user_transcript", { source: "text" });
        return;
      }

      if (
        voiceProfile === "global-voice"
        && isElevenLabsConvaiConfigured(viewerConfig)
      ) {
        pendingUtteranceRef.current = trimmed;
        setMessages((m) => [...m, { role: "user", content: trimmed }]);
        setInput("");
        return;
      }

      setMessages((m) => [...m, { role: "user", content: trimmed }]);
      setInput("");
      setProcessing(true);
      setThinking();
      try {
        const res = await fetch("/api/walkthrough/voice", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            voiceRequestBody(prefsRef.current, {
              organizationId,
              propertyId,
              experienceId,
              sessionId,
              activeSceneId: activeSceneRef.current,
              query: trimmed,
            }),
          ),
        });
        await playVoiceResponse(res);
        onTrack?.("ai_text_query", { query: trimmed });
      } catch (e) {
        reset();
        const msg = e instanceof Error ? e.message : "Request failed";
        setMessages((m) => [...m, { role: "assistant", content: msg }]);
      } finally {
        setProcessing(false);
        reset();
      }
    },
    [
      processing,
      tryLocalFastPath,
      voiceProfile,
      viewerConfig,
      organizationId,
      propertyId,
      experienceId,
      sessionId,
      playVoiceResponse,
      reset,
      setThinking,
      onTrack,
    ],
  );

  const runGreeting = useCallback(async () => {
    if (greetStartedRef.current) return;
    greetStartedRef.current = true;
    setExpanded(true);
    setProcessing(true);
    setThinking();
    try {
      const res = await fetch("/api/walkthrough/voice", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          voiceRequestBody(prefsRef.current, {
            organizationId,
            propertyId,
            experienceId,
            sessionId,
            greeting: true,
            propertyName,
            projectName,
          }),
        ),
      });
      const answer = await playVoiceResponse(res);
      if (answer) setGreeted(true);
      onTrack?.("ai_greeting_played", {});
    } catch {
      reset();
      const fallback = buildWalkthroughFirstMessage(
        propertyName,
        projectName,
        prefsRef.current.speechLanguageCode,
      );
      setMessages((m) => [...m, { role: "assistant", content: fallback }]);
      void speakOnly(fallback);
      setGreeted(true);
    } finally {
      setProcessing(false);
      reset();
    }
  }, [
    organizationId,
    propertyId,
    experienceId,
    sessionId,
    propertyName,
    projectName,
    playVoiceResponse,
    reset,
    setThinking,
    speakOnly,
    onTrack,
  ]);

  const useSamvaad =
    voiceProfile === "indian-languages" && isSamvaadConfigured(viewerConfig);
  const useSarvamRealtime = voiceProfile === "indian-languages" && !useSamvaad;
  const useElevenLabsConvai =
    voiceProfile === "global-voice" && isElevenLabsConvaiConfigured(viewerConfig);
  /** ConvAI agent uses Scribe realtime ASR server-side; browser Scribe only when ConvAI is off. */
  const useGlobalElevenLabsStt =
    voiceProfile === "global-voice" && micEnabled && !useElevenLabsConvai;

  const [samvaadOrbState, setSamvaadOrbState] = useState<typeof agentState>(null);
  const [samvaadConnected, setSamvaadConnected] = useState(false);
  const [elevenLabsOrbState, setElevenLabsOrbState] = useState<typeof agentState>(null);
  const [elevenLabsConnected, setElevenLabsConnected] = useState(false);
  const samvaadOrbStateRef = useRef(samvaadOrbState);
  samvaadOrbStateRef.current = samvaadOrbState;
  const elevenLabsOrbStateRef = useRef(elevenLabsOrbState);
  elevenLabsOrbStateRef.current = elevenLabsOrbState;

  const processCommittedUtterance = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || processing) return;
      if (!useElevenLabsConvai && agentSpeakingRef.current) return;

      const now = Date.now();
      if (
        lastUtteranceRef.current.text === trimmed
        && now - lastUtteranceRef.current.at < 4000
      ) {
        return;
      }
      lastUtteranceRef.current = { text: trimmed, at: now };
      setLiveTranscript("");

      if (tryLocalFastPath(trimmed)) return;

      if (useElevenLabsConvai && !elevenLabsConnected) {
        pendingUtteranceRef.current = trimmed;
        setMessages((m) => [...m, { role: "user", content: trimmed }]);
        onTrack?.("ai_elevenlabs_utterance_queued", {});
        return;
      }

      if (useElevenLabsConvai && sendUserTextRef.current(trimmed)) {
        setMessages((m) => [...m, { role: "user", content: trimmed }]);
        setElevenLabsOrbState("thinking");
        onTrack?.("ai_elevenlabs_user_transcript", { source: "scribe" });
        return;
      }

      if (useElevenLabsConvai) return;

      void handleUserText(trimmed);
    },
    [
      processing,
      tryLocalFastPath,
      useElevenLabsConvai,
      elevenLabsConnected,
      handleUserText,
      onTrack,
    ],
  );

  useWalkthroughRealtimeStt({
    enabled: useGlobalElevenLabsStt,
    languageCode: prefs.speechLanguageCode,
    organizationId,
    onCommitted: processCommittedUtterance,
    onPartial: setLiveTranscript,
    onListeningChange: setListening,
    onError: (message) => reportVoiceError(message, "ai_stt_error"),
  });

  const capturePaused =
    useElevenLabsConvai
      ? elevenLabsOrbState === "talking"
      : useSamvaad
        ? samvaadOrbState === "talking"
        : processing ||
          agentState === "talking" ||
          agentState === "thinking" ||
          samvaadOrbState === "talking" ||
          elevenLabsOrbState === "talking" ||
          elevenLabsOrbState === "thinking";

  useSamvaadVoice({
    enabled: useSamvaad && micEnabled,
    paused: capturePaused,
    context: {
      organizationId,
      propertyId,
      experienceId,
      sessionId,
      propertyName,
      projectName,
      activeSceneId: activeSceneRef.current,
      viewerConfig,
      prefs,
    },
    onUserTranscript: (text) => {
      if (tryLocalFastPath(text)) return;
      setMessages((m) => [...m, { role: "user", content: text }]);
      onTrack?.("ai_samvaad_user_transcript", {});
    },
    onBotTranscript: (text) => {
      setMessages((m) => [...m, { role: "assistant", content: text }]);
      onTrack?.("ai_samvaad_bot_transcript", {});
    },
    onAgentState: (state) => {
      setSamvaadOrbState(state);
      if (state === "talking") agentSpeakingRef.current = true;
      if (state === "listening" || state === null) agentSpeakingRef.current = false;
    },
    onVolume: (level) => {
      if (samvaadOrbStateRef.current === "talking") {
        outputVolumeRef.current = level;
      } else {
        inputVolumeRef.current = level;
      }
    },
    onConnected: () => {
      setSamvaadConnected(true);
      setGreeted(true);
      setExpanded(true);
      onTrack?.("ai_samvaad_connected", {});
    },
    onError: (message) => reportVoiceError(message, "ai_samvaad_error"),
  });

  const { sendUserText, connected: elevenLabsConvaiConnected } = useElevenLabsConvaiVoice({
    enabled: useElevenLabsConvai && micEnabled,
    paused: capturePaused,
    muteInput: false,
    context: {
      organizationId,
      propertyId,
      experienceId,
      sessionId,
      propertyName,
      projectName,
      activeSceneId: activeSceneRef.current,
      viewerConfig,
      prefs,
      scenes: scenesRef.current,
      skipGreeting: convaiGreetingPlayedRef.current,
    },
    onUserTranscript: (text) => {
      setLiveTranscript(text);
      setMessages((m) => {
        const last = m[m.length - 1];
        if (last?.role === "user" && last.content === text) return m;
        return [...m, { role: "user", content: text }];
      });
      onTrack?.("ai_elevenlabs_user_transcript", {});
    },
    onAgentTranscript: (text) => {
      setElevenLabsOrbState("talking");
      setMessages((m) => {
        const last = m[m.length - 1];
        if (last?.role === "assistant") {
          return [...m.slice(0, -1), { role: "assistant", content: text }];
        }
        return [...m, { role: "assistant", content: text }];
      });
      onTrack?.("ai_elevenlabs_agent_transcript", {});
    },
    onAgentState: (state) => {
      setElevenLabsOrbState(state);
      if (state === "talking") agentSpeakingRef.current = true;
      if (state === "listening" || state === null) {
        agentSpeakingRef.current = false;
        setLiveTranscript("");
      }
    },
    onVolume: (level, source) => {
      if (source === "output" || elevenLabsOrbStateRef.current === "talking") {
        outputVolumeRef.current = level;
      } else {
        inputVolumeRef.current = level;
      }
    },
    onConnected: () => {
      convaiGreetingPlayedRef.current = true;
      setElevenLabsConnected(true);
      setGreeted(true);
      setExpanded(true);
      setElevenLabsOrbState("listening");
      onTrack?.("ai_elevenlabs_convai_connected", {});

      const pending = pendingUtteranceRef.current;
      if (pending) {
        pendingUtteranceRef.current = null;
        window.setTimeout(() => {
          if (sendUserTextRef.current(pending)) {
            onTrack?.("ai_elevenlabs_user_transcript", { source: "queued" });
          }
        }, 600);
      }
    },
    onError: (message) => {
      reportVoiceError(message, "ai_elevenlabs_convai_error");
      if (!greeted && !greetStartedRef.current) {
        void runGreeting();
      }
    },
    onCommand: (cmd) => applyCommand(cmd),
    onTrack,
  });

  sendUserTextRef.current = sendUserText;

  useEffect(() => {
    setElevenLabsConnected(elevenLabsConvaiConnected);
    convaiDuplexRef.current = useElevenLabsConvai && elevenLabsConvaiConnected;
  }, [elevenLabsConvaiConnected, useElevenLabsConvai]);

  const processRealtimeUtterance = useCallback(
    async (transcript: string) => {
      if (tryLocalFastPath(transcript)) return;
      setMessages((m) => [...m, { role: "user", content: transcript }]);
      setProcessing(true);
      setThinking();
      try {
        const res = await fetch("/api/walkthrough/voice/realtime/process", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            organizationId,
            propertyId,
            experienceId,
            sessionId,
            activeSceneId: activeSceneRef.current,
            transcript,
            voiceProfile: prefsRef.current.voiceProfile,
            speechLanguageCode: prefsRef.current.speechLanguageCode,
            chatLanguageCode: prefsRef.current.chatLanguageCode,
          }),
        });
        await playVoiceResponse(res);
        onTrack?.("ai_sarvam_realtime_response", {});
      } catch (e) {
        reset();
        const msg = e instanceof Error ? e.message : "Realtime voice failed";
        setMessages((m) => [...m, { role: "assistant", content: msg }]);
      } finally {
        setProcessing(false);
        reset();
      }
    },
    [
      tryLocalFastPath,
      organizationId,
      propertyId,
      experienceId,
      sessionId,
      playVoiceResponse,
      reset,
      setThinking,
      onTrack,
    ],
  );

  useSarvamRealtimeVoice({
    enabled: useSarvamRealtime && micEnabled,
    paused: capturePaused,
    prefs,
    context: {
      organizationId,
      propertyId,
      experienceId,
      sessionId,
      activeSceneId,
      prefs,
    },
    onUtteranceReady: processRealtimeUtterance,
    onListeningChange: setListening,
    onVolume: (level) => {
      inputVolumeRef.current = level * 4;
    },
  });

  useContinuousVoiceCapture({
    enabled:
      !useSarvamRealtime
      && !useElevenLabsConvai
      && !useGlobalElevenLabsStt
      && micEnabled,
    paused: capturePaused,
    onListeningChange: setListening,
    onVolume: (level) => {
      inputVolumeRef.current = level * 4;
    },
    onUtterance: async (blob) => {
      if (agentSpeakingRef.current || processing) return;
      await processServerAudio(blob);
    },
    silenceMs: 650,
    minSpeechMs: 250,
  });

  useEffect(() => {
    if (useSamvaad || useElevenLabsConvai) return;
    const timer = window.setTimeout(() => runGreeting(), 400);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useSamvaad, useElevenLabsConvai]);

  useEffect(() => {
    if (!useElevenLabsConvai || !micEnabled) return;
    if (elevenLabsConvaiConnected) {
      setElevenLabsConnected(true);
      setGreeted(true);
    }
  }, [useElevenLabsConvai, micEnabled, elevenLabsConvaiConnected]);

  const toggleMic = () => {
    setMicEnabled((v) => !v);
    if (!micEnabled) onTrack?.("ai_listening_started", {});
  };

  const displayAgentState =
    useSamvaad || useElevenLabsConvai
      ? (useSamvaad ? samvaadOrbState : elevenLabsOrbState) ?? (processing ? "thinking" : null)
      : processing && agentState === null
        ? "thinking"
        : agentState;

  const statusLabel =
    useElevenLabsConvai && !elevenLabsConnected
      ? "Connecting ElevenLabs voice guide…"
      : useSamvaad && !samvaadConnected
      ? "Connecting Samvaad voice guide…"
      : agentState === "listening" || listening || samvaadOrbState === "listening" || elevenLabsOrbState === "listening"
      ? liveTranscript
        ? `Hearing: ${liveTranscript}`
        : "Listening — speak naturally"
      : agentState === "thinking" || samvaadOrbState === "thinking" || elevenLabsOrbState === "thinking"
        ? "Thinking…"
        : agentState === "talking" || samvaadOrbState === "talking" || elevenLabsOrbState === "talking"
          ? "Speaking…"
          : greeted
            ? micEnabled
              ? useSamvaad
                ? "Samvaad live — speak naturally"
                : useElevenLabsConvai
                  ? "ElevenLabs live — speak to your tour guide"
                  : useSarvamRealtime
                    ? "Sarvam live — speak naturally"
                    : "Mic live — ask or navigate by voice"
              : "Mic paused"
            : "Starting your tour guide…";

  return (
    <div className="wt-voice-agent" aria-label="Property voice guide">
      <div className="wt-voice-agent-inner">
        <button
          type="button"
          className="wt-voice-agent-orb-btn"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          aria-label="Toggle voice guide panel"
        >
          <div className="wt-voice-agent-orb-wrap">
            <Orb
              agentState={displayAgentState}
              volumeMode="manual"
              manualInput={inputVolumeRef.current}
              manualOutput={outputVolumeRef.current}
              inputVolumeRef={inputVolumeRef}
              outputVolumeRef={outputVolumeRef}
              colors={orbColors}
              className="h-full w-full"
            />
          </div>
          <div className="wt-voice-agent-status min-w-0">
            {processing && agentState !== "talking" ? (
              <ShimmeringText text={statusLabel} className="text-sm font-medium text-white" />
            ) : (
              <p className="text-sm font-medium text-white">{statusLabel}</p>
            )}
            {messages.length > 0 && (
              <p className="truncate text-xs text-white/75">
                {messages[messages.length - 1]?.content}
              </p>
            )}
          </div>
        </button>

        {(listening ||
          agentState === "talking" ||
          samvaadOrbState === "listening" ||
          samvaadOrbState === "talking" ||
          elevenLabsOrbState === "listening" ||
          elevenLabsOrbState === "talking") && (
          <div className="wt-voice-agent-wave">
            <LiveWaveform
              active={
                (listening || samvaadOrbState === "listening") &&
                displayAgentState !== "talking"
              }
              processing={displayAgentState === "talking"}
              height={36}
              barColor="rgb(255 255 255 / 0.9)"
              className="w-full"
            />
          </div>
        )}

        {expanded && (
          <div className="wt-voice-agent-panel">
            <Conversation className="h-40">
              <ConversationContent className="flex min-w-0 flex-col gap-1 p-3">
                {messages.map((message, index) => (
                  <Message key={index} from={message.role}>
                    <MessageContent className="max-w-[90%] min-w-0 bg-white/10 text-white">
                      <Response className="w-auto [overflow-wrap:anywhere] whitespace-pre-wrap text-xs">
                        {message.content}
                      </Response>
                    </MessageContent>
                  </Message>
                ))}
                {((processing && !useElevenLabsConvai) ||
                  (useElevenLabsConvai && elevenLabsOrbState === "thinking")) &&
                  agentState !== "talking" &&
                  messages.length > 0 && (
                  <div className="flex items-center gap-2 px-2 text-xs text-white/70">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <ShimmeringText text="Thinking…" />
                  </div>
                )}
              </ConversationContent>
              <ConversationScrollButton />
            </Conversation>

            <div className="flex items-center gap-2 border-t border-white/10 p-3">
              <Input
                placeholder="Ask or say go to kitchen…"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !processing) handleUserText(input);
                }}
                disabled={processing}
                className="min-h-[40px] border-white/20 bg-black/40 text-white placeholder:text-white/50"
              />
              <Button
                type="button"
                size="icon"
                variant="secondary"
                className="min-h-[40px] min-w-[40px] shrink-0"
                disabled={processing || !input.trim()}
                onClick={() => handleUserText(input)}
                aria-label="Send message"
              >
                <Send className="h-4 w-4" />
              </Button>
              <Button
                type="button"
                variant={micEnabled ? "secondary" : "destructive"}
                size="icon"
                className="min-h-[40px] min-w-[40px] shrink-0"
                onClick={toggleMic}
                aria-label={micEnabled ? "Mute microphone" : "Unmute microphone"}
              >
                {micEnabled ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
