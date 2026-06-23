import { VEO_PIPELINE } from "./config";

/** Adaptive poll interval based on elapsed time since generation started. */
export function getAdaptivePollIntervalMs(elapsedMs: number): number {
  const { fast, medium, slow, fastUntilMs, mediumUntilMs } = VEO_PIPELINE.pollIntervalsMs;
  if (elapsedMs < fastUntilMs) return fast;
  if (elapsedMs < mediumUntilMs) return medium;
  return slow;
}

export function estimateRemainingSeconds(params: {
  totalScenes: number;
  completedScenes: number;
  mode: "fast" | "quality";
  concurrency?: number;
}): number {
  const remaining = Math.max(0, params.totalScenes - params.completedScenes);
  if (remaining === 0) return 0;
  const perScene = VEO_PIPELINE.estimatedSecondsPerScene[params.mode];
  const concurrency = params.concurrency ?? VEO_PIPELINE.maxConcurrency;
  return Math.ceil((remaining * perScene) / concurrency);
}
