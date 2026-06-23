export type WalkthroughNavScene = {
  id: string;
  title: string;
  room_type?: string | null;
};

export function extractNavigationTarget(query: string): string {
  const trimmed = query.trim().toLowerCase();
  const patterns = [
    /(?:^|\b)(?:go to|take me to|show me the|show me|visit the|visit|see the|see|view the|view|open the|open|navigate to|jump to)\s+(?:the\s+)?(.+)$/i,
    /(?:where is|where's)\s+(?:the\s+)?(.+)$/i,
  ];
  for (const pattern of patterns) {
    const match = trimmed.match(pattern);
    if (match?.[1]) return match[1].replace(/[?.!,]+$/, "").trim();
  }
  return trimmed.replace(/[?.!,]+$/, "").trim();
}

function haystack(scene: WalkthroughNavScene): string {
  return [scene.title, scene.room_type].filter(Boolean).join(" ").toLowerCase();
}

function matchesTarget(target: string, hay: string): boolean {
  if (!target || !hay) return false;
  if (hay.includes(target) || target.includes(hay)) return true;
  const targetWords = target.split(/\s+/).filter((w) => w.length > 2);
  if (!targetWords.length) return false;
  const hayWords = hay.split(/\s+/).filter(Boolean);
  const matched = targetWords.filter(
    (w) => hay.includes(w) || hayWords.some((h) => h.includes(w) || w.includes(h)),
  );
  return matched.length >= Math.min(2, targetWords.length) || (targetWords.length === 1 && matched.length === 1);
}

export function matchSceneLocally(
  query: string,
  scenes: WalkthroughNavScene[],
): { sceneId: string; label: string } | null {
  const targets = [extractNavigationTarget(query), query.trim().toLowerCase()].filter(Boolean);
  for (const target of targets) {
    for (const scene of scenes) {
      const hay = haystack(scene);
      if (matchesTarget(target, hay)) {
        return { sceneId: scene.id, label: scene.title };
      }
    }
  }
  return null;
}

export function isNavigationIntent(query: string): boolean {
  return /(?:go to|take me to|show me|visit|see the|view the|open the|where is|where's|navigate to|jump to)/i.test(
    query,
  );
}

export function parseWaitDurationMs(query: string): number | null {
  const minute = query.match(/(\d+)\s*(?:minute|min)/i);
  if (minute) return Math.min(600_000, Number(minute[1]) * 60_000);
  const second = query.match(/(\d+)\s*(?:second|sec)/i);
  if (second) return Math.min(600_000, Number(second[1]) * 1000);
  if (/wait|hold on|pause|stop for a (?:bit|moment)/i.test(query)) return 120_000;
  return null;
}

export function isWaitIntent(query: string): boolean {
  return /wait|hold on|pause the tour|stop for|give me .* (?:minute|min|second)/i.test(query);
}

export function isResumeIntent(query: string): boolean {
  return /resume|continue (?:the )?tour|keep going|play again|start again|unpause/i.test(query);
}
