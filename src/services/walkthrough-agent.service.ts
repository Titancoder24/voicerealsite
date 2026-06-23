import type { WalkthroughAICommand } from "@/lib/walkthrough-player-controller";
import {
  isResumeIntent,
  isWaitIntent,
  parseWaitDurationMs,
} from "@/lib/walkthrough-inference/fast-navigation";
import { computeConfidence, shouldFallback } from "@/lib/grounded-ai";
import { ragService } from "./rag.service";
import { vertexAIService } from "./vertex-ai.service";
import { createAdminClient } from "@/lib/supabase/admin";

const FALLBACK =
  "I do not have that exact information in the developer-approved property data. I can connect you with the sales team to confirm it.";

function extractNavigationTarget(query: string): string {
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

function sceneHaystack(scene: {
  title?: string | null;
  room_type?: string | null;
  description?: string | null;
  caption?: string | null;
  ai_context?: string | null;
}): string {
  return [scene.title, scene.room_type, scene.description, scene.caption, scene.ai_context]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function matchesNavigationTarget(target: string, hay: string): boolean {
  if (!target || !hay) return false;
  if (hay.includes(target) || target.includes(hay)) return true;
  const targetWords = target.split(/\s+/).filter((w) => w.length > 2);
  const hayWords = hay.split(/\s+/).filter(Boolean);
  if (targetWords.length === 0) return false;
  const matched = targetWords.filter((w) => hay.includes(w) || hayWords.some((h) => h.includes(w) || w.includes(h)));
  return matched.length >= Math.min(2, targetWords.length) || (targetWords.length === 1 && matched.length === 1);
}

const BUYER_CHAT_SYSTEM = `You are a real estate sales AI agent for a property walkthrough viewer.
Answer ONLY from the provided property context. Never invent prices, areas, possession dates, RERA status, legal approvals, or offers.
If context is insufficient, say you do not have that information and offer to connect the buyer with sales.
Keep answers concise and helpful.`;

export class WalkthroughAgentService {
  async resolveNavigation(
    query: string,
    experienceId: string,
  ): Promise<{ sceneId?: string; annotationId?: string; label?: string } | null> {
    const admin = createAdminClient();
    const targets = [extractNavigationTarget(query), query.trim().toLowerCase()].filter(Boolean);

    const { data: scenes } = await admin
      .from("walkthrough_scenes")
      .select("id, title, room_type, description, caption, ai_context")
      .eq("experience_id", experienceId)
      .order("scene_order");

    for (const target of targets) {
      for (const scene of scenes ?? []) {
        const hay = sceneHaystack(scene);
        if (matchesNavigationTarget(target, hay)) {
          return { sceneId: scene.id, label: scene.title };
        }
      }
    }

    const { data: anns } = await admin
      .from("walkthrough_annotations")
      .select("id, scene_id, title, short_description, description, ai_context")
      .eq("experience_id", experienceId)
      .eq("visibility", "public");

    for (const target of targets) {
      for (const ann of anns ?? []) {
        const hay = [ann.title, ann.short_description, ann.description, ann.ai_context]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (matchesNavigationTarget(target, hay)) {
          return { sceneId: ann.scene_id, annotationId: ann.id, label: ann.title };
        }
      }
    }

    return null;
  }

  async chat(params: {
    organizationId: string;
    propertyId: string;
    experienceId: string;
    query: string;
    activeSceneId?: string;
    sessionId?: string;
  }): Promise<{
    answer: string;
    command: WalkthroughAICommand;
    confidenceScore: number;
    suggestedFollowups: string[];
    fallbackUsed: boolean;
  }> {
    const contexts = await ragService.retrieve({
      organizationId: params.organizationId,
      propertyId: params.propertyId,
      query: params.query,
      sceneId: params.activeSceneId,
    });

    const nav = await this.resolveNavigation(params.query, params.experienceId);
    const fallbackUsed = shouldFallback(contexts, params.query);

    let command: WalkthroughAICommand = { command: "NONE" };
    if (isWaitIntent(params.query)) {
      const durationMs = parseWaitDurationMs(params.query) ?? 120_000;
      command = { command: "PAUSE_AUTOPLAY", durationMs };
    } else if (isResumeIntent(params.query)) {
      command = { command: "RESUME_AUTOPLAY" };
    } else if (/site visit|book|schedule|contact|call/i.test(params.query)) {
      command = { command: "OPEN_LEAD_FORM" };
    } else if (nav?.annotationId && nav.sceneId) {
      command = { command: "HIGHLIGHT_ANNOTATION", annotationId: nav.annotationId, sceneId: nav.sceneId };
    } else if (nav?.sceneId) {
      command = { command: "JUMP_TO_SCENE", sceneId: nav.sceneId };
    } else if (/show.*room|which room|rooms available/i.test(params.query)) {
      command = { command: "SHOW_ROOM_MENU" };
    }

    if (command.command === "PAUSE_AUTOPLAY") {
      return {
        answer: "I'll pause the tour. Take your time — say resume when you're ready, or tell me which room to show.",
        command,
        confidenceScore: 1,
        suggestedFollowups: ["Go to the kitchen", "Resume the tour", "What amenities are included?"],
        fallbackUsed: false,
      };
    }

    if (command.command === "RESUME_AUTOPLAY") {
      return {
        answer: "Continuing your property tour.",
        command,
        confidenceScore: 1,
        suggestedFollowups: ["Show me the living room", "Go to the master bedroom"],
        fallbackUsed: false,
      };
    }

    if (fallbackUsed && !nav && command.command === "NONE") {
      return {
        answer: FALLBACK,
        command,
        confidenceScore: 0,
        suggestedFollowups: ["Show me the living room", "What amenities are available?", "Book a site visit"],
        fallbackUsed: true,
      };
    }

    const contextBlock = contexts
      .map((c) => `[${c.category}] ${c.title}: ${c.content}`)
      .join("\n\n");

    const sceneList = nav?.label ? `Navigation match: ${nav.label}` : "";
    const userContent = `Property context:\n${contextBlock || "No approved context available."}\n\nCurrent scene: ${params.activeSceneId ?? "unknown"}. ${sceneList}\n\nBuyer question: ${params.query}`;

    const answer = await (async () => {
      const messages = [
        { role: "system" as const, content: BUYER_CHAT_SYSTEM },
        { role: "user" as const, content: userContent },
      ];
      return await vertexAIService.chat(messages, { temperature: 0.15, maxOutputTokens: 1024 });
    })();

    const confidence = computeConfidence(contexts, params.query);

    return {
      answer: answer.trim() || FALLBACK,
      command,
      confidenceScore: confidence,
      suggestedFollowups: [
        "Show me the kitchen",
        "Point to the balcony view",
        "What amenities are included?",
        "Book a site visit",
      ],
      fallbackUsed: !answer.trim(),
    };
  }
}

export const walkthroughAgentService = new WalkthroughAgentService();
