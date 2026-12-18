import {
  filmMediaObjectSchema, filmShotPlanSchema, type FilmArtifact, type FilmMediaShotView, type FilmMediaView,
  type FilmProductionRun, type FilmShot,
} from "@ai-drama/contracts";
import { filmRunPath } from "./film-production-client";
import { readFilmScreenplay } from "./film-screenplay-edit";

const approved = (a: FilmArtifact) => ["policy_accepted", "human_approved"].includes(a.acceptance);
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
function records(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter(record) : [];
}

export function artifactUrl(run: FilmProductionRun, artifactId: string) {
  return `/api/v1${filmRunPath(run.projectId, run.id)}/media/${encodeURIComponent(artifactId)}/content`;
}

export function checkedSource(run: FilmProductionRun, media: { artifactId: string; contentUrl: string } | null | undefined) {
  return media?.artifactId && media.contentUrl === artifactUrl(run, media.artifactId) ? media.contentUrl : undefined;
}

export function workbenchSources(run: FilmProductionRun) {
  const current = run.artifacts.filter(a => a.runId === run.id && a.current && !a.stale && (approved(a) || a.adoption?.mode === "configuration-lock"));
  const byId = new Map(current.map(a => [a.id, a]));
  const eligible = run.artifacts.filter(a => a.runId === run.id && !a.current && !a.stale
    && a.validation.status === "passed" && a.validation.checks.length && a.validation.checks.every(check => check.passed)
    && new Set(a.dependencies.map(d => d.artifactId)).size === a.dependencies.length
    && a.dependencies.every(d => byId.get(d.artifactId)?.contentHash === d.contentHash))
    .sort((a, b) => b.revisionNo - a.revisionNo);
  const candidates = eligible.filter(a => !a.adoption && a.generation === run.generation && ["generated", "validated"].includes(a.acceptance));
  const replayable = run.input.policy.autoVideo && (run.state === "PREVIEW_READY" ||
    run.currentStage === "postprocess" && ["PAUSED", "NEEDS_ATTENTION"].includes(run.state))
    ? eligible.filter(a => a.kind === "speech" && a.stage === "postprocess" && a.source === "generated"
      && a.adoption?.contentHash === a.contentHash && approved(a)
      && current.some(c => c.key === a.key && c.contentHash !== a.contentHash && c.dependencies.length === a.dependencies.length
        && a.dependencies.every(d => c.dependencies.some(ref => ref.artifactId === d.artifactId && ref.contentHash === d.contentHash)))) : [];
  const media = current.find(a => a.kind === "configuration")?.content.media;
  const voices = records(record(media) && record(media.tts) && media.tts.voices).flatMap(v =>
    typeof v.voiceId === "string" && typeof v.name === "string" ? [{ voiceId: v.voiceId, name: v.name }] : []);
  const assets = records(current.find(a => a.kind === "asset_catalog")?.content.assets);
  const characters = records(current.find(a => a.kind === "characters")?.content.characters).flatMap(c => {
    if (typeof c.id !== "string" || typeof c.name !== "string") return [];
    const asset = assets.find(asset => asset.characterId === c.id && asset.kind === "character");
    const avatar = asset && current.find(a => a.key === `asset_image:${asset.assetId}`);
    return [{ id: c.id, name: c.name, style: typeof c.speechStyle === "string" ? c.speechStyle : "",
      image: avatar ? artifactUrl(run, avatar.id) : undefined,
      bio: [c.background, c.goal].filter(t => typeof t === "string").join(" · ") }];
  });
  const scripts = current.filter(a => a.kind === "screenplay").flatMap(artifact => {
    const content = readFilmScreenplay(artifact.content);
    return content ? [{ artifact, content }] : [];
  });
  const plans = current.filter(a => a.kind === "shot_plan").flatMap(artifact => {
    const content = filmShotPlanSchema.safeParse(artifact.content);
    return content.success ? [{ artifact, shots: content.data.shots }] : [];
  });
  const speech = [...current, ...candidates, ...replayable].filter(a => a.kind === "speech").flatMap(artifact => {
    const result = filmMediaObjectSchema.safeParse(artifact.content.object);
    return result.success && result.data.mimeType === "audio/wav"
      ? [{ artifact, url: artifactUrl(run, artifact.id), durationMs: result.data.durationMs }] : [];
  });
  return { current, candidates, replayable, byId, voices, characters, scripts, plans, speech };
}

export type WorkbenchSources = ReturnType<typeof workbenchSources>;

export function lineTakes(sources: WorkbenchSources, shot: FilmShot, line: FilmShot["dialogue"][number]) {
  return sources.speech.filter(({ artifact: a }) => a.key === `speech:${line.lineId}` && a.content.shotId === shot.shotId
    && a.content.lineId === line.lineId && a.content.characterId === line.characterId && a.content.text === line.text);
}

export function episodeCuts(shots: FilmMediaShotView[], episodeNo: number) {
  let offset = 0;
  return shots.filter(item => item.shot.episodeNo === episodeNo).map(item => {
    const startMs = offset;
    offset += item.video && item.video.endMs > item.video.startMs ? item.video.endMs - item.video.startMs : item.shot.durationMs;
    return { item, startMs, endMs: offset };
  });
}

export function episodeDelivery(run: FilmProductionRun, sources: WorkbenchSources, media: FilmMediaView | null, episodeNo: number) {
  if (!media || media.runVersion !== run.rowVersion || media.runState !== run.state) return null;
  const file = media.deliveries.find(item => item.episodeNo === episodeNo);
  const artifact = file && sources.byId.get(file.artifactId);
  const object = filmMediaObjectSchema.safeParse(artifact?.content.object);
  if (!file || !checkedSource(run, file) || !artifact || artifact.kind !== "delivery" || artifact.content.episodeNo !== episodeNo
    || !object.success || object.data.mimeType !== "video/mp4" || object.data.checksumSha256 !== file.object.checksumSha256) return null;
  const cues = records(artifact.content.subtitleCues).flatMap(cue =>
    typeof cue.lineId === "string" && typeof cue.startMs === "number" && typeof cue.endMs === "number"
      && cue.startMs >= 0 && cue.startMs < cue.endMs ? [{ lineId: cue.lineId, startMs: cue.startMs, endMs: cue.endMs }] : []);
  const status = record(artifact.content.quality) ? artifact.content.quality.status : undefined;
  return { ...file, object: object.data, artifact, cues, quality: { ...file.quality, status: status === file.quality?.status ? status : "UNKNOWN" } };
}

export type EpisodeDelivery = NonNullable<ReturnType<typeof episodeDelivery>>;

export const padded = (n: number) => String(n).padStart(2, "0");
export function clock(ms: number) {
  return `${padded(Math.floor(ms / 60000))}:${padded(Math.floor(ms / 1000) % 60)}`;
}

/** A new silent cut takes time from its neighbour. Reuse shot identities and every spoken line. */
export function reviseShots(shots: FilmShot[], source: FilmShot, changed: FilmShot, add: boolean, balanceId?: string) {
  return shots.flatMap(shot => {
    if (shot.shotId === source.shotId) return add
      ? [{ ...shot, durationMs: shot.durationMs - changed.durationMs }, { ...changed, shotNo: shot.shotNo + 1, dialogue: [] }]
      : [changed];
    if (!add && shot.shotId === balanceId) return [{ ...shot, durationMs: shot.durationMs + source.durationMs - changed.durationMs }];
    return [add && shot.shotNo > source.shotNo ? { ...shot, shotNo: shot.shotNo + 1 } : shot];
  });
}
