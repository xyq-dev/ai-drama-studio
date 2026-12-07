import type { FilmArtifact, FilmProductionRun, FilmScope, FilmStage } from "@ai-drama/contracts";

const PROJECT_WIDE_KIND: Partial<Record<FilmStage, string>> = {
  synopsis: "synopsis", characters: "characters", worldbuilding: "worldbuilding", assets: "asset_catalog",
};

export function filmReworkTarget(run: FilmProductionRun, stage: FilmStage, artifact: FilmArtifact | null): { scope: FilmScope; projectWide: boolean } | null {
  if (!artifact || artifact.stage !== stage) return null;
  const scope = artifact.scope;
  if (scope.episodeNos.length || scope.sceneIds.length || scope.shotIds.length) return { scope, projectWide: false };
  if (artifact.source === "author" || PROJECT_WIDE_KIND[stage] !== artifact.kind) return null;
  const count = run.input.settings.episodeCount;
  if (!Number.isInteger(count) || count < 1 || count > 60) return null;
  // These shared artifacts belong to every episode configured for this run. No scene/shot range is inferred.
  return { scope: { episodeNos: Array.from({ length: count }, (_, index) => index + 1), sceneIds: [], shotIds: [] }, projectWide: true };
}
