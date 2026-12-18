import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FilmNotSentError, filmProductionStartSchema, type FilmExecutionRequest, type FilmShot } from "@ai-drama/contracts";
import { filmCallInputHash, filmHash, filmMakeArtifact, newFilmRun } from "@ai-drama/domain";
import {
  ServerRealMediaRuntime, filmObjectKey, filmSha256, type FilmObjectStore, type RealMediaEnvironment,
  type RealMediaHttpRequest, type RealMediaHttpResponse,
} from "@ai-drama/providers";
import { FilmAutoVideo, type FilmAutoVideoDependencies } from "./film-auto-video";

const workspaceId = randomUUID(), projectId = randomUUID(), key = "offline-dashscope-key";
const task = "video_1", uri = "https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/clip.mp4?signature=private";
const budget: RealMediaEnvironment = {
  REAL_MEDIA_ENABLED: "true", REAL_MEDIA_PRICE_VERSION: "fixture-v1", REAL_MEDIA_RECEIPT_KEY: Buffer.alloc(32, 2).toString("base64"),
  DASHSCOPE_MEDIA_API_KEY: key, DASHSCOPE_MEDIA_PRICE_VIDEO_SECOND: "0.12123456", DASHSCOPE_MEDIA_VIDEO_SECONDS: "8",
};
let workDir: string, mp4: Buffer;
beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "film-auto-video-test-"));
  const file = join(workDir, "fixture.mp4");
  await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=720x1280:r=25:d=3",
    "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-pix_fmt", "yuv420p", "-an", file]);
  mp4 = await readFile(file);
});
afterAll(async () => { if (workDir) await rm(workDir, { recursive: true, force: true }); });

function result(status = "SUCCEEDED", taskId = task): RealMediaHttpResponse {
  return { status: 200, headers: {}, bytes: Buffer.from(JSON.stringify({ output: { task_id: taskId, task_status: status, video_url: uri } })) };
}
async function fixture(options: { durationMs?: number; prompt?: string; speechMs?: number; env?: RealMediaEnvironment } = {}) {
  const transport = vi.fn(async (request: RealMediaHttpRequest) => result(request.method === "POST" ? "PENDING" : "SUCCEEDED"));
  const runtimeFactory = (env: RealMediaEnvironment) => new ServerRealMediaRuntime(workspaceId, env, true, transport);
  const mediaRuntime = runtimeFactory({ ...budget, ...options.env });
  const objects = new Map<string, Buffer>();
  const store: FilmObjectStore = {
    async get(k) { return (async function* () { yield objects.get(k)!; })(); },
    async put() { throw new Error("video upload must use a file"); },
    async putFile(file) {
      const data = await readFile(file.path);
      expect(file).toMatchObject({ checksumSha256: filmSha256(data), byteSize: data.length, ifNoneMatch: "*", contentType: "video/mp4" });
      if (objects.has(file.key)) return "exists";
      objects.set(file.key, data);
      return "created";
    },
  };
  const downloadVideo = vi.fn<NonNullable<FilmAutoVideoDependencies["downloadVideo"]>>(async (output, adapter, path) => {
    expect(await adapter.resolveOutput(output)).toEqual({ uri });
    await writeFile(path, mp4, { flag: "wx" });
  });
  const authorizeOperation = vi.fn(async () => undefined);
  const deps = { workspaceId, objects: store, workDir, mediaRuntime, runtimeFactory, downloadVideo, authorizeOperation };
  const video = new FilmAutoVideo(deps);
  const input = filmProductionStartSchema.parse({ idea: "末班车", policy: { maximumAmount: "30" } });
  input.policy.autoVideo = true;
  const run = newFilmRun({ workspaceId, projectId, actorId: "fixture", ownerAccountId: null, input });
  run.currentStage = "postprocess";
  run.state = "POSTPROCESSING";
  const adopt = (key: string, kind: string, content: Record<string, unknown>) => {
    const artifact = filmMakeArtifact(run, "cinedance", {
      key, kind, content, validation: { status: "passed", checks: [{ code: "FIXTURE", passed: true, message: "fixture" }] },
    }, run.createdAt);
    artifact.current = true; artifact.acceptance = "policy_accepted"; run.artifacts.push(artifact);
    return artifact;
  };
  const config = adopt("configuration", "configuration", { media: { video: await video.freeze(run) } });
  const line = { lineId: "line1", text: "出发。", characterId: "pilot" };
  const shot: FilmShot = { shotId: "s1", sceneId: "scene", shotNo: 1, episodeNo: 1, title: "驶离", durationMs: options.durationMs ?? 2600,
    action: "出发", characterIds: ["pilot"], dialogue: options.speechMs ? [line] : [], purpose: "开场", imagePrompt: "夜雨", camera: "固定", environment: "车站" };
  const planning = adopt("shot:s1", "shot", shot);
  const frameBytes = Buffer.from("offline-image"), checksumSha256 = filmSha256(frameBytes);
  const objectKey = filmObjectKey({ workspaceId, projectId, runId: run.id }, randomUUID(), checksumSha256, "png");
  objects.set(objectKey, frameBytes);
  const frame = adopt("frame:s1", "frame", { shotId: "s1", object: {
    objectKey, checksumSha256, mimeType: "image/png", byteSize: frameBytes.length, width: 720, height: 1280,
  } });
  const prompt = adopt("video_prompt:s1", "video_prompt", { shotId: "s1", planningArtifactId: planning.id, frameArtifactId: frame.id,
    frameSha256: checksumSha256, scriptArtifactId: randomUUID(), actingArtifactId: randomUUID(), templateVersion: "generic.image-to-video.v1",
    referenceRole: "first-frame", aspectRatio: "9:16", durationMs: shot.durationMs, audioPolicy: "replace-dialogue",
    observedImage: "雨夜", continuityEvidence: ["路灯"], conflicts: [], text: options.prompt ?? "车站亮灯", inputMode: "verified-image-bytes" });
  if (options.speechMs) adopt("speech:line1", "speech", { ...line, shotId: "s1", durationMs: options.speechMs,
    object: { objectKey: "fixture", checksumSha256, mimeType: "audio/wav", byteSize: 10, durationMs: options.speechMs } });
  const req = async (): Promise<FilmExecutionRequest> => {
    const metadata = { shotId: "s1" }, quote = await video.quote(run, metadata);
    const operation = { ...quote, metadata, operationKey: "video:s1", kind: "video" as const,
      dependencies: [config, frame, prompt, planning].map(a => ({ artifactId: a.id, contentHash: a.contentHash })) };
    const call: FilmExecutionRequest["call"] = { ...quote, id: randomUUID(), runId: run.id, generation: run.generation,
      operationKey: operation.operationKey, kind: operation.kind, state: "submitted", stage: "postprocess", clientRequestKey: randomUUID(),
      inputHash: filmCallInputHash(run, "postprocess", operation), providerRequestId: null, operation, checkpoint: null,
      artifactIds: [], createdAt: run.createdAt, finishedAt: null, errorCode: null };
    return { run, stage: "postprocess", artifacts: run.artifacts, instruction: null, call, operation };
  };
  async function submitted() {
    const request = await req();
    const result = await video.submit(request);
    if (result.outcome !== "pending") throw new Error("expected waiting result");
    Object.assign(request.call, { checkpoint: result.checkpoint, providerRequestId: result.providerRequestId, state: "pending" });
    return request;
  }
  return { video, deps, run, frame, prompt, objects, objectKey, req, submitted, transport, downloadVideo, authorizeOperation };
}

describe("Film automatic video, no live requests", () => {
  it("quotes rounded seconds, submits the verified frame once, then restores from the original receipt", async () => {
    const h = await fixture({ speechMs: 2400 });
    const request = await h.submitted();
    expect(request.call.maximumAmount).toBe("0.36370368");
    expect(h.authorizeOperation).toHaveBeenCalledWith(h.run, "video", request.call.clientRequestKey);
    expect(JSON.parse(h.transport.mock.calls[0]![0].body!)).toMatchObject({
      model: "wan2.6-i2v-flash", parameters: { duration: 3, audio: false, resolution: "720P" },
      input: { prompt: "车站亮灯", img_url: "data:image/png;base64," + h.objects.get(h.objectKey)!.toString("base64") },
    });
    const resumed = new FilmAutoVideo(h.deps);
    const restored = JSON.parse(JSON.stringify(request)) as FilmExecutionRequest;
    h.transport.mockResolvedValueOnce(result("RUNNING"));
    expect(await resumed.poll(restored)).toMatchObject({ outcome: "pending", providerRequestId: task });
    const completed = await resumed.poll(restored);
    expect(completed).toMatchObject({ outcome: "answered", providerRequestId: task, artifacts: [{ kind: "generated_video",
      key: "generated_video:s1", dependencies: request.operation.dependencies, content: { shotId: "s1",
        shots: [{ shotId: "s1", startMs: 0, endMs: 2600 }], object: { mimeType: "video/mp4", durationMs: 3000 } } }] });
    expect(h.transport.mock.calls.map(([r]) => r.method)).toEqual(["POST", "GET", "GET"]);
    expect(h.transport.mock.calls[1]![0].url).toMatch(/\/tasks\/video_1$/);
    expect(JSON.stringify([restored, completed])).not.toMatch(/offline-dashscope-key|signature=private|aliyuncs\.com/);
    expect(h.objects.size).toBe(2);
    expect(h.authorizeOperation).toHaveBeenCalledTimes(1);
    expect(await resumed.poll(restored)).toEqual(completed); // receipt replay validates the already stored object
    expect(h.objects.size).toBe(2);
    await expect(resumed.submit(restored)).rejects.toBeInstanceOf(FilmNotSentError);
  });
  it("prevents video calls with excessive duration, invalid prompts, excess cost or mismatched speech", async () => {
    for (const options of [{ durationMs: 15001 }, { prompt: "雨".repeat(801) }, { speechMs: 2601 }, { env: { REAL_MEDIA_MAX_SINGLE_CNY: "0.30" } }]) {
      const h = await fixture(options);
      await expect(h.req()).rejects.toBeInstanceOf(FilmNotSentError);
      expect(h.transport).not.toHaveBeenCalled();
    }
    const h = await fixture({ durationMs: 1100 });
    expect((await h.req()).call.maximumAmount).toBe("0.24246912");
  });
  it("rejects a changed frame, missing dependency, changed key, or bypassed reservation before sending", async () => {
    const h = await fixture();
    const request = await h.req();
    const altered = structuredClone(request); altered.operation.dependencies!.pop();
    await expect(h.video.submit(altered)).rejects.toBeInstanceOf(FilmNotSentError);
    const underpriced = structuredClone(request); underpriced.call.maximumAmount = "0.10";
    await expect(h.video.submit(underpriced)).rejects.toBeInstanceOf(FilmNotSentError);
    h.objects.set(h.objectKey, Buffer.from("wrong-version"));
    await expect(h.video.submit(request)).rejects.toBeInstanceOf(FilmNotSentError);
    h.objects.set(h.objectKey, Buffer.from("offline-image"));
    h.deps.mediaRuntime.reloadMediaApiKeys({ DASHSCOPE_MEDIA_API_KEY: "different-key-same-version" });
    await expect(h.video.submit(request)).rejects.toBeInstanceOf(FilmNotSentError);
    expect(h.transport).not.toHaveBeenCalled();
    expect(h.authorizeOperation).not.toHaveBeenCalled();
  });
  it("rejects inconsistent frame references despite an internally consistent new prompt hash", async () => {
    const h = await fixture();
    h.prompt.content.frameArtifactId = randomUUID(); h.prompt.contentHash = filmHash(h.prompt.content);
    await expect(h.req()).rejects.toMatchObject({ code: "FILM_VIDEO_SOURCE_INVALID" });
    expect(h.transport).not.toHaveBeenCalled();
  });
  it("only queries with the original credential after key rotation, even if new generation is disabled", async () => {
    const h = await fixture();
    const request = await h.submitted();
    const rotated = { ...budget, DASHSCOPE_MEDIA_API_KEY: "different-key", DASHSCOPE_MEDIA_CREDENTIAL_VERSION: "v2",
      DASHSCOPE_MEDIA_PREVIOUS_API_KEY: key, DASHSCOPE_MEDIA_PREVIOUS_CREDENTIAL_VERSION: "v1" };
    const mediaRuntime = new ServerRealMediaRuntime(workspaceId, rotated, false, h.transport);
    const resumed = new FilmAutoVideo({ ...h.deps, mediaRuntime });
    expect((await resumed.ready()).ready).toBe(false);
    h.transport.mockResolvedValueOnce(result("RUNNING"));
    expect(await resumed.poll(request)).toMatchObject({ outcome: "pending", providerRequestId: task });
    expect(h.transport.mock.calls[1]![0]).toMatchObject({ method: "GET", headers: { Authorization: "Bearer " + key } });
    mediaRuntime.reloadMediaApiKeys({ ...rotated, DASHSCOPE_MEDIA_PREVIOUS_API_KEY: "different-previous-key" });
    expect(await resumed.poll(request)).toMatchObject({ outcome: "unknown", providerRequestId: task });
    expect(h.transport).toHaveBeenCalledTimes(2);
  });
  it("cannot adopt an otherwise valid MP4 shorter than the quoted duration or a corrupted pre-existing object", async () => {
    const short = await fixture({ durationMs: 4000 });
    expect(await short.video.poll(await short.submitted())).toMatchObject({ outcome: "unknown" });
    expect(short.objects.size).toBe(1);
    const h = await fixture(), request = await h.submitted();
    h.objects.set(filmObjectKey({ workspaceId, projectId, runId: h.run.id }, request.call.id, filmSha256(mp4), "mp4"), Buffer.from("tampered"));
    expect(await h.video.poll(request)).toMatchObject({ outcome: "unknown" });
    expect(h.transport.mock.calls.map(([r]) => r.method)).toEqual(["POST", "GET"]);
  });
  it("does not retry an ambiguous POST and never downloads a misattributed or invalid clip", async () => {
    const h = await fixture();
    h.transport.mockRejectedValueOnce(new Error("timeout"));
    expect(await h.video.submit(await h.req())).toMatchObject({ outcome: "unknown" });
    expect(h.transport).toHaveBeenCalledTimes(1);
    const fresh = await fixture();
    const request = await fresh.submitted();
    fresh.transport.mockResolvedValueOnce(result("SUCCEEDED", "other_task"));
    expect(await fresh.video.poll(request)).toMatchObject({ outcome: "unknown" });
    expect(fresh.downloadVideo).not.toHaveBeenCalled();
    fresh.downloadVideo.mockImplementationOnce(async (_o, _a, path) => writeFile(path, "broken result"));
    expect(await fresh.video.poll(request)).toMatchObject({ outcome: "unknown" });
    request.call.providerRequestId = "different";
    expect(await fresh.video.poll(request)).toMatchObject({ outcome: "unknown" });
    expect(fresh.transport.mock.calls.map(([r]) => r.method)).toEqual(["POST", "GET", "GET"]);
    expect(fresh.objects.size).toBe(1);
  });
  it("refuses an unpriced model or a plan key without attempting a submission", async () => {
    for (const env of [{ DASHSCOPE_MEDIA_PRICE_VIDEO_SECOND: undefined }, { DASHSCOPE_MEDIA_API_KEY: "sk-sp-offline-only" }]) {
      await expect(fixture({ env })).rejects.toMatchObject({ code: "FILM_VIDEO_CONFIG_REQUIRED" });
    }
  });
});
