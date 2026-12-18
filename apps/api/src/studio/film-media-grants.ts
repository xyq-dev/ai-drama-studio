import type { FilmArtifact, FilmDeferredStage, FilmMediaGrant, FilmProductionOptions, FilmProductionRun } from "@ai-drama/contracts";
import { PersistenceError } from "@ai-drama/database";
import { filmHash } from "@ai-drama/domain";
import { filmFindArtifact } from "@ai-drama/providers";

type Profile = NonNullable<FilmProductionOptions["autoVideo"]>;
export type DeferredVersions = Record<FilmDeferredStage, string>;

/** Preserve the existing full-profile hash. Prices not yet authorized must not invalidate earlier work. */
export function filmProfileVersions(prices: {
  prices: { text: string; vision: string }; visionModels: string[]; amount: string | undefined; maxCalls: number;
  tts: string | null; video: string | null; version: string | null; image: string | null; maximum: string | null;
}) {
  const { tts, video, ...base } = prices;
  return { full: filmHash({ ...base, tts, video }), deferred: {
    tts: filmHash({ ...base, pauseBefore: "tts" }), video: filmHash({ ...base, tts, pauseBefore: "video" }),
  } };
}

function changed(): never {
  throw new PersistenceError("FILM_PROFILE_CHANGED", "自动成片配置已变化，请刷新并重新确认。");
}

export function filmStageProfile(profile?: Profile, versions?: DeferredVersions, pauseBefore?: FilmDeferredStage) {
  if (!pauseBefore) return profile;
  if (!profile || !versions?.[pauseBefore]) return undefined;
  return { ...profile, pauseBefore, configVersion: versions[pauseBefore] };
}

function configuration(run: FilmProductionRun) {
  const config = filmFindArtifact(run, "configuration");
  if (!config || config.kind !== "configuration" || config.contentHash !== filmHash(config.content)) changed();
  return config;
}

export function filmGrantHash(run: FilmProductionRun, grant: Omit<FilmMediaGrant, "hash">) {
  return filmHash({ runId: run.id, inputHash: run.inputHash, configuration: configuration(run).contentHash, grant });
}

/** Check the original authorization plus at most two strictly forward extensions. Never consult this for polling. */
export function assertFilmRunProfile(run: FilmProductionRun, profile?: Profile, versions?: DeferredVersions) {
  let stage = run.initialPauseBefore;
  if (!run.input.policy.autoVideo || !profile || !run.input.policy.autoConfigVersion ||
    run.input.policy.autoConfigVersion !== filmStageProfile(profile, versions, stage)?.configVersion) changed();
  for (const { hash, ...grant } of run.mediaGrants ?? []) {
    if (!stage || (stage === "video" && grant.pauseBefore) || grant.actorId !== run.actorId
      || !!grant.media.tts !== (stage === "tts") || !!grant.media.video !== !grant.pauseBefore
      || hash !== filmGrantHash(run, grant)
      || grant.configVersion !== filmStageProfile(profile, versions, grant.pauseBefore)?.configVersion) changed();
    stage = grant.pauseBefore;
  }
}

/** A deferred lock must refer to this run's immutable configuration, including when only reading an old receipt. */
export function filmMediaLock<T>(run: FilmProductionRun, config: FilmArtifact | undefined, stage: FilmDeferredStage): T | undefined {
  const original = (config?.content.media as Partial<Record<FilmDeferredStage, T>> | undefined)?.[stage];
  const grant = run.mediaGrants?.find(g => g.media[stage]);
  if (!grant) return original;
  const { hash, ...authorization } = grant;
  if (original || grant.actorId !== run.actorId || hash !== filmGrantHash(run, authorization)) changed();
  return grant.media[stage] as T;
}
