import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { filmMediaObjectSchema, type FilmMediaView, type FilmProductionOptions, type FilmProductionRun } from "@ai-drama/contracts";
import { InMemoryFilmProductionStore } from "@ai-drama/database";
import { filmAmountUnits, filmIsPaid } from "@ai-drama/domain";
import {
  DefaultFilmProductionExecutor, filmCurrentArtifacts, filmFindArtifact, filmSha256, filmValidateVideo,
  loadRealMediaEnvironment, ServerRealMediaRuntime, type FilmModelPort, type FilmObjectStore,
  type RealMediaEnvironment, type RealMediaHttpTransport,
} from "@ai-drama/providers";
import { FilmAutoSpeech } from "./film-auto-speech";
import { FilmAutoVideo } from "./film-auto-video";
import { FilmMediaProduction } from "./film-media-production";
import { FilmMediaService } from "./film-media.service";
import { FilmProductionService } from "./film-production.service";
import { filmProfileVersions } from "./film-media-grants";

const execute = promisify(execFile);
const missingCodecTools = ["ffmpeg", "ffprobe"].some(bin => (spawnSync(bin, ["-version"]).error as NodeJS.ErrnoException | undefined)?.code === "ENOENT");
const synopsis = { title: "末班车", logline: "林夏在雨夜乘上末班车，发现失踪七年的母亲留下的车票。", theme: "亲情与记忆",
  conflict: "母亲写下的警告，与站台传来的呼唤彼此矛盾。", ending: "多出来的一声敲击，来自车内。" };
const characters = [
  ["lin", "林夏", "找到母亲", "七年前失去母亲", "米色风衣的年轻女子", "迟疑而克制"],
  ["driver", "司机", "把信交到林夏手里", "末班车司机", "穿藏蓝制服的中年男人", "低沉缓慢"],
  ["station", "报站声", "提醒到站", "车载广播", "车载喇叭", "机械"],
  ["mother", "伞下人", "让林夏下车", "自称母亲", "红伞下的中年女人", "轻柔"],
].map(([id, name, goal, background, appearance, speechStyle]) => ({ id, name, goal, background, appearance, speechStyle, knowledge: [] }));
const shots = [
  ["末班车进站", "暴雨中，末班车停下，车里空无一人。", "远景慢推", "lin", "师傅，还到槐树巷吗？", "driver", "等你半天了。"],
  ["红色信封", "林夏攥紧红信封，回头望向司机。", "侧脸近景", "lin", "师傅，这封信是谁放的？", "driver", "你妈。她说，你认得这针脚。"],
  ["司机的暗号", "司机敲了三下方向盘，一长两短。", "焦点转向后视镜", "lin", "可我妈，七年前就不见了。", "driver", "那你听听，这是谁的暗号？"],
  ["一张旧车票", "她从信封里抽出一张泛黄的车票。", "俯拍手部特写", "lin", "到了槐树巷，别下车。", "lin", "这是我妈的字……"],
  ["站台的红伞", "雨中一把红伞靠近，伞下人敲门三次。", "隔窗平移", "station", "槐树巷，到了。", "mother", "夏夏，妈妈来接你了。"],
  ["多出来的一声", "第四声响起，林夏的手停在开门键上。", "切近眼睛", "lin", "别开门！我妈只敲三下。", "driver", "那第四下，是谁在车里敲的？"],
].map(([title, action, camera, a, first, b, second], index) => ({
  shotId: `shot_${index + 1}`, sceneId: `scene_${index + 1}`, episodeNo: 1, shotNo: index + 1, title, action, camera,
  environment: "深夜旧公交车，窗外冷青色雨幕，车内暖色顶灯", purpose: "追踪失踪母亲的线索", durationMs: 10000,
  imagePrompt: `写实电影，雨夜末班公交车。第${index + 1}镜，${camera}，${action}`, characterIds: [...new Set([a, b])],
  dialogue: [{ lineId: `line_${2 * index + 1}`, characterId: a, text: first }, { lineId: `line_${2 * index + 2}`, characterId: b, text: second }],
}));
const lines = shots.flatMap(shot => shot.dialogue);
const scenes = shots.map(({ sceneId, characterIds, durationMs, action, title }) => ({
  sceneId, characterIds, durationMs, action, heading: `内景 公交车 夜 · ${title}`, location: "公交车", timeOfDay: "夜", ending: action,
}));
const script = scenes.map(({ sceneId, heading, action, ending, durationMs }, i) => ({
  sceneId, heading, action, ending, dialogue: shots[i]!.dialogue, sound: "雨声、引擎声", sourceExcerpt: "", estimatedDurationMs: durationMs,
}));
const responses: Record<string, unknown> = {
  synopsis, characters: { characters }, treatment: { episodeNo: 1, scenes },
  screenplay: { episodeNo: 1, title: synopsis.title, scenes: script, body: script.map(s => [s.heading, s.action,
    ...s.dialogue.map(l => `${characters.find(c => c.id === l.characterId)!.name}：${l.text}`)].join("\n")).join("\n\n") },
  assets: { assets: [{ assetId: "lin_ref", kind: "character", name: "林夏", description: "米色风衣、齐肩发", characterId: "lin",
    imagePrompt: "角色参考，身穿米色风衣的林夏站在车窗旁", sceneIds: scenes.map(s => s.sceneId) }] },
  acting: { scenes: scenes.map(s => ({ sceneId: s.sceneId, objectives: "辨认暗号", beats: ["听", "停顿"], subtext: "不敢相信",
    visibleBehavior: s.action, timingBasis: "对白和动作", estimatedDurationMs: s.durationMs })) },
  cinedance: { shots },
};
function writing() {
  const send = vi.fn<FilmModelPort["send"]>(async (request, input, kind) => {
    let answer = responses[request.stage];
    if (kind === "vision") {
      const shot = shots.find(s => s.shotId === request.operation.metadata?.shotId)!;
      expect(input.images?.[0]?.base64.length).toBeGreaterThan(0);
      answer = { observedImage: shot.imagePrompt, continuityEvidence: [shot.environment], conflicts: [],
        text: `以此图为首帧，${shot.camera}。${shot.action}保持人物、服装和车窗光线一致，静音拍摄，后期配音。` };
    } else if (request.operation.metadata?.action === "review") answer = { passed: true, findings: [], estimatedDurationMs: 60000 };
    return { outcome: "answered", content: JSON.stringify(answer), errorCode: null, responseModel: "offline", providerRequestId: `offline-${request.call.id}`,
      usage: { status: "present", inputTokens: 10, outputTokens: 10, totalTokens: 20 } };
  });
  const models: FilmModelPort = { ready: async () => ({ ready: true, blockers: [] }), freeze: async () => ({ fixture: true }),
    quote: async () => ({ maximumAmount: "0.02", currency: "CNY" }), send };
  return { models, send };
}

function memoryObjects() {
  const values = new Map<string, Buffer>();
  const store: FilmObjectStore = {
    async put({ key, bytes, checksumSha256 }) {
      if (values.has(key)) return "exists";
      expect(filmSha256(bytes)).toBe(checksumSha256);
      values.set(key, Buffer.from(bytes));
      return "created";
    },
    async putFile(input) { return this.put({ ...input, bytes: await readFile(input.path) }); },
    async get(key) {
      const bytes = values.get(key);
      if (!bytes) throw new Error("missing fixture object");
      return (async function* () { yield bytes; })();
    },
  };
  return { store, values };
}

async function ffmpeg(...args: string[]) {
  await execute("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-n", "-filter_threads", "1", ...args], { timeout: 60000 });
}

// CI uses deterministic color frames and 24 kHz PCM tones. A local visual review can supply matching PNG/WAV samples.
async function samples(workDir: string) {
  const directory = process.env.FILM_TEST_MEDIA_DIR;
  if (!directory) {
    await ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:duration=1:sample_rate=24000", "-bitexact", join(workDir, "tone.wav"));
    for (const s of shots) {
      await ffmpeg("-f", "lavfi", "-i", `color=c=0x${s.shotNo}96988:s=720x1280`, "-frames:v", "1", "-threads", "1", join(workDir, `${s.shotId}.png`));
    }
  }
  return {
    image: (i: number) => readFile(join(directory ?? workDir, `shot_${i}.png`)),
    audio: (text: string) => {
      const line = lines.find(l => l.text === text)!;
      return readFile(directory ? join(directory, `${line.lineId}.wav`) : join(workDir, "tone.wav"));
    },
  };
}

// Only HTTP and output download are replaced. The real adapters have to submit, keep a receipt and query that same task.
async function mediaFixture(workspaceId: string, workDir: string, objects: FilmObjectStore, archiveReady?: () => Promise<boolean>) {
  const sample = await samples(workDir);
  const jobs = new Map<string, { image?: Buffer; video?: Buffer; shotId?: string; polls: number }>();
  const transport: RealMediaHttpTransport = async request => {
    let output;
    if (request.method === "POST") {
      const { model, input, parameters } = JSON.parse(request.body!);
      const task_id = `offline_${jobs.size + 1}`;
      if (model === "qwen-image-3.0") {
        const text = input.messages[0].content[0].text;
        const shot = shots.find(s => text.includes(s.imagePrompt!));
        if (!shot && !text.includes("角色参考")) throw new Error("unexpected image prompt");
        jobs.set(task_id, { image: await sample.image(shot?.shotNo ?? 2), polls: 0 });
        // Rotate between submission and first inspection. Only the old key may receive this task ID.
        if (jobs.size === 1) mediaRuntime.reloadMediaApiKeys({ DASHSCOPE_MEDIA_API_KEY: "offline-new-key", DASHSCOPE_MEDIA_CREDENTIAL_VERSION: "v2",
          DASHSCOPE_MEDIA_PREVIOUS_API_KEY: "offline-dashscope-key", DASHSCOPE_MEDIA_PREVIOUS_CREDENTIAL_VERSION: "v1" });
      } else {
        expect(model).toBe("wan2.6-i2v-flash");
        expect(parameters).toMatchObject({ duration: 10, resolution: "720P", audio: false });
        const shot = shots.find(s => input.prompt.includes(s.action!))!;
        expect(input.img_url.startsWith("data:image/png;base64,")).toBe(true);
        jobs.set(task_id, { video: Buffer.from(input.img_url.split(",")[1], "base64"), shotId: shot.shotId, polls: 0 });
      }
      output = { task_id, task_status: "PENDING" };
    } else {
      const task_id = request.url.split("/").at(-1)!;
      const job = jobs.get(task_id)!;
      if (task_id === "offline_1") {
        expect(request.headers.Authorization).toBe("Bearer offline-dashscope-key");
        mediaRuntime.reloadMediaApiKeys({ DASHSCOPE_MEDIA_API_KEY: "offline-dashscope-key" });
      }
      const url = `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/offline/${task_id}`;
      job.polls++;
      output = { task_id, task_status: job.video && job.polls === 1 ? "RUNNING" : "SUCCEEDED",
        ...(job.video ? { video_url: url + ".mp4" } : { choices: [{ finish_reason: "stop", message: { content: [{ image: url + ".png" }] } }] }) };
    }
    return { status: 200, headers: { "content-type": "application/json" }, bytes: Buffer.from(JSON.stringify({ output })) };
  };
  const runtimeFactory = (env: RealMediaEnvironment) => new ServerRealMediaRuntime(workspaceId, env, true, transport);
  const mediaRuntime = runtimeFactory(loadRealMediaEnvironment({ REAL_MEDIA_ENABLED: "true", REAL_MEDIA_PRICE_VERSION: "test-v1",
    REAL_MEDIA_RECEIPT_KEY: Buffer.alloc(32, 1).toString("base64"), DASHSCOPE_MEDIA_API_KEY: "offline-dashscope-key",
    DASHSCOPE_MEDIA_PRICE_VIDEO_SECOND: "0.01", DASHSCOPE_MEDIA_PRICE_IMAGE: "0.18" }));
  const jobFor = (uri: string) => jobs.get(new URL(uri).pathname.split("/").at(-1)!.split(".")[0]!)!;
  const deps = { workspaceId, workDir, objects, mediaRuntime, runtimeFactory, authorizeOperation: async () => undefined };
  const autoVideo = new FilmAutoVideo({ ...deps, downloadVideo: async (output, adapter, path) => {
    const { uri } = await adapter.resolveOutput(output);
    const first = join(workDir, randomUUID() + ".png");
    await writeFile(first, jobFor(uri).video!);
    await ffmpeg("-framerate", "25", "-i", first, "-vf", "tpad=stop_mode=clone:stop_duration=10", "-t", "10", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p",
      "-preset", "ultrafast", "-threads", "2", "-f", "mp4", path);
  } });
  const runtime = { workspaceId: "ws-test", maxCallsPerDay: 100, generationEnabled: true, recommendationEnabled: true };
  const voices = [
    ["longanlingxin_v3.1", "龙安灵心", "female", "青年", "林夏", "迟疑"],
    ["xunanchuan_v3.1", "许南川", "male", "中年", "司机", "低沉"],
    ["longanhuan_v3.1", "龙安欢", "female", "青年", "报站声", "机械"],
    ["longanfengyue_v3.1", "龙安风悦", "female", "中年", "伞下人", "轻柔"],
  ].map(([voiceId, name, gender, ageFeeling, role, trait]) => ({ provider: "bailian", voiceId, name, gender, ageFeeling,
    traits: [trait], roles: [role], description: trait, enabled: true, verified: true }));
  const render = vi.fn(async (_config: unknown, input: { text: string; voiceId: string; speed: number }) => {
    const wav = await sample.audio(input.text);
    if (input.speed === 1) return wav;
    const raw = join(workDir, "original.wav"), revised = join(workDir, "retake.wav");
    await writeFile(raw, wav, { flag: "wx" });
    await ffmpeg("-i", raw, "-af", `atempo=${input.speed}`, "-bitexact", revised);
    return readFile(revised);
  });
  const autoSpeech = new FilmAutoSpeech({ workspaceId, objects, workDir, archiveReady,
    admin: { view: async () => ({ ...runtime, revision: 1, enabled: true, keyConfigured: true, productionAllowed: true, verification: "passed",
      verifiedAt: null, source: "console" }), runtime: async () => ({ ...runtime, apiKey: "offline-voice-key" }) },
    director: { studio: async () => ({ status: 200, body: { ...runtime, engine: "bailian", available: true, lockEnabled: true, perTaskLimit: 40, voices } }) },
    records: { voices: async () => [], reclaim: async () => null, readTake: async () => null,
      adopt: async (projectId, input, wav) => ({ ...input, id: randomUUID(), projectId, checksum: filmSha256(wav), createdAt: new Date().toISOString() }) },
    reserveFor: () => async () => async () => undefined, unitPrice: "0.00014", render,
  });
  const media = new FilmMediaProduction({ ...deps, autoVideo, autoSpeech, featureConfig: null, downloadOutput: async (output, adapter) =>
    jobFor((await adapter.resolveOutput(output)).uri).image! });
  return { media, jobs, render, autoVideo };
}

async function exportForReview(snapshot: { options: FilmProductionOptions; run: FilmProductionRun; media: FilmMediaView;
  progress: FilmProductionRun; progressMedia: FilmMediaView },
  values: Map<string, Buffer>) {
  const directory = process.env.FILM_TEST_SNAPSHOT_DIR;
  if (!directory) return;
  await mkdir(directory, { mode: 0o700 });
  for (const [key, value] of Object.entries(snapshot)) {
    const json = JSON.stringify(value, (k, v) => ["checkpoint", "providerRequestId", "leaseOwner"].includes(k) ? null : v);
    expect(json).not.toMatch(/offline-(dashscope|voice)-key|data:image|aliyuncs\.com/);
    await writeFile(join(directory, key + ".json"), json, { flag: "wx" });
  }
  for (const artifact of filmCurrentArtifacts(snapshot.run)) {
    for (const candidate of [artifact.content.object, artifact.content.subtitles]) {
      const object = filmMediaObjectSchema.safeParse(candidate);
      if (!object.success) continue;
      const ext = object.data.objectKey.split(".").at(-1);
      const file = (artifact.kind === "delivery" ? "delivery" : artifact.id) + "." + ext;
      await writeFile(join(directory, file), values.get(object.data.objectKey)!, { flag: "wx" });
    }
  }
}

it.skipIf(missingCodecTools)("starts once, resumes original receipts, renders and decodes a 60s episode without uploads (offline FFmpeg)", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "film-episode-"));
  const network = vi.fn(() => { throw new Error("network forbidden"); });
  vi.stubGlobal("fetch", network);
  try {
    const workspaceId = randomUUID(), projectId = randomUUID(), objects = memoryObjects(), store = new InMemoryFilmProductionStore();
    const { models, send } = writing();
    const { media, jobs, render } = await mediaFixture(workspaceId, workDir, objects.store);
    const autoVideo = { maximumAmount: "100", currency: "CNY" as const, maxCalls: 100, configVersion: "offline-v1" };
    const authorizeStart = vi.fn(async () => undefined);
    const worker = () => new FilmProductionService({ workspaceId, store, enabled: true, autoVideo, authorizeStart,
      schedule: () => undefined, executor: new DefaultFilmProductionExecutor(models, media, true) });
    const service = worker(), options = await service.options();
    expect(options).toMatchObject({ executorReady: true, blockers: [], videoGenerationEnabled: true, autoVideo });
    const context = { actorId: "server-owner", traceId: "offline", idempotencyKey: randomUUID() };
    const policy = { autoVideo: true, autoConfigVersion: autoVideo.configVersion, maximumAmount: "100", maxCalls: 100, currency: "CNY" };
    const input = { entry: "idea", idea: "", settings: { episodeSeconds: 60 }, policy };
    await expect(service.preflight(input)).resolves.toMatchObject({ ready: true });
    expect(send).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
    expect(jobs.size).toBe(0);
    const started = await service.start(projectId, input, context);
    expect(started).toMatchObject({ created: true, run: { state: "READY", callsUsed: 0 } });
    const uploadsForbidden = async (): Promise<never> => { throw new Error("no manual video uploads"); };
    const library = new FilmMediaService({ workspaceId, workDir, core: service, objects: objects.store, store: {
      ready: async () => false, byKey: uploadsForbidden, create: uploadsForbidden, list: uploadsForbidden,
      get: uploadsForbidden, change: uploadsForbidden, cleanupCandidates: uploadsForbidden,
    } });
    let run = started.run, progress: FilmProductionRun | undefined, progressMedia: FilmMediaView | undefined;
    const states = new Set([run.state]);
    // Use a fresh worker for each finite batch. No client upload, manual acceptance, resume or browser polling.
    for (let step = 0; step < 60 && ["READY", "RUNNING", "POSTPROCESSING"].includes(run.state); step++) {
      await worker().drive(projectId, run.id);
      run = (await service.get(projectId, run.id)).run;
      states.add(run.state);
      if (!progress && run.calls.some(c => c.kind === "video" && c.state === "pending")
        && run.calls.filter(c => c.kind === "video" && c.state === "answered").length === 2) {
        progress = run;
        progressMedia = await library.view(projectId, run.id);
        expect(progressMedia).toMatchObject({ runVersion: run.rowVersion, runState: "POSTPROCESSING", deliveries: [] });
        expect(progressMedia.shots.filter(s => s.video)).toHaveLength(2);
      }
    }
    expect(run.state, JSON.stringify({ stage: run.currentStage, blockers: run.blockers, last: run.calls.at(-1)?.operationKey })).toBe("PREVIEW_READY");
    expect([...states]).toEqual(["READY", "RUNNING", "POSTPROCESSING", "PREVIEW_READY"]);
    expect(progress).toBeDefined();
    expect(progressMedia).toBeDefined();
    expect(run.stages.every(s => ["complete", "skipped"].includes(s.state))).toBe(true);
    expect(run.calls.every(c => c.state === "answered")).toBe(true);
    const active = filmCurrentArtifacts(run);
    expect(active.filter(a => a.kind === "external_video")).toHaveLength(0);
    expect(active.filter(a => a.kind === "generated_video")).toHaveLength(6);
    expect(active.filter(a => a.kind === "speech")).toHaveLength(12);
    expect(active.filter(a => a.kind === "delivery")).toHaveLength(1);

    const view = await library.view(projectId, run.id);
    expect(view).toMatchObject({ uploads: [], packages: [], runVersion: run.rowVersion, runState: "PREVIEW_READY" });
    expect(view.shots).toHaveLength(6);
    for (const { shot, planningArtifactId, state, frame, prompt, video } of view.shots) {
      expect(state).toBe("ready");
      expect(prompt).toMatchObject({ stale: false, value: { frameArtifactId: frame!.artifactId } });
      const job = [...jobs.values()].find(j => j.shotId === shot.shotId)!;
      expect(filmSha256(job.video!)).toEqual(frame!.object.checksumSha256);
      const clip = filmFindArtifact(run, `generated_video:${shot.shotId}`)!;
      expect(clip.content.shots).toMatchObject([{ shotId: shot.shotId, shotRevisionId: planningArtifactId, startMs: 0, endMs: 10000 }]);
      expect(video).toMatchObject({ artifactId: clip.id, startMs: 0, endMs: 10000 });
    }
    expect(view.deliveries).toMatchObject([{ episodeNo: 1, quality: { status: "PASS" } }]);
    const delivery = filmFindArtifact(run, "delivery:1")!;
    const sources = new Set(delivery.dependencies.map(d => d.artifactId));
    expect(active.filter(a => ["speech", "generated_video"].includes(a.kind)).every(a => sources.has(a.id))).toBe(true);
    const subtitles = objects.values.get(filmMediaObjectSchema.parse(delivery.content.subtitles).objectKey)!.toString("utf8");
    expect(subtitles.match(/-->/g)).toHaveLength(lines.length);
    expect(subtitles.split("\n").filter(line => lines.some(l => l.text === line))).toEqual(lines.map(l => l.text));
    const mp4 = objects.values.get(view.deliveries[0]!.object.objectKey)!;
    const path = join(workDir, "delivery.mp4");
    await writeFile(path, mp4);
    const probe = await filmValidateVideo(path, { workDir }, { contentType: "video/mp4", durationMs: 60000, aspectRatio: "9:16" });
    expect(probe).toMatchObject({ width: 720, height: 1280, videoCodec: "h264", audioCodec: "aac", decoded: true,
      hasAudio: true, checksumSha256: view.deliveries[0]!.object.checksumSha256 });
    const preview = await library.content(projectId, run.id, delivery.id, "bytes=0-127");
    expect(preview.status).toBe(206);
    expect(await buffer(preview.stream)).toEqual(mp4.subarray(0, 128));

    const replay = await worker().start(projectId, input, context);
    expect(replay).toMatchObject({ created: false, run: { id: run.id, state: "PREVIEW_READY", callsUsed: run.callsUsed } });
    await worker().drive(projectId, run.id);
    expect(authorizeStart).toHaveBeenCalledTimes(1);
    expect((await service.get(projectId, run.id)).run.calls).toEqual(run.calls);
    expect([...jobs.values()].filter(j => j.image).map(j => j.polls)).toEqual(Array(7).fill(1));
    expect([...jobs.values()].filter(j => j.video).map(j => j.polls)).toEqual(Array(6).fill(2));
    expect(render.mock.calls.map(([, input]) => input.text)).toEqual(lines.map(l => l.text));
    const cast = new Map<string, string>();
    for (const [, line] of render.mock.calls) {
      const character = lines.find(l => l.text === line.text)!.characterId!;
      expect(cast.get(character) ?? line.voiceId).toBe(line.voiceId);
      cast.set(character, line.voiceId);
    }
    expect(new Set(cast.values()).size).toBe(4);
    const billable = run.calls.filter(c => filmIsPaid(c.kind));
    expect(billable).toHaveLength(send.mock.calls.length + render.mock.calls.length + jobs.size);
    expect(run.callsUsed).toBe(billable.length);
    expect(billable.every(c => c.maximumAmount && c.currency === policy.currency)).toBe(true);
    const total = billable.reduce((sum, c) => sum + filmAmountUnits(c.maximumAmount!), 0n);
    expect(total).toBeLessThanOrEqual(filmAmountUnits(policy.maximumAmount));
    expect(billable.filter(c => c.kind === "video").map(c => filmAmountUnits(c.maximumAmount!))).toEqual(Array(6).fill(filmAmountUnits("0.10")));

    // A new take changes the delivered audio without paying for another shot, prompt, frame or sibling line.
    const original = filmFindArtifact(run, "speech:line_1")!;
    const latest = (await service.get(projectId, run.id)).run;
    await service.rework(projectId, run.id, { expectedVersion: latest.rowVersion, stage: "cinedance", targetKind: "speech",
      lineId: "line_1", speed: 1.1, instruction: "第一句语速稍快", scope: { episodeNos: [1], sceneIds: ["scene_1"], shotIds: ["shot_1"] } });
    await worker().drive(projectId, run.id);
    const revised = (await service.get(projectId, run.id)).run;
    expect(revised.state, JSON.stringify(revised.blockers)).toBe("PREVIEW_READY");
    expect(revised.callsUsed).toBe(run.callsUsed + 1);
    expect(revised.calls.filter(c => c.generation > run.generation && filmIsPaid(c.kind)))
      .toMatchObject([{ kind: "tts", operationKey: original.key, state: "answered" }]);
    expect(render).toHaveBeenCalledTimes(lines.length + 1);
    expect(render.mock.calls.at(-1)![1]).toMatchObject({ text: original.content.text, speed: 1.1 });
    expect(jobs.size).toBe(13);
    const retake = filmFindArtifact(revised, original.key)!;
    expect(retake.id).not.toBe(original.id);
    expect(Number(retake.content.durationMs)).toBeLessThan(Number(original.content.durationMs));
    for (const artifact of active.filter(a => a.kind === "generated_video" || (a.kind === "speech" && a.id !== original.id)))
      expect(filmFindArtifact(revised, artifact.key)?.id).toBe(artifact.id);
    const remixed = filmFindArtifact(revised, delivery.key)!;
    expect(remixed.dependencies.some(d => d.artifactId === retake.id)).toBe(true);
    expect(filmMediaObjectSchema.parse(remixed.content.object).checksumSha256).not.toBe(probe.checksumSha256);

    // A separate run cannot spend a single cent when the first quoted model operation costs two.
    const other = randomUUID(), blocked = await service.start(other, { ...input, policy: { ...policy, maximumAmount: "0.01" } }, { ...context, idempotencyKey: randomUUID() });
    const before = send.mock.calls.length;
    await service.drive(other, blocked.run.id);
    expect((await service.get(other, blocked.run.id)).run).toMatchObject({ state: "NEEDS_ATTENTION", callsUsed: 0,
      blockers: [{ code: "FILM_MONEY_BUDGET_EXCEEDED" }] });
    expect(send).toHaveBeenCalledTimes(before);
    expect(network).not.toHaveBeenCalled();
    await exportForReview({ options, run, media: view, progress: progress!, progressMedia: progressMedia! }, objects.values);
  } finally {
    vi.unstubAllGlobals();
    await rm(workDir, { recursive: true, force: true });
  }
}, 360000);

it.skipIf(missingCodecTools)("keeps frames and prompts across explicit speech and video approvals, even after a restart", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "film-staged-"));
  const network = vi.fn(() => { throw new Error("network forbidden"); });
  vi.stubGlobal("fetch", network);
  try {
    const workspaceId = randomUUID(), projectId = randomUUID(), objects = memoryObjects(), store = new InMemoryFilmProductionStore();
    const { models, send } = writing();
    let archive = false;
    const { media, jobs, render, autoVideo } = await mediaFixture(workspaceId, workDir, objects.store, async () => archive);
    const disabled = vi.spyOn(autoVideo, "ready").mockResolvedValue({ ready: false,
      blockers: [{ code: "FILM_VIDEO_CONFIG_REQUIRED", message: "未设置视频价格" }] });
    const settings = { amount: "100", maxCalls: 100, prices: { text: "0.02", vision: "0.02" }, visionModels: ["offline"],
      version: "test-v1", image: "0.18", maximum: null };
    const worker = (tts: string | null, video: string | null, image = settings.image) => {
      const versions = filmProfileVersions({ ...settings, image, tts, video });
      return new FilmProductionService({ workspaceId, store, enabled: true, deferredVersions: versions.deferred,
        autoVideo: { maximumAmount: "100", currency: "CNY", maxCalls: 100, configVersion: versions.full },
        authorizeStart: async () => undefined, schedule: () => undefined, executor: new DefaultFilmProductionExecutor(models, media, true) });
    };
    const first = worker(null, null), opts = await first.options();
    expect(opts).toMatchObject({ executorReady: true, blockers: [], autoVideo: { pauseBefore: "tts" } });
    const unavailable = vi.spyOn(models, "ready").mockResolvedValue({ ready: false,
      blockers: [{ code: "FILM_PRICE_UNAVAILABLE", message: "尚未报价" }] });
    const blocked = await first.options();
    expect(blocked.executorReady).toBe(false);
    expect(blocked.autoVideo?.pauseBefore).toBeUndefined();
    expect(blocked.blockers.map(b => b.code)).toEqual(["FILM_PRICE_UNAVAILABLE", "FILM_TTS_ARCHIVE_REQUIRED", "FILM_VIDEO_CONFIG_REQUIRED"]);
    unavailable.mockRestore();
    const context = { actorId: "server-owner", traceId: "offline", idempotencyKey: randomUUID() };
    const input = { policy: { autoVideo: true, autoConfigVersion: opts.autoVideo!.configVersion, maximumAmount: "100", maxCalls: 100 } };
    await first.preflight(input);
    let { run } = await first.start(projectId, input, context);
    // Even when the operator enables speech before the first task, the creator approved only up to the storyboard.
    archive = true;
    const speech = worker("0.00014", null), speechOptions = await speech.options();
    expect(speechOptions.autoVideo?.pauseBefore).toBe("video");
    await expect(speech.preflight(input)).rejects.toMatchObject({ code: "FILM_PROFILE_CHANGED" });
    expect((await speech.start(projectId, input, context)).created).toBe(false);
    for (let i = 0; i < 20 && ["READY", "RUNNING", "POSTPROCESSING"].includes(run.state); i++) {
      await speech.drive(projectId, run.id);
      run = (await speech.get(projectId, run.id)).run;
    }
    expect(run).toMatchObject({ state: "NEEDS_ATTENTION", blockers: [{ code: "FILM_AWAITING_TTS" }] });
    const config = filmFindArtifact(run, "configuration")!;
    expect(Object.keys(config.content.media as object)).toEqual(["image"]);
    const kept = filmCurrentArtifacts(run).filter(a => ["frame", "video_prompt"].includes(a.kind));
    expect(kept).toHaveLength(12);
    const sent = send.mock.calls.length;
    expect(jobs.size).toBe(7);
    expect(render).not.toHaveBeenCalled();
    const request = { expectedVersion: run.rowVersion, autoConfigVersion: speechOptions.autoVideo!.configVersion };
    await expect(speech.resume(projectId, run.id, { expectedVersion: run.rowVersion })).rejects.toMatchObject({ code: "FILM_STAGE_CONFIRMATION_REQUIRED" });
    await expect(speech.resume(projectId, run.id, { ...request, autoConfigVersion: "stale" })).rejects.toMatchObject({ code: "FILM_PROFILE_CHANGED" });
    await expect(worker("0.00014", null, "0.19").resume(projectId, run.id, request)).rejects.toMatchObject({ code: "FILM_PROFILE_CHANGED" });
    await speech.resume(projectId, run.id, request);
    await expect(speech.resume(projectId, run.id, request)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await speech.drive(projectId, run.id);
    const spoken = (await speech.get(projectId, run.id)).run;
    expect(spoken).toMatchObject({ state: "NEEDS_ATTENTION", blockers: [{ code: "FILM_AWAITING_VIDEO" }] });
    expect(spoken.callsUsed).toBe(run.callsUsed + lines.length);
    expect(render).toHaveBeenCalledTimes(lines.length);
    expect(jobs.size).toBe(7);
    disabled.mockRestore();
    const video = worker("0.00014", "0.01"), full = (await video.options()).autoVideo!;
    expect(full.pauseBefore).toBeUndefined();
    const final = { expectedVersion: spoken.rowVersion, autoConfigVersion: full.configVersion };
    await expect(worker("0.00015", "0.01").resume(projectId, run.id, final)).rejects.toMatchObject({ code: "FILM_PROFILE_CHANGED" });
    await video.resume(projectId, run.id, final);
    for (let i = 0; i < 3; i++) await video.drive(projectId, run.id);
    const resumed = (await video.get(projectId, run.id)).run;
    expect(filmFindArtifact(resumed, "generated_video:shot_1")).toBeDefined();
    expect(resumed.mediaGrants).toHaveLength(2);
    expect(resumed.input).toEqual(run.input);
    for (const artifact of [config, ...kept]) expect(filmFindArtifact(resumed, artifact.key)).toEqual(artifact);
    expect(send).toHaveBeenCalledTimes(sent);
    expect(render).toHaveBeenCalledTimes(lines.length);
    expect(network).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    await rm(workDir, { recursive: true, force: true });
  }
}, 120000);
