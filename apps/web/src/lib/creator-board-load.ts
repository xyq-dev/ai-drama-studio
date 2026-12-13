import type { SpeechBinding, SpeechPlanView, SpeechTakesPage } from "@ai-drama/contracts";
import { ApiError, StudioClient } from "./studio-client";
import { createSpeechClient, type SpeechClient } from "./speech-api";
import { loadBoard, type CreatorBoard } from "./creator-board";

function missing(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 404 || error.code === "NOT_FOUND");
}

/** Loads one work for the shot board. Speech and image gaps stay on the shot instead of failing the script. */
export function loadCreatorBoard(projectId: string, studio = new StudioClient(), speech: SpeechClient = createSpeechClient()): Promise<CreatorBoard> {
  return loadBoard({
    project: () => studio.get<{ title?: string }>(`/projects/${projectId}`),
    episodes: () => studio.get(`/projects/${projectId}/episodes`),
    scenes: (episodeId, cursor) => studio.get(`/projects/${projectId}/episodes/${episodeId}/scenes${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),
    shots: (episodeId, sceneId, cursor) => studio.get(`/projects/${projectId}/episodes/${episodeId}/scenes/${sceneId}/shots?view=storyboard${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`),
    capabilities: async () => {
      try {
        return await speech.capabilities(projectId);
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    bindings: async () => {
      try {
        const page = await speech.bindings(projectId);
        return page.items;
      } catch (error) {
        if (missing(error)) return [] as SpeechBinding[];
        throw error;
      }
    },
    plan: async (shotRevisionId) => {
      try {
        return await speech.plan(shotRevisionId);
      } catch (error) {
        if (missing(error)) return null as SpeechPlanView | null;
        throw error;
      }
    },
    takes: async (planRevisionId) => {
      try {
        return await speech.takes(planRevisionId);
      } catch (error) {
        if (missing(error)) return null as SpeechTakesPage | null;
        throw error;
      }
    },
  });
}
