import type { SpeechBinding, SpeechCapabilities, SpeechPlanView, SpeechTakesPage, SpeechVoice } from "@ai-drama/contracts";

/** One spoken line. Playback and billing always use these server ids, never a list position. */
export interface BoardLine {
  key: string;
  lineId: string;
  lineInputRevisionId: string;
  shotRevisionId: string;
  episodeId: string;
  speakerId: string;
  speakerName: string;
  /** Only set when the binding revision matches the active catalog entry. */
  catalogVoiceId?: string;
  delivery: string;
  text: string;
  assetId: string | null;
  durationMs: number | null;
  status: "ready" | "stale" | "missing" | "unassigned" | "generating" | "failed";
}

type StorageProvider = "mock-object-store" | "s3";

export interface BoardShot {
  shotRevisionId: string;
  shotId: string;
  episodeId: string;
  episodeNo: number;
  sceneId?: string;
  sceneNo?: number;
  plannedDurationMs?: number | null;
  sceneHeading: string;
  ordinal: number;
  label: string;
  shotType: string;
  camera: string;
  action: string;
  sceneDescription: string;
  durationLabel: string;
  ambience: string | null;
  scenePrompt: string;
  videoPrompt: string;
  imageAssetId: string | null;
  imageStorage?: StorageProvider;
  imageStatus: "ready" | "pending" | "failed" | "missing";
  characters: string[];
  characterOptions?: Array<{ id: string; name: string; assetId?: string | null }>;
  location: string | null;
  lines: BoardLine[];
}

export interface CatalogVoiceChoice {
  catalogVoiceId: string;
  name: string;
  speedMin: number;
  speedMax: number;
}

export interface CreatorBoard {
  title: string;
  voiceAvailable: boolean;
  voiceNote: string | null;
  shots: BoardShot[];
  voices: CatalogVoiceChoice[];
  voiceNames?: Record<string, string>;
}

export interface Playback {
  lineKey: string | null;
  paused: boolean;
  scope: "line" | "shot" | "episode";
}

export const idlePlayback: Playback = { lineKey: null, paused: true, scope: "line" };

export interface EpisodeVoiceChoice {
  speakerId: string;
  catalogVoiceId: string;
  speed: number;
}

const VOICE_KEY = "ads.episode-voice.v1";
const REGEN_KEY = "ads.board.regen.v1";

export function assetContentUrl(assetId: string, storage: StorageProvider = "s3"): string {
  return `/api/v1/${storage === "s3" ? "real-media/" : ""}assets/${encodeURIComponent(assetId)}/content`;
}

export function formatSpeechSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} 秒`;
}

export function playable(line: BoardLine): boolean {
  return line.status === "ready" && Boolean(line.assetId);
}

export function pressLine(state: Playback, lineKey: string): Playback {
  if (state.lineKey === lineKey && !state.paused) return { lineKey, paused: true, scope: "line" };
  return { lineKey, paused: false, scope: "line" };
}

export function startScope(lineKey: string, scope: "shot" | "episode"): Playback {
  return { lineKey, paused: false, scope };
}

export function nextPlayable(lines: BoardLine[], state: Playback): string | null {
  if (state.scope === "line" || !state.lineKey) return null;
  const current = lines.find((line) => line.key === state.lineKey);
  const pool = lines.filter((line) => playable(line) && (state.scope === "episode"
    ? line.episodeId === current?.episodeId
    : line.shotRevisionId === current?.shotRevisionId));
  const index = pool.findIndex((line) => line.key === state.lineKey);
  if (index < 0) return pool[0]?.key ?? null;
  return pool[index + 1]?.key ?? null;
}

const BUSY_SPEECH = new Set(["PENDING", "QUEUED", "RUNNING", "WAITING_EXTERNAL"]);

export function matchLineAudio(
  line: { lineId: string; lineInputRevisionId: string },
  takes: Array<{ assetId: string; lineId: string; lineInputRevisionId: string; durationMs: number; selectable: boolean; status?: string }>,
  selected: Array<{ lineId: string; takeAssetId: string; lineInputRevisionId: string; usable?: boolean; durationMs?: number }>,
  jobs: Array<{ lineId: string; state: string }> = [],
): Pick<BoardLine, "assetId" | "durationMs" | "status"> {
  const choice = selected.find((item) => item.lineId === line.lineId);
  if (!choice) {
    const ownJobs = jobs.filter((item) => item.lineId === line.lineId);
    if (ownJobs.some((item) => BUSY_SPEECH.has(item.state))) return { assetId: null, durationMs: null, status: "generating" };
    const reusable = takes.some((item) => item.lineId === line.lineId && item.lineInputRevisionId === line.lineInputRevisionId && item.selectable);
    if (!reusable && ownJobs.some((item) => item.state === "FAILED" || item.state === "CANCELED")) {
      return { assetId: null, durationMs: null, status: "failed" };
    }
    return { assetId: null, durationMs: null, status: "missing" };
  }
  if (choice.lineInputRevisionId !== line.lineInputRevisionId || choice.usable === false) {
    return { assetId: null, durationMs: null, status: "stale" };
  }
  const take = takes.find((item) => item.assetId === choice.takeAssetId && item.lineId === line.lineId && item.lineInputRevisionId === line.lineInputRevisionId);
  if (take?.selectable) return { assetId: take.assetId, durationMs: take.durationMs, status: "ready" };
  // The selected take is listed apart from the candidate page. Play that asset instead of treating it as missing.
  if (choice.takeAssetId) return { assetId: choice.takeAssetId, durationMs: choice.durationMs ?? null, status: "ready" };
  return { assetId: null, durationMs: null, status: "missing" };
}

export function durationLabel(ms: number | null | undefined, hint: string | null | undefined): string {
  if (typeof ms === "number" && ms >= 1000) return `${Math.round(ms / 1000)} 秒`;
  const text = hint?.trim();
  return text ? text : "时长未写";
}

export function shotLabel(action: string, shotType: string, ordinal: number): string {
  const text = action.trim().replace(/\s+/g, " ").split(/[，。！？]/u)[0] || action.trim();
  if (text) return text.length > 12 ? `${text.slice(0, 12)}…` : text;
  return shotType.trim() || `镜头 ${String(ordinal)}`;
}

export function imageOf(view: { selectedAssetId: string | null; candidates: Array<{ kind: string; status: string }> }): Pick<BoardShot, "imageAssetId" | "imageStatus"> {
  if (view.selectedAssetId) return { imageAssetId: view.selectedAssetId, imageStatus: "ready" };
  const images = view.candidates.filter((item) => item.kind === "IMAGE");
  if (images.some((item) => item.status === "FAILED")) return { imageAssetId: null, imageStatus: "failed" };
  if (images.length > 0) return { imageAssetId: null, imageStatus: "pending" };
  return { imageAssetId: null, imageStatus: "missing" };
}

export function scriptExport(title: string, shots: BoardShot[]): string {
  const body = shots.map((shot) => [
    `第${String(shot.episodeNo)}集 镜头${String(shot.ordinal)} ${shot.label}`,
    shot.sceneDescription,
    shot.action,
    ...shot.lines.map((line) => `${line.speakerName}：${line.text}`),
    shot.scenePrompt ? `场景提示词：${shot.scenePrompt}` : "",
    shot.videoPrompt ? `视频提示词：${shot.videoPrompt}` : "视频提示词：待生成",
  ].filter((line) => line.trim().length > 0).join("\n"));
  return [title, ...body].join("\n\n");
}

export function clampSpeed(speed: number, min: number, max: number): number {
  if (!Number.isFinite(speed)) return min <= 1 && max >= 1 ? 1 : min;
  const stepped = Math.round(speed * 10) / 10;
  return Math.min(max, Math.max(min, stepped));
}

export function ideaWithFrame(idea: string, frame: string): { ok: true; idea: string } | { ok: false; error: string } {
  const note = frame === "9:16" || frame === "16:9" || frame === "1:1" ? `画面比例${frame}。` : "";
  const base = idea.trim();
  if (!note || base.includes(note)) return { ok: true, idea: base };
  const next = base ? `${base} ${note}` : note;
  if (next.length > 300) return { ok: false, error: "加上画面比例后超过 300 字，请缩短灵感。" };
  return { ok: true, idea: next };
}

function voiceRecord(value: unknown): value is EpisodeVoiceChoice {
  if (!value || typeof value !== "object") return false;
  const item = value as EpisodeVoiceChoice;
  return typeof item.speakerId === "string" && typeof item.catalogVoiceId === "string" && typeof item.speed === "number";
}

export function readEpisodeVoices(storage: Storage, projectId: string): Record<string, EpisodeVoiceChoice[]> {
  try {
    const parsed = JSON.parse(storage.getItem(`${VOICE_KEY}:${projectId}`) ?? "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).flatMap(([episodeId, voices]) => {
      if (!Array.isArray(voices)) return [];
      return [[episodeId, voices.filter(voiceRecord)]];
    }));
  } catch {
    return {};
  }
}

/** Saves one episode and leaves every other episode's choices untouched. */
export function saveEpisodeVoices(storage: Storage, projectId: string, episodeId: string, voices: EpisodeVoiceChoice[]): Record<string, EpisodeVoiceChoice[]> {
  const next = { ...readEpisodeVoices(storage, projectId), [episodeId]: voices };
  storage.setItem(`${VOICE_KEY}:${projectId}`, JSON.stringify(next));
  return next;
}

export function clearEpisodeVoices(storage: Storage, projectId: string, episodeId: string): Record<string, EpisodeVoiceChoice[]> {
  const next = readEpisodeVoices(storage, projectId);
  delete next[episodeId];
  storage.setItem(`${VOICE_KEY}:${projectId}`, JSON.stringify(next));
  return next;
}

export interface RegenRecord {
  key: string;
  quoteId: string | null;
  maximumAmount: string | null;
  jobId: string | null;
}

export function readRegen(storage: Storage, lineInputRevisionId: string): RegenRecord | null {
  try {
    const parsed = JSON.parse(storage.getItem(`${REGEN_KEY}:${lineInputRevisionId}`) ?? "null") as RegenRecord | null;
    if (!parsed || typeof parsed.key !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

/** One idempotency key per line revision. A repeat confirmation reuses it and does not ask for a new quote. */
export function ensureRegenKey(storage: Storage, lineInputRevisionId: string): RegenRecord {
  const saved = readRegen(storage, lineInputRevisionId);
  if (saved) return saved;
  const created: RegenRecord = { key: crypto.randomUUID(), quoteId: null, maximumAmount: null, jobId: null };
  storage.setItem(`${REGEN_KEY}:${lineInputRevisionId}`, JSON.stringify(created));
  return created;
}

export function writeRegen(storage: Storage, lineInputRevisionId: string, record: RegenRecord): void {
  storage.setItem(`${REGEN_KEY}:${lineInputRevisionId}`, JSON.stringify(record));
}

export function catalogVoices(capabilities: SpeechCapabilities | null): CatalogVoiceChoice[] {
  if (!capabilities?.available) return [];
  return capabilities.voices.map((voice) => ({
    catalogVoiceId: voice.catalogVoiceId,
    name: voice.name,
    speedMin: voice.capabilities.speedMin,
    speedMax: voice.capabilities.speedMax,
  }));
}

interface StoryboardSource {
  ordinal: number;
  shotType: string;
  camera: string;
  action: string;
  dialogue: string | null;
  durationHint: string | null;
  plannedDurationMs: number | null;
  promptText: string;
  videoPrompt?: string | null;
  sourceScene: string;
  location: string | null;
  characters: Array<{ id: string; name: string; assetId?: string | null }>;
  candidates: Array<{ id?: string; kind: string; status: string; storageProvider?: StorageProvider }>;
  selectedAssetId: string | null;
}

export interface ShotSource {
  entityId: string;
  shotId?: string;
  /** Speech, images and takes bind to this revision. The shot id stays on entityId. */
  currentRevisionId?: string | null;
  storyboard?: StoryboardSource;
}

function speakerOf(binding: SpeechBinding | undefined, characters: Array<{ id: string; name: string; assetId?: string | null }>, catalog: SpeechVoice[]) {
  if (!binding) return { speakerId: "", speakerName: "对白" };
  const { speakerId, currentRevision: voice } = binding;
  const speakerName = speakerId === "narrator" ? "旁白" : characters.find((item) => item.id === speakerId)?.name ?? "角色";
  const match = catalog.find((entry) => entry.catalogVoiceId === voice.catalogVoiceId
    && entry.providerConfigurationId === voice.providerConfigurationId && entry.providerConfigurationVersion === voice.providerConfigurationVersion
    && entry.providerKey === voice.providerKey && entry.model === voice.model
    && entry.modelVersion === voice.modelVersion && entry.voiceId === voice.voiceId);
  return { speakerId, speakerName, catalogVoiceId: match?.catalogVoiceId };
}

export function assembleShot(
  episode: { id: string; episodeNo: number },
  source: ShotSource,
  bindings: SpeechBinding[],
  plan: SpeechPlanView | null,
  takes: SpeechTakesPage | null,
  catalog: SpeechVoice[] = [],
): BoardShot {
  const view = source.storyboard;
  const shotRevisionId = source.currentRevisionId || source.entityId;
  const image = imageOf(view ?? { selectedAssetId: null, candidates: [] });
  const characters = view?.characters.map((item) => item.name) ?? [];
  const sceneDescription = [view?.location, view?.sourceScene].filter((item): item is string => Boolean(item && item.trim())).join(" · ");
  const lines: BoardLine[] = [];
  const revision = plan?.currentRevision;
  if (revision) {
    for (const line of revision.lines) {
      const audio = matchLineAudio(line, takes?.items ?? [], takes?.selected ?? [], takes?.jobs ?? []);
      const binding = bindings.find((item) => item.currentRevision.id === line.speakerBindingRevisionId);
      const speaker = speakerOf(binding, view?.characters ?? [], catalog);
      lines.push({
        key: `${shotRevisionId}:${line.lineId}`,
        lineId: line.lineId,
        lineInputRevisionId: line.lineInputRevisionId,
        shotRevisionId,
        episodeId: episode.id,
        ...speaker,
        delivery: line.emotion === "neutral" ? "" : line.emotion,
        text: line.displayText,
        ...audio,
      });
    }
  }
  const dialogue = view?.dialogue?.trim() ?? "";
  if (lines.length === 0 && dialogue) {
    lines.push({
      key: `unassigned:${shotRevisionId}`,
      lineId: "",
      lineInputRevisionId: "",
      shotRevisionId,
      episodeId: episode.id,
      speakerId: "",
      speakerName: "本场对白 · 待分配",
      delivery: "",
      text: dialogue,
      assetId: null,
      durationMs: null,
      status: "unassigned",
    });
  }
  const scenePrompt = view?.promptText?.trim() ?? "";
  const videoPrompt = view?.videoPrompt?.trim() ?? "";
  return {
    shotRevisionId,
    plannedDurationMs: view?.plannedDurationMs ?? null,
    shotId: source.shotId ?? source.entityId,
    episodeId: episode.id,
    episodeNo: episode.episodeNo,
    sceneHeading: view?.sourceScene?.trim() || "未命名场",
    ordinal: view?.ordinal ?? 0,
    label: shotLabel(view?.action ?? "", view?.shotType ?? "", view?.ordinal ?? 0),
    shotType: view?.shotType?.trim() || "景别未写",
    camera: view?.camera?.trim() || "运镜未写",
    action: view?.action?.trim() || "动作还没有写入",
    sceneDescription: sceneDescription || "场景还没有写入",
    durationLabel: durationLabel(view?.plannedDurationMs, view?.durationHint),
    ambience: null,
    scenePrompt,
    videoPrompt,
    characters,
    characterOptions: view?.characters ?? [],
    location: view?.location ?? null,
    lines,
    imageStorage: view?.candidates.find(item => item.kind === "IMAGE" && item.id === view.selectedAssetId)?.storageProvider,
    ...image,
  };
}

export interface BoardLoaders {
  project: () => Promise<{ title?: string }>;
  episodes: () => Promise<{ items: Array<{ id: string; episodeNo: number; title?: string }> }>;
  scenes: (episodeId: string, cursor?: string) => Promise<{ items: Array<{ entityId?: string; id?: string }>; nextCursor?: string | null }>;
  shots: (episodeId: string, sceneId: string, cursor?: string) => Promise<{ items: ShotSource[]; nextCursor?: string | null }>;
  capabilities: () => Promise<SpeechCapabilities | null>;
  bindings: () => Promise<SpeechBinding[]>;
  plan: (shotRevisionId: string) => Promise<SpeechPlanView | null>;
  takes: (planRevisionId: string) => Promise<SpeechTakesPage | null>;
}

async function collect<T>(load: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string | null }>): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const result = await load(cursor);
    items.push(...result.items);
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
  }
  return items;
}

function idOf(item: { entityId?: string; id?: string }): string | null {
  return item.entityId ?? item.id ?? null;
}

/** Reads the saved script, shots and existing voice takes. A missing image or voice does not drop the shot. */
export async function loadBoard(loaders: BoardLoaders): Promise<CreatorBoard> {
  const [project, episodePage, capabilities, bindings] = await Promise.all([
    loaders.project(),
    loaders.episodes(),
    loaders.capabilities().catch(() => null),
    loaders.bindings().catch(() => [] as SpeechBinding[]),
  ]);
  const shots: BoardShot[] = [];
  const voices = catalogVoices(capabilities);
  const unavailable = !capabilities ? "暂时无法读取配音服务状态，请稍后刷新。"
    : !capabilities.available ? "配音服务暂未启用，请联系管理员。"
    : !voices.length ? "暂无可用音色，请联系管理员。" : null;
  let incomplete = false;
  for (const episode of episodePage.items) {
    const scenes = await collect((cursor) => loaders.scenes(episode.id, cursor));
    let ordinal = 0;
    for (const [sceneIndex, scene] of scenes.entries()) {
      const sceneId = idOf(scene);
      if (!sceneId) continue;
      const page = await collect((cursor) => loaders.shots(episode.id, sceneId, cursor));
      for (const source of page) {
        if (!source.entityId) continue;
        let plan: SpeechPlanView | null = null;
        let takes: SpeechTakesPage | null = null;
        const revisionId = source.currentRevisionId;
        if (revisionId) {
          try {
            plan = await loaders.plan(revisionId);
            if (plan?.currentRevision) takes = await loaders.takes(plan.currentRevision.id);
          } catch {
            incomplete = true;
          }
        }
        // A shot ordinal can restart in each scene. Number the episode once for both display and export.
        shots.push({
          ...assembleShot(episode, source, bindings, plan, takes, capabilities?.voices),
          sceneId, sceneNo: sceneIndex + 1, ordinal: ++ordinal,
        });
      }
    }
  }
  return {
    title: project.title?.trim() || "未命名作品",
    voiceAvailable: voices.length > 0,
    voiceNote: [unavailable, incomplete ? "部分对白的配音状态没有读到，对白和剧本仍在。" : null].filter(Boolean).join(" ") || null,
    shots,
    voices,
    voiceNames: Object.fromEntries(bindings.map(({ speakerId, currentRevision }) => [speakerId, currentRevision.name])),
  };
}
