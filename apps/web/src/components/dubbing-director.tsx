"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { withSession } from "../lib/site-session";
import { ApiError } from "../lib/studio-client";
import { assetContentUrl, playable, type BoardLine, type BoardShot, type CreatorBoard } from "../lib/creator-board";
import { buildDubbingArchive, chosen, emptyDraft, episodeCues, inspectRecording, putRecording, timecode, assessRecording,
  type Cue, type Direction, type DubbingDraft, type Slot } from "../lib/dubbing-project";
import { accessDraft, draftKey, memoryKey } from "../lib/dubbing-storage";
import { fetchBailianVoices, previewBailianVoice, previewDubbingVoice, synthesizeDubbing, type BailianVoiceCatalog } from "../lib/bailian-speech";
import { BoardHeader, BoardIcon as Icon, type BoardView } from "./board-navigation";
import { CreatorShell } from "./creator-shell";
import { DubbingGenerate } from "./dubbing-generate";
import { useDubbingPlayer, type PlayItem } from "./dubbing-player";
import { VoiceRecommendation } from "./voice-recommendation";
import base from "./creator-shot-board.module.css";
import s from "./dubbing-director.module.css";

type Props = {
  projectId: string; board: CreatorBoard | null; selected: BoardShot | null; error: string | null;
  onView: (view: BoardView) => void; onShot: (id: string) => void; onRetry: () => void;
};
type Cast = { id: string; name: string; assetId?: string | null };
type StudioView = {
  engine: "kokoro" | "bailian";
  available: boolean;
  reason: string | null;
  recommendationEnabled: boolean;
  generationEnabled: boolean;
  voices: Array<{ voiceId: string; name: string; description?: string; traits?: string[] }>;
};
function fetchStudio(projectId: string, signal: AbortSignal): Promise<StudioView | null> {
  return withSession(globalThis.fetch.bind(globalThis))(
    `/api/v1/projects/${encodeURIComponent(projectId)}/dubbing-studio`,
    { method: "GET", signal, credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } },
  ).then(async response => {
    if (!response.ok) return null;
    const body = await response.json().catch(() => null);
    if (body?.engine !== "kokoro" && body?.engine !== "bailian") return null;
    return {
      engine: body.engine, available: Boolean(body.available),
      reason: typeof body.reason === "string" ? body.reason : null,
      recommendationEnabled: body.recommendationEnabled !== false,
      generationEnabled: body.generationEnabled !== false,
      voices: Array.isArray(body.voices) ? body.voices : [],
    };
  }).catch(() => null);
}

async function rememberTake(projectId: string, cue: { key: string; speakerId: string; episodeId: string; shot: { episodeId: string; shotId: string } }, recording: { blob: Blob; durationMs: number }, voiceId: string, engine: "kokoro" | "bailian") {
  const bytes = new Uint8Array(await recording.blob.arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  const response = await withSession(globalThis.fetch.bind(globalThis))(
    `/api/v1/projects/${encodeURIComponent(projectId)}/dubbing-takes`,
    { method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        episodeId: cue.shot.episodeId || cue.episodeId, shotId: cue.shot.shotId, lineId: cue.key,
        characterId: cue.speakerId || "narrator", voiceId, engine,
        model: engine === "kokoro" ? "kokoro-multi-lang-v1_1" : "qwen-audio-3.1-tts-plus",
        adopted: true, durationMs: recording.durationMs, wavBase64: btoa(binary),
      }) },
  );
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(typeof body?.error?.message === "string" ? body.error.message : "正式录音没有保存到服务器。本机记录仍在。");
  }
}

async function rememberVoice(projectId: string, characterId: string, voiceId: string, speed: number, instruction: string, locked: boolean) {
  const response = await withSession(globalThis.fetch.bind(globalThis))(
    `/api/v1/projects/${encodeURIComponent(projectId)}/dubbing-voices`,
    { method: "PUT", credentials: "same-origin", cache: "no-store", redirect: "error",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ characterId, voiceId, speed, instruction, locked }) },
  );
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(typeof body?.error?.message === "string" ? body.error.message : "角色音色没有保存到服务器。");
  }
}

async function remoteVoices(projectId: string, signal: AbortSignal) {
  const response = await withSession(globalThis.fetch.bind(globalThis))(
    `/api/v1/projects/${encodeURIComponent(projectId)}/dubbing-voices`,
    { method: "GET", signal, credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } },
  );
  if (!response.ok) return [];
  const body = await response.json().catch(() => null);
  return Array.isArray(body?.voices) ? body.voices as Array<{ characterId?: string; voiceId?: string; locked?: boolean }> : [];
}

async function remoteTakes(projectId: string, signal?: AbortSignal) {
  const response = await withSession(globalThis.fetch.bind(globalThis))(
    `/api/v1/projects/${encodeURIComponent(projectId)}/dubbing-takes`,
    { method: "GET", signal, credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } },
  );
  if (!response.ok) return [];
  const body = await response.json().catch(() => null);
  return Array.isArray(body?.takes) ? body.takes as Array<{ id?: string; lineId?: string; voiceId?: string; adopted?: boolean }> : [];
}

async function remoteJobs(projectId: string, signal: AbortSignal) {
  const response = await withSession(globalThis.fetch.bind(globalThis))(
    `/api/v1/projects/${encodeURIComponent(projectId)}/dubbing-jobs`,
    { method: "GET", signal, credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } },
  );
  if (!response.ok) return [];
  const body = await response.json().catch(() => null);
  return Array.isArray(body?.jobs) ? body.jobs as Array<{ id: string; status: string; detached?: boolean; lines?: Array<{ status: string; error?: string }> }> : [];
}

async function previewKokoro(projectId: string, voiceId: string, cache: Map<string, Blob | null>, signal: AbortSignal) {
  const cached = cache.get(voiceId);
  if (cached) return cached;
  const response = await withSession(globalThis.fetch.bind(globalThis))(
    `/api/v1/projects/${encodeURIComponent(projectId)}/dubbing-speech`,
    { method: "POST", signal, credentials: "same-origin", cache: "no-store", redirect: "error",
      headers: { Accept: "audio/wav", "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ voiceId, sample: true }) },
  );
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(typeof body?.error?.message === "string" ? body.error.message : "Kokoro 试听失败，没有改用阿里云百炼。");
  }
  const audio = await response.blob();
  cache.set(voiceId, audio);
  return audio;
}
const padded = (n: number) => String(n).padStart(2, "0");
const slots = ["A", "B"] as const;

function Avatar({ actor, name }: { actor?: Cast; name: string }) {
  const [failed, setFailed] = useState(false);
  return <span className={s.avatar} aria-hidden="true">{actor?.assetId && !failed
    ? <img alt="" src={assetContentUrl(actor.assetId)} onError={() => setFailed(true)} /> : name.slice(0, 1)}</span>;
}

function Download({ blob, name }: { blob: Blob; name: string }) {
  return <button aria-label={"下载" + name} title="下载录音" onClick={() => download(blob, name)}><Icon name="download" size={16} /></button>;
}
function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function DubbingDirector({ projectId, board, selected, error, onView, onShot, onRetry }: Props) {
  const episode = selected?.episodeId;
  const shots = useMemo(() => board?.shots.filter(shot => shot.episodeId === episode) ?? [], [board, episode]);
  const [catalog, setCatalog] = useState<BailianVoiceCatalog>();
  const [studio, setStudio] = useState<StudioView | null>(null);
  const [openJob, setOpenJob] = useState<{ id: string; status: string; saved: number; total: number; error?: string; detached?: boolean } | null>(null);
  const [retry, setRetry] = useState(0);
  const [issue, setIssue] = useState("");
  const [savingError, setSavingError] = useState("");
  const [draft, setDraft] = useState(emptyDraft);
  const latest = useRef(draft);
  const writes = useRef(Promise.resolve());
  const [message, setMessage] = useState("");
  const [activeKey, setActiveKey] = useState("");
  const [filter, setFilter] = useState("");
  const [panel, setPanel] = useState<"ai" | "generate" | null>(null);
  const [choice, setChoice] = useState<Slot>();
  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [failedImage, setFailedImage] = useState("");
  const [advice, setAdvice] = useState("");
  const [basis, setBasis] = useState<string[]>(["当前未启用视频理解"]);
  const selectedRow = useRef<HTMLButtonElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const player = useDubbingPlayer(setMessage);
  const samples = useRef(new Map<string, Blob | null>());

  useEffect(() => {
    if (!episode) return;
    const controller = new AbortController();
    const { signal } = controller;
    setIssue("");
    void (async () => {
      const result = await fetchBailianVoices(projectId, signal);
      const studio = await fetchStudio(projectId, signal);
      const data = await accessDraft(draftKey(result.accountId, projectId, episode));
      const memory = await accessDraft(memoryKey(result.accountId, projectId)).catch(() => emptyDraft());
      if (signal.aborted) return;
      const voices = { ...data.voices };
      for (const [id, saved] of Object.entries(memory.voices)) if (saved.locked && !voices[id]) voices[id] = saved;
      if (studio?.engine) {
        const remote = await remoteVoices(projectId, signal);
        for (const saved of remote) {
          if (!saved.locked || !saved.characterId || !saved.voiceId) continue;
          const current = voices[saved.characterId];
          voices[saved.characterId] = { id: saved.voiceId, name: current?.name || saved.voiceId, locked: true };
        }
      }
      const merged = { ...data, voices };
      latest.current = merged;
      setDraft(current => {
        const next = { ...merged, cues: { ...merged.cues, ...current.cues } };
        latest.current = next;
        return next;
      });
      setCatalog(result);
      setStudio(studio);
      if (studio?.engine) {
        const jobs = await remoteJobs(projectId, signal);
        const pending = jobs.find(job => ["queued", "running", "partial", "cancelled", "failed"].includes(job.status)
          && (job.lines ?? []).some(line => line.status === "pending" || line.status === "failed"));
        if (!signal.aborted) setOpenJob(pending ? {
          id: pending.id, status: pending.status, detached: Boolean(pending.detached),
          saved: (pending.lines ?? []).filter(line => line.status === "done" || line.status === "skipped").length,
          total: pending.lines?.length ?? 0,
          error: pending.lines?.find(line => line.status === "failed")?.error,
        } : null);
        const savedTakes = await remoteTakes(projectId, signal);
        const chosenTakes = new Map<string, (typeof savedTakes)[number]>();
        for (const take of savedTakes) {
          if (!take.id || !take.lineId) continue;
          const current = chosenTakes.get(take.lineId);
          if (!current || take.adopted) chosenTakes.set(take.lineId, take);
        }
        for (const take of chosenTakes.values()) {
          if (!take.id || !take.lineId || signal.aborted) continue;
          const lineId = take.lineId;
          const local = merged.cues[lineId];
          if (local?.takes?.A || local?.takes?.B) continue;
          const audio = await withSession(globalThis.fetch.bind(globalThis))(
            `/api/v1/projects/${encodeURIComponent(projectId)}/dubbing-takes/${take.id}`,
            { method: "GET", signal, credentials: "same-origin", cache: "no-store", headers: { Accept: "audio/wav" } },
          );
          if (!audio.ok || signal.aborted) continue;
          const recording = await inspectRecording(await audio.blob(), take.voiceId || "配音", 1).catch(() => null);
          if (!recording || signal.aborted) continue;
          const direction = putRecording({}, recording);
          const saved = take.adopted ? { ...direction, selected: "A" as const } : direction;
          setDraft(current => {
            if (current.cues[lineId]?.takes?.A || current.cues[lineId]?.takes?.B) return current;
            const next = { ...current, cues: { ...current.cues, [lineId]: saved } };
            latest.current = next;
            return next;
          });
        }
      }
    })().catch((error: unknown) => {
      if (!signal.aborted) setIssue(error instanceof ApiError && error.code === "SERIES_MEDIA_NOT_ENABLED" ? "系列作品当前只开放文本创作。" : "未能读取音色或本机录音，请确认已登录并允许浏览器存储。");
    });
    return () => controller.abort();
  }, [projectId, episode, retry]);

  useEffect(() => {
    if (!openJob || openJob.detached || !["queued", "running"].includes(openJob.status)) return;
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      void remoteJobs(projectId, controller.signal).then(jobs => {
        const job = jobs.find(item => item.id === openJob.id);
        if (!job || controller.signal.aborted) return;
        const failed = job.lines?.find(line => line.status === "failed");
        setOpenJob({
          id: job.id, status: job.status, detached: Boolean(job.detached),
          saved: (job.lines ?? []).filter(line => line.status === "done" || line.status === "skipped").length,
          total: job.lines?.length ?? 0,
          error: failed?.error,
        });
        if (job.status === "done" || job.status === "partial" || job.status === "failed") setRetry(value => value + 1);
      }).catch(() => undefined);
    }, 1000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [openJob?.id, openJob?.status, openJob?.detached, projectId]);

  const accountChanged = useEffectEvent(() => {
    player.stop();
    samples.current.clear();
    latest.current = emptyDraft();
    setDraft(latest.current);
    setChoice(undefined);
    setFilter("");
    setCatalog(undefined);
    setIssue("账号或作品权限已变化，请重新读取。");
  });

  // Returning from another tab refreshes only the switches, never the edited draft or a paid operation in progress.
  const accountId = catalog?.accountId;
  useEffect(() => {
    if (!episode || !accountId || panel) return;
    let pending: AbortController | undefined;
    const refresh = async () => {
      pending?.abort();
      pending = new AbortController();
      const { signal } = pending;
      try {
        const next = await fetchBailianVoices(projectId, signal);
        const studio = await fetchStudio(projectId, signal);
        if (signal.aborted) return;
        if (next.accountId === accountId) {
          setCatalog(next);
          setStudio(studio);
          return;
        }
      } catch (error) {
        if (signal.aborted) return;
        if (!(error instanceof ApiError) || ![401, 403, 404].includes(error.status)) {
          setMessage("未能更新配音设置，请稍后刷新。");
          return;
        }
      }
      accountChanged();
    };
    window.addEventListener("focus", refresh);
    return () => { window.removeEventListener("focus", refresh); pending?.abort(); };
  }, [projectId, episode, accountId, panel]);

  useEffect(() => {
    if (!message) return;
    const id = window.setTimeout(() => setMessage(""), 3500);
    return () => window.clearTimeout(id);
  }, [message]);

  // Queue CAS writes per episode so fast typing cannot overwrite a completed take.
  function save(change: (current: DubbingDraft) => DubbingDraft) {
    if (!catalog || !episode || savingError) return Promise.reject(new Error("录音存储暂不可用"));
    const current = latest.current;
    const next = { ...change(current), revision: current.revision + 1 };
    latest.current = next;
    setDraft(next);
    const promise = writes.current.then(async () => {
      await accessDraft(draftKey(catalog.accountId, projectId, episode), next);
      const locked = Object.fromEntries(Object.entries(next.voices).filter(([, item]) => item.locked));
      if (!Object.keys(locked).length) return;
      const prior = await accessDraft(memoryKey(catalog.accountId, projectId));
      await accessDraft(memoryKey(catalog.accountId, projectId), { revision: prior.revision + 1, voices: { ...prior.voices, ...locked }, cues: {} });
    });
    writes.current = promise;
    void promise.catch(() => setSavingError("本机保存失败，可能存储已满或其他页面修改了本集。请先导出当前方案，再刷新。"));
    return promise;
  }
  function update(key: string, change: (previous: Direction) => Direction) {
    return save(current => ({ ...current, cues: { ...current.cues, [key]: change(current.cues[key] ?? {}) } }));
  }

  const { cues, durationMs } = useMemo(() => episodeCues(shots, draft), [shots, draft]);
  const actors = useMemo(() => {
    const map = new Map<string, Cast>();
    for (const shot of shots) {
      for (const person of shot.characterOptions ?? []) if (!map.has(person.id) || person.assetId) map.set(person.id, person);
      for (const item of shot.lines) if (item.speakerId && !map.has(item.speakerId)) map.set(item.speakerId, { id: item.speakerId, name: item.speakerName });
    }
    map.set("narrator", { id: "narrator", name: "旁白" });
    return map;
  }, [shots]);
  const speakers = [...actors.keys()].filter(id => cues.some(item => item.speakerId === id));
  const filtered = cues.filter(item => !filter || item.speakerId === filter);
  const cue = filtered.find(item => item.key === activeKey) ?? filtered.find(item => item.shot === selected) ?? filtered[0];
  const index = filtered.findIndex(item => item === cue);
  const direction = cue && draft.cues[cue.key];
  const takes = direction?.takes;
  const focus = choice && takes?.[choice] ? choice : direction?.selected ?? (takes?.A ? "A" : takes?.B ? "B" : undefined);
  const voices = studio?.engine === "kokoro"
    ? studio.voices.filter(item => item.voiceId).map(item => ({
      name: item.name, description: item.description || (item.traits ?? []).join("、") || "本地音色",
      locale: "zh-CN", voiceId: item.voiceId, catalogVoiceId: item.voiceId,
      providerConfigurationId: "00000000-0000-4000-8000-000000000001", providerConfigurationVersion: "1",
      providerKey: "local-kokoro", model: "kokoro-multi-lang-v1_1", modelVersion: "kokoro-multi-lang-v1_1", rightsRef: "local",
      speedMin: 0.7, speedMax: 1.4, capabilities: { emotions: item.traits ?? [], speedMin: 0.7, speedMax: 1.4, maxTextCharacters: 160 },
    }))
    : catalog?.available ? catalog.voices : [];
  const voice = voices.find(item => item.voiceId === (cue && draft.voices[cue.speakerId]?.id));
  const instruction = direction?.instruction ?? cue?.delivery ?? "";
  const speed = direction?.speed ?? 1;
  const activeRecording = focus && takes?.[focus];
  const adopted = cues.filter(item => chosen(draft.cues[item.key]) || playable(item));
  const percent = cues.length ? Math.round(adopted.length / cues.length * 100) : 0;
  const writeable = Boolean((catalog || studio) && !savingError);
  const available = studio ? studio.available : Boolean(catalog?.available);
  const unavailable = available ? null : studio?.engine === "kokoro"
    ? (studio.reason || "Kokoro 当前不可用，没有改用阿里云百炼。可导入录音。")
    : "阿里云百炼配音未启用，可导入录音。";
  const generationOff = studio ? studio.available && !studio.generationEnabled : Boolean(catalog?.available && !catalog.generationEnabled);
  const recommendationOff = studio ? studio.available && !studio.recommendationEnabled : Boolean(catalog?.available && !catalog.recommendationEnabled);
  const editorQuery = cue && new URLSearchParams({ focus: "shot", episode: String(cue.shot.episodeNo),
    scene: cue.shot.sceneId ?? "", shot: cue.shot.shotId });
  useEffect(() => {
    const row = selectedRow.current;
    const list = row?.parentElement;
    if (!row || !list) return;
    const box = row.getBoundingClientRect();
    const container = list.getBoundingClientRect();
    list.scrollTop += box.top - container.top - (container.height - box.height) / 2;
    list.scrollLeft += box.left - container.left;
  }, [cue?.key, filter, accountId]);
  useEffect(() => {
    if (cue && cue.shotRevisionId !== selected?.shotRevisionId) onShot(cue.shotRevisionId);
  }, [cue, selected, onShot]);

  function move(item?: Cue) {
    if (!item) return;
    setChoice(undefined);
    setActiveKey(item.key);
    onShot(item.shotRevisionId);
  }
  function select(item?: Cue) {
    player.stop();
    move(item);
  }
  function listen(whole: boolean) {
    if (player.key) { player.stop(); return; }
    const items: PlayItem[] = [];
    for (const item of whole ? adopted : cue ? [cue] : []) {
      const recording = whole ? chosen(draft.cues[item.key]) : activeRecording;
      const source = recording?.blob ?? (playable(item) && item.assetId ? assetContentUrl(item.assetId) : null);
      if (source) items.push({ key: item.key, source, onStart: whole ? () => { setFilter(""); move(item); } : undefined });
    }
    if (!items.length) { setMessage(whole ? "本集还没有采用的录音。" : "请先生成或导入录音。"); return; }
    player.play(items);
  }
  function setVoice(id: string) {
    const item = voices.find(entry => entry.voiceId === id);
    if (!cue || !item) return;
    player.stop();
    setPanel(null);
    void save(current => ({ ...current, voices: { ...current.voices, [cue.speakerId]: { id, name: item.name, locked: current.voices[cue.speakerId]?.locked } } }));
  }
  async function analyzeLine(confirmText: boolean, scope: "character" | "line" | "scene" | "episode" | "video" = "video") {
    if (!cue) return;
    setAdvice("正在分析角色与台词…");
    const sameEpisode = cues.filter(item => item.shot.episodeId === cue.shot.episodeId);
    const context = (scope === "episode" ? sameEpisode : scope === "character" ? sameEpisode.filter(item => item.speakerId === cue.speakerId) : [])
      .map(item => item.speakerName + "：" + item.text).join(" ").slice(0, 400);
    try {
      const response = await withSession(globalThis.fetch.bind(globalThis))(
        `/api/v1/projects/${encodeURIComponent(projectId)}/dubbing-director/analyze`,
        { method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify({
            confirmTextCost: confirmText, characterId: cue.speakerId, characterName: cue.speakerName, profile: "",
            line: cue.text, context, scene: scope === "line" ? "" : (cue.shot.action || ""), durationMs: cue.shot.plannedDurationMs ?? null,
            lockedVoiceId: draft.voices[cue.speakerId]?.locked ? voice?.voiceId : undefined,
            usedVoiceIds: Object.values(draft.voices).map(item => item.id).filter(id => id && id !== voice?.voiceId),
            exclude: [], disliked: [],
          }) },
      );
      const body = await response.json().catch(() => null);
      if (response.status === 409 && body?.error?.code === "DUBBING_TEXT_CONFIRMATION") {
        if (window.confirm("这次分析会调用文本模型，可能产生费用。确认后才会发送。")) return analyzeLine(true, scope);
        setAdvice("");
        return;
      }
      if (!response.ok) throw new Error(typeof body?.error?.message === "string" ? body.error.message : "这次没有得到音色推荐。");
      const result = body?.result;
      const basis = Array.isArray(result?.analysisBasis) && result.analysisBasis.length ? result.analysisBasis as string[] : ["角色与台词"];
      setBasis(basis.includes("视频画面") ? basis : [...basis, "目前仅使用剧本、角色及分镜分析"]);
      setAdvice(typeof result?.directorAdvice === "string" ? result.directorAdvice : "已根据角色与台词给出建议。");
    } catch (reason) {
      setAdvice("");
      setMessage(reason instanceof Error ? reason.message : "分析失败，请稍后重试。");
    }
  }
  function preview(voiceId: string, signal: AbortSignal) {
    const item = voices.find(entry => entry.voiceId === voiceId);
    if (!item) return Promise.resolve(null);
    if (studio?.engine === "kokoro") return previewKokoro(projectId, voiceId, samples.current, signal);
    if (studio?.engine === "bailian") return previewDubbingVoice(projectId, item, samples.current, signal);
    return previewBailianVoice(projectId, item, samples.current, signal);
  }
  function settings(item: BoardLine) {
    const saved = draft.cues[item.key];
    const selected = voices.find(entry => entry.voiceId === draft.voices[item.speakerId]?.id);
    return { voiceId: selected?.voiceId ?? "", voiceName: selected?.name, speed: saved?.speed ?? 1,
      instruction: saved?.instruction ?? item.delivery,
      hasAudio: Boolean(playable(item) || saved?.takes?.A || saved?.takes?.B), full: Boolean(saved?.takes?.A && saved.takes.B) };
  }
  async function add(item: BoardLine, blob: Blob, imported = false) {
    const options = settings(item);
    const take = await inspectRecording(blob, imported ? "导入录音" : options.voiceName ?? "", imported ? 1 : options.speed);
    const owner = cues.find(entry => entry.key === item.key);
    const notes = assessRecording(take, owner?.shot.plannedDurationMs ?? null);
    if (notes[0]) setMessage(notes[0]);
    const slot = latest.current.cues[item.key]?.takes?.A ? "B" : "A";
    await update(item.key, previous => putRecording(previous, take));
    if (selectedRow.current?.dataset.cue === item.key) setChoice(slot);
  }
  async function importTake(file?: File) {
    if (!cue || !file) return;
    setImporting(true);
    player.stop();
    try { await add(cue, file, true); }
    catch (e) { setMessage(e instanceof Error ? e.message : "无法导入录音"); }
    finally { setImporting(false); }
  }
  async function exportPlan() {
    if (!selected || !board) return;
    setExporting(true);
    try {
      const currentVoices: DubbingDraft["voices"] = {};
      for (const [actor, saved] of Object.entries(draft.voices)) {
        const current = voices.find(entry => entry.voiceId === saved.id);
        if (current) currentVoices[actor] = { id: saved.id, name: current.name };
      }
      const blob = await buildDubbingArchive(board.title, selected.episodeNo, cues, { ...draft, voices: currentVoices });
      download(blob, board.title + "-第" + selected.episodeNo + "集-配音方案.zip");
    } catch (e) { setMessage(e instanceof Error ? e.message : "导出失败，请重试。"); }
    finally { setExporting(false); }
  }
  function copy() {
    if (!cue) return;
    const value = [cue.speakerName + "：" + cue.text, voice?.name, "语速 " + speed.toFixed(2) + "×", instruction].filter(Boolean).join("\n");
    void Promise.resolve().then(() => navigator.clipboard.writeText(value))
      .then(() => setMessage("已复制试音指令"), () => setMessage("剪贴板不可用，请手动复制。"));
  }
  const mediaTime = player.key && player.key !== "sample" ? player.time : 0;
  const episodes = new Map(board?.shots.map(shot => [shot.episodeId, shot]));
  return <CreatorShell navigationMode="top" workbenchHeader={<BoardHeader projectId={projectId} title={board?.title ?? "创作工作台"}
    view="dubbing" onView={onView} actions={<>
      <button className={base.secondary} disabled={!adopted.length && !player.key} onClick={() => listen(true)}><Icon name="headphone" />{player.key ? "停止试听" : "整集试听"}</button>
      <button aria-label="导出方案" className={base.primary} disabled={!cues.length || exporting || !catalog} onClick={exportPlan}>
        <Icon name="download" /><span>{exporting ? "导出中" : "导出方案"}</span></button>
    </>} />}>
    <main className={base.page} aria-label="配音工作台">
      {message && <p className={base.toast} role="status">{message}</p>}
      {savingError && <p className={s.warning} role="alert">{savingError}</p>}
      {error || issue ? <div className={base.empty} role="alert"><p>{error || issue}</p>
        <button className={base.secondary} onClick={issue ? () => setRetry(n => n + 1) : onRetry}>重新读取</button></div>
        : !board || (episode && !catalog) ? <p role="status">正在读取本集对白和录音…</p>
        : !cue ? <section className={base.empty}><h2>本集暂无对白</h2>
          {[...episodes.values()].map(shot => <button className={base.secondary} key={shot.episodeId}
            onClick={() => { setFilter(""); onShot(shot.shotRevisionId); }}>第 {shot.episodeNo} 集</button>)}
          <button className={base.primary} onClick={() => onView("shots")}>返回分镜</button></section>
        : <div className={s.grid}>
          <aside className={s.list} aria-label="本集对白">
            <div className={s.listHead}><div className={s.row}><h2>本集对白</h2>
              {episodes.size > 1 && <select aria-label="切换集数" value={episode} onChange={event => {
                const next = episodes.get(event.target.value);
                if (next) onShot(board.shots.find(shot => shot.episodeId === next.episodeId)?.shotRevisionId ?? next.shotRevisionId);
              }}>{[...episodes.values()].map(shot => <option value={shot.episodeId} key={shot.episodeId}>第 {shot.episodeNo} 集</option>)}</select>}
              <small>{cues.length} 句</small></div>
              <div className={s.filters}>{["", ...speakers].map(id => <button key={id} aria-pressed={filter === id}
                onClick={() => { setFilter(id); select(cues.find(item => !id || item.speakerId === id)); }}>
                {id ? actors.get(id)?.name : "全部"}</button>)}</div>
            </div>
            <div className={s.queue}>{filtered.map(item => <button type="button" key={item.key} ref={item === cue ? selectedRow : undefined}
              data-cue={item.key} aria-current={item === cue} onClick={() => select(item)} className={s.line}>
              <span>{padded(item.number)}</span><Avatar actor={actors.get(item.speakerId)} name={item.speakerName} />
              <span className={s.lineData}><span className={s.row}><strong>{item.speakerName}</strong>
                <small>{item.startMs != null ? timecode(item.startMs) : "镜头 " + padded(item.shot.ordinal)}</small>
                {item === cue && <Icon name="wave" size={18} />}</span><span title={item.text}>{item.text}</span></span>
            </button>)}</div>
            <div className={s.total}><div className={s.row}><span>已采用 {adopted.length} / {cues.length}</span><span>{percent}%</span></div>
              <progress value={percent} max={100} /></div>
          </aside>
          <section className={s.preview} aria-label="对白预览">
            <div className={base.frameHead}><h2>第 {cue.shot.episodeNo} 集 / 镜头 {padded(cue.shot.ordinal)}</h2><span>9:16</span>
              <button aria-label="放大预览" onClick={() => frame.current?.requestFullscreen?.().catch(() => setMessage("当前浏览器不支持全屏"))}><Icon name="expand" /></button>
            </div>
            <div className={s.frame} ref={frame}>
              {cue.shot.imageAssetId && cue.shot.imageAssetId !== failedImage
                ? <img key={cue.shot.imageAssetId} alt={cue.shot.label} src={assetContentUrl(cue.shot.imageAssetId, cue.shot.imageStorage)}
                    onError={() => setFailedImage(cue.shot.imageAssetId ?? "")} />
                : <div className={base.placeholder}><Icon name="image" size={38} />{cue.shot.imageAssetId ? "图片暂不可用" : "暂无分镜图"}</div>}
              <strong>{cue.text}</strong>
              <input aria-label="录音播放进度" type="range" min="0" max="1" step="0.001" disabled={!player.duration || player.key === "sample"}
                value={player.key === "sample" || !player.duration ? 0 : mediaTime / player.duration} onChange={e => player.seek(Number(e.target.value))} />
            </div>
            <div className={s.player}>
              <button aria-label="上一句" disabled={index <= 0} onClick={() => select(filtered[index - 1])}><Icon name="left" /></button>
              <button className={base.play} aria-label={player.key ? "停止" : "播放本句"} onClick={() => listen(false)}><Icon name={player.key ? "pause" : "play"} /></button>
              <button aria-label="下一句" disabled={index + 1 === filtered.length} onClick={() => select(filtered[index + 1])}><Icon name="right" /></button>
              <span>{timecode((cue.startMs ?? 0) + mediaTime * 1000)}{durationMs != null && cue.startMs != null && " / " + timecode(durationMs).replace(/\.00$/, "")}</span>
              <Icon name="volume" size={18} /><input aria-label="音量" type="range" min="0" max="1" step="0.01" value={player.volume} onChange={e => player.adjust(Number(e.target.value))} />
            </div>
          </section>
          <section className={s.editor} aria-label="逐句调音">
            <div className={s.intro}>
              <div className={s.row}><h1><Icon name="mic" size={24} />AI 配音导演</h1>
          <small>第 {cue.number} 句</small>
          <small>{studio?.engine === "kokoro" ? "Kokoro · 本地" : studio?.engine === "bailian" || catalog?.available ? "阿里云百炼 · 云端" : "未启用"}</small></div>
              <div className={s.role}>
                <Avatar key={cue.speakerId} actor={actors.get(cue.speakerId)} name={cue.speakerName} />
                {(cue.status === "unassigned" || !cue.speakerId || direction?.assigned) ? <select aria-label="分配说话角色" value={cue.speakerId} disabled={!writeable || Boolean(takes?.A || takes?.B)}
                  onChange={event => {
                    const assigned = actors.get(event.target.value);
                    if (assigned) {
                      setFilter("");
                      void update(cue.key, data => ({ ...data, assigned: { id: assigned.id, name: assigned.name } }));
                    }
                  }}>
                  {!cue.speakerId && <option value="">选择说话角色</option>}
                  {[...actors.values()].map(actor => <option value={actor.id} key={actor.id}>{actor.name}</option>)}
                </select> : <strong>{cue.speakerName}</strong>}
                {(cue.delivery || cue.shot.action.length <= 6) && <span>{cue.delivery || cue.shot.action}</span>}
                {playable(cue) && <button className={s.text} onClick={() => {
                  if (player.key === "original") player.stop();
                  else if (cue.assetId) player.play([{ key: "original", source: assetContentUrl(cue.assetId) }]);
                }}><Icon name={player.key === "original" ? "pause" : "play"} size={15} />原音</button>}
              </div>
              <div className={s.words}><strong>{cue.text}</strong>
                <a title="在原分镜编辑对白" aria-label="编辑本镜对白" href={"/projects/" + projectId + "?" + editorQuery?.toString()}><Icon name="edit" /></a>
              </div>
            </div>
            <div className={s.section}>
              <div className={s.row}><h3>{studio?.engine === "kokoro" ? "Kokoro 音色" : "百炼音色"}</h3>
                <button className={s.ai} disabled={!writeable || !cue.speakerId || !voices.length || recommendationOff}
                  title={recommendationOff ? "AI 推荐已关闭，可手动更换音色" : undefined}
                  onClick={() => { player.stop(); setPanel("ai"); }}><Icon name="spark" size={18} />AI 推荐</button>
                <label className={s.switcher}>更换音色<Icon name="right" size={15} />
                  <select aria-label="更换音色" value={voice?.voiceId ?? ""} disabled={!writeable || !cue.speakerId || !voices.length}
                    onChange={event => setVoice(event.target.value)}>
                    <option disabled value="">选择本集角色音色</option>
                    {voices.map(item => <option key={item.voiceId} value={item.voiceId}>{item.name} · {item.description}</option>)}
                  </select>
                </label>
              </div>
              <div className={s.analyses}>
                <button className={s.text} disabled={!writeable || !cue.speakerId || recommendationOff} onClick={() => void analyzeLine(false, "character")}>分析当前角色</button>
                <button className={s.text} disabled={!writeable || !cue.speakerId || recommendationOff} onClick={() => void analyzeLine(false, "line")}>分析当前台词</button>
                <button className={s.text} disabled={!writeable || !cue.speakerId || recommendationOff} onClick={() => void analyzeLine(false, "scene")}>分析当前场景</button>
                <button className={s.text} disabled={!writeable || !cue.speakerId || recommendationOff} onClick={() => void analyzeLine(false, "episode")}>分析整集</button>
                <button className={s.ai} disabled={!writeable || !cue.speakerId || recommendationOff}
                  onClick={() => { player.stop(); void analyzeLine(false, "video"); }}>分析视频</button>
              </div>
              <div className={s.voice}>
                <span><Icon name="wave" size={24} /></span>
                {voice ? <><strong>{voice.name}</strong><small>中文 · {voice.description}</small>
                  <button className={s.text} onClick={() => player.key === "sample" ? player.stop() :
                    void player.sample(signal => preview(voice.voiceId, signal))}>
                    <Icon name={player.key === "sample" ? "pause" : "play"} size={16} />{player.key === "sample" ? "停止试听" : "试听样音"}
                  </button></> : <span>{unavailable ?? (!cue.speakerId ? "请先选择说话角色" : "为" + cue.speakerName + "选择本集音色")}</span>}
              </div>
              <div className={s.advice}>
                <strong>导演建议</strong>
                <p>{advice || "分析后显示建议。目前仅使用剧本、角色及分镜，没有观看视频。"}{advice ? "依据：" + basis.join("、") + "。" : ""}</p>
              </div>
              {openJob && <div className={s.advice}>
                <strong>配音任务 {openJob.detached ? "执行已中断" : openJob.status === "cancelled" ? "已停止" : openJob.status === "running" || openJob.status === "queued" ? "进行中" : "未完成"}</strong>
                <p>已保存 {openJob.saved} / {openJob.total} 句。已完成的台词不会重新生成。</p>
                {openJob.detached && <p>执行进程已不在。可以继续未完成的句子，或取消。不会自动重新开始。</p>}
                {openJob.error && <p role="alert">{openJob.error}</p>}
                <button type="button" onClick={() => void withSession(globalThis.fetch.bind(globalThis))(`/api/v1/projects/${projectId}/dubbing-jobs/${openJob.id}/resume`, { method: "POST", credentials: "same-origin" }).then(async response => {
                  if (!response.ok) {
                    const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
                    setOpenJob(current => current ? { ...current, error: body?.error?.message || "任务仍在执行，没有再次开始。" } : current);
                    return;
                  }
                  setRetry(value => value + 1);
                })}>继续未完成任务</button>
                <button type="button" onClick={() => void withSession(globalThis.fetch.bind(globalThis))(`/api/v1/projects/${projectId}/dubbing-jobs/${openJob.id}/cancel`, { method: "POST", credentials: "same-origin" }).then(() => setOpenJob(current => current ? { ...current, status: "cancelled" } : current))}>取消任务</button>
              </div>}
              {panel === "ai" && !recommendationOff && <VoiceRecommendation projectId={projectId} inline
                line={cue} lines={cues} shots={shots} voices={voices} priced={studio?.engine !== "kokoro"}
                currentVoiceId={voice?.voiceId} instruction={instruction} speed={speed} onChoose={setVoice} onClose={() => setPanel(null)}
                onPreview={preview} />}
              <label className={s.lock}>跨集锁定音色
                <input type="checkbox" role="switch" aria-label="跨集锁定音色" checked={Boolean(draft.voices[cue.speakerId]?.locked)} disabled={!voice || !writeable}
                  onChange={event => {
                    if (!voice) return;
                    const locked = event.target.checked;
                    void save(current => ({ ...current, voices: { ...current.voices, [cue.speakerId]: { id: voice.voiceId, name: voice.name, locked } } }));
                    if (studio?.engine) void rememberVoice(projectId, cue.speakerId, voice.voiceId, speed, instruction, locked).catch(error => {
                      setMessage(error instanceof Error ? error.message : "角色音色没有保存到服务器。本机记录仍在。");
                    });
                  }} />
              </label>
            </div>
            <div className={s.section}>
              <div className={s.row}><h3>表演指导</h3><small>{studio?.engine === "kokoro" ? "只保存在本机，不传给 Kokoro" : unavailable ? "仅保存在本机" : generationOff ? "一键配音已关闭" : "生成时发送至百炼"}</small>
                <button className={s.text} disabled={!writeable} onClick={() => void update(cue.key, data => ({ ...data, speed: 1, instruction: undefined }))}>
                  <Icon name="reset" size={18} />重置</button></div>
              <textarea aria-label="表演指令" maxLength={500} disabled={!writeable} placeholder="例如，压低声音，语气紧张，重读最后两个字" value={instruction}
                onChange={e => { const instruction = e.target.value; void update(cue.key, data => ({ ...data, instruction })); }} />
              <label className={s.rate}>语速<input type="range" min={voice?.speedMin ?? 0.7} max={voice?.speedMax ?? 1.4} step="0.01" aria-label="语速"
                disabled={!writeable} value={speed} onChange={e => { const speed = Number(e.target.value); void update(cue.key, data => ({ ...data, speed })); }} />
                <span>{speed.toFixed(2)}×</span></label>
            </div>
            <div className={s.section}>
              <div className={s.row}><h3>录音对比</h3>
                <input ref={input} type="file" hidden accept="audio/*" onChange={event => {
                  const file = event.target.files?.[0]; event.target.value = ""; void importTake(file);
                }} />
                <button className={s.text} disabled={!writeable || importing || Boolean(takes?.A && takes.B)} onClick={() => input.current?.click()}>
                  <Icon name="upload" size={18} />{importing ? "正在导入" : "导入录音"}</button></div>
              {slots.map(slot => {
                const take = takes?.[slot];
                const playing = player.key === cue.key && focus === slot;
                if (!take) return <div key={slot} className={s.blank}><b>{slot} 版</b>等待生成或导入录音</div>;
                return <div key={slot} className={s.take} data-focus={focus === slot}>
                  <button aria-label={(playing ? "停止" : "播放") + slot + "版"} className={s.round} onClick={() => {
                    setChoice(slot);
                    if (playing) player.stop();
                    else player.play([{ key: cue.key, source: take.blob }]);
                  }}><Icon name={playing ? "pause" : "play"} size={17} /></button>
                  <label title={take.voiceName + " " + take.speed.toFixed(2) + "×"}>
                    <b>{slot} 版</b>
                    <span className={s.peaks} aria-hidden="true">{take.peaks.map((value, i) => <i key={i} style={{ height: 3 + 26 * value }} />)}</span>
                    <span>{(take.durationMs / 1000).toFixed(2)} 秒</span>
                    <input type="radio" name="candidate" aria-label={slot + " 版"} checked={focus === slot}
                      onChange={() => { player.stop(); setChoice(slot); }} />
                  </label>
                </div>;
              })}
              <div className={s.tools}><small>{direction?.selected ? "已采用 " + direction.selected + " 版 · " : ""}{studio?.engine ? "正式录音会保存到服务器" : "仅存此浏览器"}</small>
                {activeRecording && focus && <>
                  <Download blob={activeRecording.blob} name={padded(cue.number) + "-" + focus + "." +
                    (activeRecording.blob.type.split("/")[1]?.replace("x-", "").replace("mpeg", "mp3").replace("mp4", "m4a") ?? "wav")} />
                  <button aria-label={"移除 " + focus + " 版"} onClick={() => {
                    if (!window.confirm("移除本机第 " + cue.number + " 句的 " + focus + " 版录音？此操作无法撤销。")) return;
                    player.stop();
                    setChoice(undefined);
                    void update(cue.key, data => {
                      const remaining = { ...data.takes };
                      delete remaining[focus];
                      return { ...data, takes: remaining, selected: data.selected === focus ? undefined : data.selected };
                    });
                  }}>移除 {focus} 版</button>
                </>}
              </div>
            </div>
            <div className={s.actions}>
              <button className={base.secondary} onClick={copy}><Icon name="copy" size={18} /><span>复制<span className={s.longCopy}>试音</span>指令</span></button>
              <button className={base.secondary} disabled={!writeable || !focus || direction?.selected === focus}
                onClick={() => {
                  if (!focus || !activeRecording) return;
                  const recording = activeRecording;
                  const engine = studio?.engine;
                  const voiceId = voice?.voiceId || "imported";
                  void update(cue.key, data => ({ ...data, selected: focus })).then(() => {
                    if (engine) return rememberTake(projectId, cue, recording, voiceId, engine);
                  }).catch(error => setMessage(error instanceof Error ? error.message : "正式录音没有保存到服务器。本机记录仍在。"));
                }}>
                <Icon name="check" size={18} />{focus ? (direction?.selected === focus ? "已采用 " : "采用 ") + focus + " 版" : "采用录音"}</button>
              <button className={base.secondary} disabled={!writeable || !voice} onClick={() => {
                if (!voice || !cue) return;
                void save(current => ({ ...current, voices: { ...current.voices, [cue.speakerId]: { id: voice.voiceId, name: voice.name, locked: true } } }));
                if (studio?.engine) void rememberVoice(projectId, cue.speakerId, voice.voiceId, speed, instruction, true).catch(error => {
                  setMessage(error instanceof Error ? error.message : "角色音色没有保存到服务器。本机记录仍在。");
                });
              }}>采用音色</button>
              <button className={base.primary} disabled={!writeable || importing || generationOff} onClick={() => { player.stop(); setPanel("generate"); }}>
                <Icon name="mic" size={18} />一键配音</button>
            </div>
          </section>
          {panel === "generate" && <DubbingGenerate projectId={projectId} line={cue} lines={cues}
            available={(studio ? studio.generationEnabled : Boolean(catalog?.generationEnabled)) && writeable}
            local={studio?.engine === "kokoro"} synthesize={studio?.engine ? synthesizeDubbing : undefined}
            note={savingError || unavailable} settings={settings} onGenerated={add} onClose={() => setPanel(null)} />}
        </div>}
    </main>
  </CreatorShell>;
}
