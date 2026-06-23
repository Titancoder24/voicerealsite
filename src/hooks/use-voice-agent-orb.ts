"use client";

import { useCallback, useRef, useState } from "react";
import type { AgentState } from "@/components/ui/orb";

function sampleAnalyserVolume(analyser: AnalyserNode): number {
  const data = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(data);
  let sum = 0;
  for (let i = 0; i < data.length; i++) sum += data[i];
  return sum / data.length / 255;
}

export function useVoiceAgentOrb() {
  const [agentState, setAgentState] = useState<AgentState>(null);
  const inputVolumeRef = useRef(0);
  const outputVolumeRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const currentAudioRef = useRef<HTMLAudioElement | null>(null);

  const stopRaf = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const startMicVolumeLoop = useCallback(
    (stream: MediaStream, analyser: AnalyserNode) => {
      micStreamRef.current = stream;
      setAgentState("listening");
      const tick = () => {
        inputVolumeRef.current = sampleAnalyserVolume(analyser);
        rafRef.current = requestAnimationFrame(tick);
      };
      stopRaf();
      tick();
    },
    [stopRaf]
  );

  const stopMicVolumeLoop = useCallback(() => {
    stopRaf();
    inputVolumeRef.current = 0;
    micStreamRef.current = null;
  }, [stopRaf]);

  const createMicAnalyser = useCallback(async (stream: MediaStream) => {
    const ctx = audioContextRef.current ?? new AudioContext();
    audioContextRef.current = ctx;
    if (ctx.state === "suspended") await ctx.resume();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    const source = ctx.createMediaStreamSource(stream);
    source.connect(analyser);
    return analyser;
  }, []);

  const playAudioBlob = useCallback(
    async (blob: Blob) => {
      if (currentAudioRef.current) {
        currentAudioRef.current.pause();
        currentAudioRef.current = null;
      }

      stopRaf();
      setAgentState("talking");
      outputVolumeRef.current = 0.3;

      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      currentAudioRef.current = audio;

      const ctx = audioContextRef.current ?? new AudioContext();
      audioContextRef.current = ctx;
      if (ctx.state === "suspended") await ctx.resume();

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      const source = ctx.createMediaElementSource(audio);
      source.connect(analyser);
      analyser.connect(ctx.destination);

      const tick = () => {
        outputVolumeRef.current = sampleAnalyserVolume(analyser);
        rafRef.current = requestAnimationFrame(tick);
      };
      tick();

      try {
        await audio.play();
        await new Promise<void>((resolve, reject) => {
          audio.onended = () => resolve();
          audio.onerror = () => reject(new Error("Audio playback failed"));
        });
      } finally {
        stopRaf();
        outputVolumeRef.current = 0;
        if (currentAudioRef.current === audio) currentAudioRef.current = null;
        URL.revokeObjectURL(url);
        setAgentState(null);
      }
    },
    [stopRaf]
  );

  const setThinking = useCallback(() => {
    stopMicVolumeLoop();
    setAgentState("thinking");
  }, [stopMicVolumeLoop]);

  const reset = useCallback(() => {
    stopMicVolumeLoop();
    setAgentState(null);
  }, [stopMicVolumeLoop]);

  return {
    agentState,
    inputVolumeRef,
    outputVolumeRef,
    createMicAnalyser,
    startMicVolumeLoop,
    stopMicVolumeLoop,
    playAudioBlob,
    setThinking,
    reset,
  };
}
