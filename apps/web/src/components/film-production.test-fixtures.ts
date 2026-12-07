import {
  FILM_MEDIA_SCHEMA, FILM_PACKAGE_SCHEMA, FILM_PRODUCTION_SCHEMA, FILM_SKILL_VERSION, FILM_STAGES, FILM_STAGE_LABELS, FILM_SUPPORTED_ASPECT_RATIOS,
  filmProductionStartSchema,
  type FilmArtifact, type FilmMediaView, type FilmProductionOptions, type FilmProductionRun, type FilmShot, type FilmVideoPrompt,
} from "@ai-drama/contracts";

/** Synthetic acceptance data only; never imported by production routes or components. */
export const filmFixtureId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const FILM_TEST_PROJECT = filmFixtureId(1);
export const FILM_TEST_RUN = filmFixtureId(2);
export const FILM_TEST_DATE = "2026-12-07T02:00:00.000Z";
const hash = (n: number) => String(n).padStart(64, "0");
export function filmFixtureOptions(): FilmProductionOptions {
  return { schema: FILM_PRODUCTION_SCHEMA, enabled: true, storageReady: true, executorReady: true, stages: FILM_STAGES.map((key) => ({ key, label: FILM_STAGE_LABELS[key] })), entryModes: ["idea", "script", "continue", "rework"], supportedAspectRatios: FILM_SUPPORTED_ASPECT_RATIOS, blockers: [], skillVersion: FILM_SKILL_VERSION, videoGenerationEnabled: false };
}
export function filmFixtureArtifact(stage: FilmArtifact["stage"], n: number, body: string): FilmArtifact {
  return { id: filmFixtureId(n), runId: FILM_TEST_RUN, stage, key: `${stage}:1`, kind: stage, scope: { episodeNos: [1], sceneIds: [], shotIds: [] }, revisionNo: 1, generation: 1, adoption: null, content: { body }, contentHash: hash(n), dependencies: [], validation: { status: "passed", checks: [{ code: "structure", passed: true, message: "场次与人物引用完整" }] }, acceptance: "policy_accepted", current: true, stale: false, source: "generated", skillVersion: FILM_SKILL_VERSION, createdAt: FILM_TEST_DATE };
}
export function filmFixtureRun(): FilmProductionRun {
  const artifacts = FILM_STAGES.map((key, index) => filmFixtureArtifact(key, index + 10, key === "screenplay"
    ? "第1集 · 雨夜来信\n\n场01 便利店 · 内景 · 夜\n\n雨水顺着玻璃滑落。林晚整理货架，看见门缝下的一封信。\n\n林晚：这么晚了，会是谁？\n\n她翻过信封。邮戳是明天。\n\n场02 收银台 · 内景 · 夜\n\n陈默伸手按住信封，目光落在门外。\n\n陈默：先别打开。\n\n林晚抬头，门外的伞下站着另一个自己。"
    : `${FILM_STAGE_LABELS[key]}成果\n雨夜，一封来自明天的信打破便利店的平静。保留角色知识边界与当前集的反转。`));
  const script = artifacts.find(artifact => artifact.kind === "screenplay")!;
  script.content = { ...script.content, episodeNo: 1, title: "雨夜来信", scenes: [
    { sceneId: "S01", heading: "场01 便利店 · 内景 · 夜", action: "雨水顺着玻璃滑落。林晚整理货架，看见门缝下的一封信。", ending: "她翻过信封。邮戳是明天。",
      dialogue: [{ lineId: "L01", characterId: "LINWAN", text: "这么晚了，会是谁？" }], sound: "雨声", sourceExcerpt: "", estimatedDurationMs: 30000 },
    { sceneId: "S02", heading: "场02 收银台 · 内景 · 夜", action: "陈默伸手按住信封，目光落在门外。", ending: "林晚抬头，门外的伞下站着另一个自己。",
      dialogue: [{ lineId: "L02", characterId: "CHENMO", text: "先别打开。" }], sound: "便利店门铃", sourceExcerpt: "", estimatedDurationMs: 30000 },
  ] };
  artifacts.find(artifact => artifact.kind === "characters")!.content = { characters: [
    { id: "LINWAN", name: "林晚", goal: "找出信的来历", background: "便利店夜班店员", appearance: "穿深色围裙", speechStyle: "克制", knowledge: ["信封从门缝送入"] },
    { id: "CHENMO", name: "陈默", goal: "阻止林晚打开信", background: "熟悉便利店的常客", appearance: "黑色雨衣", speechStyle: "简短", knowledge: ["信封里的秘密"] },
  ] };
  return { schema: FILM_PRODUCTION_SCHEMA, id: FILM_TEST_RUN, workspaceId: filmFixtureId(3), projectId: FILM_TEST_PROJECT, actorId: filmFixtureId(4), ownerAccountId: filmFixtureId(4),
    input: filmProductionStartSchema.parse({ idea: "雨夜，便利店店员收到一封写着明天日期的信。", policy: { maximumAmount: "10.00", maxCalls: 40 } }), inputHash: hash(2), skillVersion: FILM_SKILL_VERSION,
    state: "WAITING_EXTERNAL_VIDEO", rowVersion: 8, generation: 1, currentStage: null, stages: FILM_STAGES.map((key) => ({ key, label: FILM_STAGE_LABELS[key], state: key === "worldbuilding" ? "skipped" : "complete", artifactIds: artifacts.filter((a) => a.stage === key).map((a) => a.id), revisionRounds: 0 })),
    artifacts, calls: [], callsUsed: 0, blockers: [], createdAt: FILM_TEST_DATE, updatedAt: FILM_TEST_DATE, canceledAt: null, leaseOwner: null, leaseUntil: null, rework: null };
}
export function filmFixtureMedia(run = filmFixtureRun(), ready = true): FilmMediaView {
  const script = run.artifacts.find((a) => a.stage === "screenplay")!;
  const acting = run.artifacts.find((a) => a.stage === "acting")!;
  const planning = run.artifacts.find((a) => a.stage === "cinedance")!;
  const shots: FilmShot[] = [
    { shotId: "S01-SH01", sceneId: "S01", episodeNo: 1, shotNo: 1, title: "雨夜便利店", purpose: "建立夜雨与店内空间", durationMs: 6000, imagePrompt: "夜雨中的便利店，暖光映在湿润玻璃上", action: "林晚整理货架，听见门口一声轻响。", camera: "中景，缓慢向前推", environment: "雨夜，便利店内部", characterIds: ["LINWAN"], dialogue: [] },
    { shotId: "S01-SH02", sceneId: "S01", episodeNo: 1, shotNo: 2, title: "来自明天的信", purpose: "展示关键道具", durationMs: 6000, imagePrompt: "林晚低头拿起门缝下的信封", action: "手指翻转信封，停在明天的邮戳上。", camera: "手部特写，轻微跟随", environment: "便利店门口", characterIds: ["LINWAN"], dialogue: [{ lineId: "L01", characterId: "LINWAN", text: "这么晚了，会是谁？" }] },
    { shotId: "S02-SH01", sceneId: "S02", episodeNo: 1, shotNo: 1, title: "按住信封", purpose: "阻止打开并制造悬念", durationMs: 6000, imagePrompt: "陈默的手按住信封", action: "陈默按住信封，望向玻璃门。", camera: "近景，固定镜头", environment: "收银台", characterIds: ["CHENMO"], dialogue: [{ lineId: "L02", characterId: "CHENMO", text: "先别打开。" }] },
  ];
  const views = shots.map((shot, index) => {
    const frameId = filmFixtureId(100 + index), promptId = filmFixtureId(110 + index);
    const value: FilmVideoPrompt = { shotId: shot.shotId, frameArtifactId: frameId, frameSha256: hash(100 + index), scriptArtifactId: script.id, planningArtifactId: planning.id, actingArtifactId: acting.id, templateVersion: "generic.image-to-video.v1", referenceRole: "first-frame", aspectRatio: "9:16", durationMs: shot.durationMs, audioPolicy: "replace-dialogue", observedImage: "首帧为雨夜便利店内部，暖色灯光与玻璃雨痕清晰，人物朝门口。", continuityEvidence: ["人物服装与本场设定一致", "镜头空间朝向与前镜一致"], conflicts: [], text: `以提供的分镜图作为首帧，保持人物身份、服装与空间关系。${shot.action} ${shot.camera}。动作自然连续，雨水反光保持一致，不添加字幕或对白音频。时长6秒，竖屏9:16。`, inputMode: "verified-image-bytes" };
    return { shot, planningArtifactId: planning.id, scriptArtifactId: script.id,
      frame: ready ? { artifactId: frameId, object: { objectKey: `fixture/${frameId}.png`, checksumSha256: hash(100 + index), byteSize: 1024, mimeType: "image/png" as const, width: 540, height: 960 }, contentUrl: `/api/v1/projects/${run.projectId}/film-runs/${run.id}/media/${frameId}/content`, acceptance: "policy_accepted" } : null,
      prompt: ready ? { artifactId: promptId, value, stale: false, manual: false } : null, video: null, state: ready ? "ready" as const : "waiting_frame" as const };
  });
  return { schema: FILM_MEDIA_SCHEMA, runVersion: run.rowVersion, runState: run.state, shots: views,
    packages: ready ? ["S01", "S02"].map((sceneId, index) => {
      const members = views.filter((item) => item.shot.sceneId === sceneId);
      return { artifactId: filmFixtureId(200 + index), stale: false, downloadUrl: `/api/v1/projects/${run.projectId}/film-runs/${run.id}/packages/${filmFixtureId(200 + index)}/download`,
        manifest: { schema: FILM_PACKAGE_SCHEMA, packageId: filmFixtureId(200 + index), runId: run.id, projectId: run.projectId, runGeneration: 1, createdAt: FILM_TEST_DATE, manifestHash: hash(200 + index), aspectRatio: "9:16" as const, audioPolicy: "replace-dialogue" as const,
          units: [{ unitId: `${sceneId}-UNIT01`, durationMs: members.length * 6000, shots: members.map((item, i) => ({ shotId: item.shot.shotId, shotRevisionId: planning.id, startMs: i * 6000, endMs: (i + 1) * 6000 })) }], dependencies: [{ artifactId: planning.id, contentHash: planning.contentHash }],
          shots: members.map((item) => ({ shot: item.shot, shotRevisionId: planning.id, frameArtifactId: item.frame!.artifactId, frameSha256: item.frame!.object.checksumSha256, promptArtifactId: item.prompt!.artifactId, promptContentHash: hash(110 + index), imageFile: `${item.shot.shotId}.png`, promptFile: `${item.shot.shotId}.txt` })) } };
    }) : [], uploads: [], deliveries: [] };
}
