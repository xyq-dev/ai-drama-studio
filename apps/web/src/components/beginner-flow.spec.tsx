// @vitest-environment happy-dom
// Simulated interface tests. fetch is mocked; the real step panes are mounted. No browser or backend runs here.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BeginnerFlow } from "./beginner-flow";

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

function story(reviewStatus: string) {
  return { id: "story-1", revisionNo: 1, content: { text: "夜班店员守住记录" }, reviewStatus, freshnessStatus: "CURRENT",
    reviewVersion: 1, staleReason: null, staleFromRef: null, reviewNote: null };
}

function episode(no: number, review: string | null) {
  return { id: `episode-${no}`, episodeNo: no, title: `第${no}集`, rowVersion: 1, currentScriptRevisionId: review ? `script-${no}` : null,
    approvedScriptRevisionId: review === "APPROVED" ? `script-${no}` : null, currentScriptReviewStatus: review,
    currentScriptFreshnessStatus: review ? "CURRENT" : null };
}

function automatic(...states: Array<"pending" | "saved" | "conflict">) {
  return { runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", projectId: P1, state: "completed", quality: "passed",
    episodeCount: states.length, storySave: "saved", storyRevisionId: "story-1", packageStatus: "ready",
    stages: states.map((scriptSave, index) => ({
      stageKey: `episode:${index + 1}`, kind: "episode", state: "completed", scriptSave,
      scriptRevisionId: scriptSave === "saved" ? `script-${index + 1}` : null,
    })) };
}

interface World {
  title: string;
  story: ReturnType<typeof story> | null;
  episodes: ReturnType<typeof episode>[];
  hold?: Promise<void>;
  /** Holds every episode media read until released. */
  mediaHold?: Promise<void>;
  runs?: unknown[];
  composites?: Record<string, Array<{ status: string; reviewStatus: string }>>;
  legacyCompositesOff?: boolean;
  candidates?: Record<string, unknown[]>;
  /** Fail the project read this many times first. */
  projectFailures?: number;
  scenesFail?: () => boolean;
  characters?: unknown[];
  locations?: unknown[];
  /** Revisions answered for a character or location id. */
  revisions?: Record<string, unknown>;
  scenes?: unknown[];
  /** The work's latest automatic creation run (GET /auto-runs/latest). */
  autoRun?: unknown;
  place?: (init: RequestInit) => Promise<Response>;
  scriptText?: string;
  /** More fields of the project record (writingMode, episodeCount). */
  project?: Record<string, unknown>;
}

/** GET /providers/capabilities: a compose switch object, a failure status, or the default (both on). */
let capabilities: { compose: { shot: boolean; episode: boolean } } | number = { compose: { shot: true, episode: true } };
/** Capability answers taken in order before the default; each is awaited (to hold or answer late). */
let capabilityQueue: Array<(signal?: AbortSignal) => Promise<Response>> = [];
let capabilityReads = 0;
/** The abort signal of each capability read, in order. */
let capabilitySignals: Array<AbortSignal | undefined> = [];

function capabilityAnswer(value: { shot: boolean; episode: boolean } | number): Response {
  return typeof value === "number"
    ? json({ error: { code: "UNAVAILABLE", message: "暂时不可用" } }, value)
    : json({ providerKey: "mock", capability: "mock.generate", outcomes: [], compose: value });
}

function install(worlds: Record<string, World>) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const path = String(input).split("?")[0] ?? "";
    calls.push(`${init?.method ?? "GET"} ${String(input)}`);
    if (path === "/api/v1/providers/capabilities") {
      capabilityReads += 1;
      capabilitySignals.push(init?.signal ?? undefined);
      const queued = capabilityQueue.shift();
      if (queued) return queued(init?.signal ?? undefined);
      return typeof capabilities === "number"
        ? json({ error: { code: "UNAVAILABLE", message: "暂时不可用" } }, capabilities)
        : json({ providerKey: "mock", capability: "mock.generate", outcomes: [], ...capabilities });
    }
    const id = Object.keys(worlds).find((key) => path.includes(key));
    const world = id ? worlds[id] : undefined;
    if (world?.hold && path === `/api/v1/projects/${id}`) await world.hold;
    if (!world) return json({ items: [], nextCursor: null });
    if (path === `/api/v1/projects/${id}` && init?.method === "PATCH") {
      const { title } = JSON.parse(String(init.body)) as { title: string };
      world.title = title;
      return json({ id, title, version: 4 });
    }
    if (path === `/api/v1/projects/${id}`) {
      if (world.projectFailures && world.projectFailures > 0) {
        world.projectFailures -= 1;
        return json({ error: { code: "INTERNAL", message: "暂时失败" } }, 500);
      }
      return json({ id, title: world.title, premise: "梗概", version: 3, status: "ACTIVE", ...world.project });
    }
    if (path.endsWith("/auto-runs/latest")) return json({ run: world.autoRun ?? null });
    if (world.place && path.includes("/auto-runs/") && path.endsWith("/scripts") && init?.method === "POST") return world.place(init);
    if (world.scriptText && path.endsWith("/episodes/episode-1/scripts")) {
      return json({ items: [{ ...story("DRAFT"), id: "script-1", sourceStoryRevisionId: "story-1", content: { text: world.scriptText } }], nextCursor: null });
    }
    if (path.endsWith("/episodes")) return json({ items: world.episodes });
    if (path.endsWith("/stories")) return json({ items: world.story ? [world.story] : [], nextCursor: null });
    if (path.endsWith("/workflow-runs")) return json(world.runs ?? []);
    const episodeId = path.split("/episodes/")[1]?.split("/")[0] ?? "";
    if (path.endsWith("/compose-candidates")) {
      if (world.mediaHold) await world.mediaHold;
      return json({ items: world.candidates?.[episodeId] ?? [], nextCursor: null });
    }
    if (path.endsWith("/composites")) {
      if (world.mediaHold) await world.mediaHold;
      if (world.legacyCompositesOff) return json({ error: { code: "CONFIGURATION_ERROR", message: "Episode compose is not enabled" } }, 400);
      return json({ items: world.composites?.[episodeId] ?? [], nextCursor: null });
    }
    if (path.endsWith("/scenes") && world.scenesFail?.()) return json({ error: { code: "INTERNAL", message: "boom" } }, 500);
    if (path.endsWith("/scenes") && world.scenes) return json({ items: world.scenes, nextCursor: null });
    const revisionOf = /\/(?:characters|locations|scenes)\/([^/]+)\/revisions$/.exec(path)?.[1];
    if (revisionOf && world.revisions?.[revisionOf]) return json(world.revisions[revisionOf]);
    if (path.endsWith("/characters")) return json({ items: world.characters ?? [], nextCursor: null });
    if (path.endsWith("/locations")) return pageOf(world.locations ?? [], String(input));
    return json({ items: [], nextCursor: null });
  }));
  return calls;
}

/** Twenty items a page, like the API default; readPages asks for 50. */
function pageOf(items: unknown[], url: string): Response {
  const query = new URL(url, "http://local").searchParams;
  const limit = Number(query.get("limit") ?? 20);
  const start = Number(query.get("cursor") ?? 0);
  const next = start + limit < items.length ? String(start + limit) : null;
  return json({ items: items.slice(start, start + limit), nextCursor: next });
}

beforeEach(() => {
  capabilities = { compose: { shot: true, episode: true } };
  capabilityQueue = [];
  capabilityReads = 0;
  capabilitySignals = [];
  window.history.replaceState(null, "", `/projects/${P1}/create`);
  Element.prototype.scrollIntoView = vi.fn();
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
});

afterEach(async () => {
  cleanup();
  // Sequential reads started before unmount finish against the stub, not the network.
  await new Promise((done) => setTimeout(done, 30));
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

describe("beginner flow", () => {
  it("renames from the creator heading and displays the saved title after reopening", async () => {
    const calls = install({ [P1]: { title: "旧名字", story: null, episodes: [] } });
    const first = render(<BeginnerFlow projectId={P1} />);
    fireEvent.click(await screen.findByRole("button", { name: "修改作品名" }));
    fireEvent.change(screen.getByLabelText("作品名"), { target: { value: "最后一班车" } });
    fireEvent.click(screen.getByRole("button", { name: "保存作品名" }));
    await screen.findByRole("heading", { name: "最后一班车" });
    first.unmount();
    render(<BeginnerFlow projectId={P1} />);
    await screen.findByRole("heading", { name: "最后一班车" });
    expect(calls.filter(call => call.startsWith("PATCH "))).toEqual([`PATCH /api/v1/projects/${P1}`]);
  });

  it("reopens the approved script only after its text and versions arrive", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=script`);
    install({ [P1]: { title: "最后一班车", story: story("APPROVED"), episodes: [episode(1, "APPROVED")],
      project: { episodeCount: 1 } } });
    const saved = "雨夜，少年追上末班车。\n少年：师傅，照片还给您。";
    const fetchPage = globalThis.fetch;
    let scriptRead = Promise.resolve();
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      if (!input.endsWith("/scripts")) return fetchPage(input, init);
      await scriptRead;
      return json({ items: [{
        ...story("APPROVED"), id: "script-1", sourceStoryRevisionId: "story-1", content: { text: saved },
      }], nextCursor: null });
    });
    const first = render(<BeginnerFlow projectId={P1} />);
    await screen.findByDisplayValue(saved, { normalizer: value => value });
    first.unmount();

    let release!: () => void;
    scriptRead = new Promise(resolve => { release = resolve; });
    render(<BeginnerFlow projectId={P1} />);
    await screen.findByText("正在读取剧本…");
    expect(screen.queryByLabelText("正文")).toBeNull();
    expect(screen.queryByText("没有历史版本")).toBeNull();
    expect(screen.queryByText("只有一个版本，无法比较。")).toBeNull();
    await act(async () => { release(); });
    expect((await screen.findByLabelText("正文") as HTMLTextAreaElement).value).toBe(saved);
    expect(screen.queryByText(/第 1 版 · .*当前/)).toBeNull();
    expect(screen.queryByRole("link", { name: "去配音" })).toBeNull();
    expect(screen.getByText("保存状态：没有未保存的修改")).toBeTruthy();
    expect(screen.getByRole("link", { name: "从定稿制作分镜" }).getAttribute("href"))
      .toBe(`/projects/${P1}?focus=script&episode=1&fromScript=script-1#storyboard-plan`);
  });

  it("opens directly on the text and keeps the review and version tools out of the editor", async () => {
    const calls = install({ [P1]: { title: "夜班", story: story("DRAFT"), episodes: [] } });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("heading", { name: "第 1 步 · 定故事" })).toBeTruthy();
    for (const label of ["你需要决定", "提交审核", "版本", "高级 JSON", "检查并确认当前版本", "保存新版本", "比较"]) {
      expect(screen.queryByText(label)).toBeNull();
    }
    expect(screen.getAllByText(/待确认/).length).toBeGreaterThan(0);
    expect(window.location.search).toBe("?step=story");
    // Step buttons keep their title in the accessible name even where the title text is hidden (390px).
    expect(screen.getByRole("button", { name: "第 1 步 定故事：待确认" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "第 4 步 试一段：未开始" })).toBeTruthy();
    // The existing story editor is mounted, not a copy.
    expect(await screen.findByRole("heading", { name: "故事" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "确认故事，写剧本" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "单句试音" })).toBeTruthy();
    expect(calls.every(call => call.startsWith("GET "))).toBe(true);
    expect(screen.getByRole("link", { name: "高级编辑" }).getAttribute("href")).toBe(`/projects/${P1}?focus=story`);
  });

  it("confirms the visible story and opens the already generated script in one click", async () => {
    const place = vi.fn(async (init: RequestInit) => {
      expect(JSON.parse(String(init.body))).toEqual({ acceptStoryChanged: false });
      world.episodes = [episode(1, "DRAFT")];
      world.scriptText = "少年：我赶上了！";
      return json({ run: automatic("saved") });
    });
    const world: World = { title: "夜班", story: story("DRAFT"), episodes: [], autoRun: automatic("pending"), place };
    install({ [P1]: world });
    const read = globalThis.fetch;
    const writes: unknown[] = [];
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (!path.endsWith("/stories/story-1/review")) return read(path, init);
      const { to, expectedReviewVersion } = JSON.parse(String(init?.body));
      writes.push([new Headers(init?.headers).get("If-Match"), to, expectedReviewVersion]);
      if (to === "APPROVED") world.story = story("APPROVED");
      return json({ rowVersion: 3 + writes.length, reviewVersion: expectedReviewVersion + 1 });
    });
    render(<BeginnerFlow projectId={P1} />);
    const confirm = await screen.findByRole("button", { name: "确认故事并写入剧本" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await screen.findByDisplayValue("少年：我赶上了！");
    expect(writes).toEqual([["3", "IN_REVIEW", 1], ["4", "APPROVED", 2]]);
    expect(place).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe("?step=script");
  });

  it("saves an edit and confirms only its returned revision, never the earlier AI package", async () => {
    const world: World = { title: "夜班", story: story("DRAFT"), episodes: [], autoRun: automatic("pending") };
    const calls = install({ [P1]: world });
    const read = globalThis.fetch;
    const writes: unknown[] = [];
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (init?.method !== "POST" || !path.includes("/stories")) return read(path, init);
      const body = JSON.parse(String(init.body));
      writes.push([path.split("/stories")[1], new Headers(init.headers).get("If-Match"), body.to ?? body.content.text]);
      if (path.endsWith("/stories")) return json({ revisionId: "edited", rowVersion: 4 });
      if (body.to === "APPROVED") {
        world.story = { ...story("APPROVED"), id: "edited", content: { text: "换个开头" } };
        world.episodes = [episode(1, null)];
      }
      return json({ rowVersion: 3 + writes.length, reviewVersion: body.expectedReviewVersion + 1 });
    });
    render(<BeginnerFlow projectId={P1} />);
    await screen.findByTestId("auto-run-entry");
    fireEvent.change(await screen.findByLabelText("正文"), { target: { value: "换个开头" } });
    fireEvent.click(screen.getByRole("button", { name: "确认故事，写剧本" }));
    await screen.findByRole("heading", { name: "第 1 集剧本" });
    expect(writes).toEqual([["", "3", "换个开头"], ["/edited/review", "4", "IN_REVIEW"], ["/edited/review", "5", "APPROVED"]]);
    expect(calls.some(call => call.startsWith("POST ") && call.includes("/auto-runs/"))).toBe(false);
  });

  it.each([409, 200])("stops after a conflict or incomplete receipt (%i) without advancing", async status => {
    install({ [P1]: { title: "夜班", story: story("DRAFT"), episodes: [] } });
    const read = globalThis.fetch;
    const review = vi.fn(() => json({ rowVersion: 4 }, status));
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => path.endsWith("/review") ? review() : read(path, init));
    render(<BeginnerFlow projectId={P1} />);
    fireEvent.click(await screen.findByRole("button", { name: "确认故事，写剧本" }));
    await screen.findByText(/确认未完成/);
    expect(review).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe("?step=story");
    expect((screen.getByRole("button", { name: "确认故事，写剧本" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("fills a blank story from the project premise without writing to the server", async () => {
    const calls = install({ [P1]: { title: "夜班", story: null, episodes: [] } });
    render(<BeginnerFlow projectId={P1} />);
    fireEvent.click(await screen.findByRole("button", { name: "填入作品简介" }));
    expect((screen.getByLabelText("正文") as HTMLTextAreaElement).value).toBe("梗概");
    expect(calls.every(call => call.startsWith("GET "))).toBe(true);
    expect(screen.queryByRole("button", { name: "填入作品简介" })).toBeNull();
  });

  it("reads the first dialogue with an installed Chinese voice, including when Bailian is disabled", async () => {
    const local = { localService: true, lang: "zh-CN" };
    const speak = vi.fn();
    const synth = Object.assign(new EventTarget(), {
      getVoices: () => [{ localService: false, lang: "zh-CN" }, local], speak, cancel: vi.fn(),
    });
    vi.stubGlobal("speechSynthesis", synth);
    vi.stubGlobal("SpeechSynthesisUtterance", class { constructor(public text: string) {} });
    const calls = install({ [P1]: { title: "夜班", story: story("DRAFT"), episodes: [] } });
    const read = globalThis.fetch;
    vi.stubGlobal("fetch", (path: string, init: RequestInit) => path.endsWith("/bailian-speech") && init.method === "GET"
      ? Promise.resolve(json({ available: false, voices: [], catalogVersion: "qwen-audio-3.1-tts-plus", accountId: "creator" }))
      : read(path, init));
    render(<BeginnerFlow projectId={P1} />);
    fireEvent.change(await screen.findByLabelText("正文"), { target: { value: "夜。\n阿晴：爸，你看见了吗？" } });
    fireEvent.click(screen.getByRole("button", { name: "单句试音" }));
    await screen.findByText("百炼配音未开启。");
    expect(speak).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /本机朗读/ }));
    expect(speak).toHaveBeenCalledWith(expect.objectContaining({ voice: local, text: "爸，你看见了吗？" }));
    expect(calls.every(call => call.startsWith("GET "))).toBe(true);
  });

  it("opens dubbing on this episode's first current dialogue and ignores silent or stale shots", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=script`);
    install({ [P1]: { title: "夜班", story: story("APPROVED"), episodes: [episode(1, null), episode(2, "APPROVED")] } });
    const read = globalThis.fetch;
    const episodePath = `/api/v1/projects/${P1}/episodes/episode-2`;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (path === episodePath + "/scripts") return json({ items: [{ ...story("APPROVED"), id: "script-2",
        sourceStoryRevisionId: "story-1" }], nextCursor: null });
      if (path.startsWith(episodePath + "/scenes?")) return json({ items: [aggregate("s", "APPROVED")], nextCursor: null });
      if (path.startsWith(episodePath + "/scenes/s/shots?view=storyboard")) return json({ items: [
        { ...aggregate("silent", "APPROVED"), storyboard: { dialogue: "  " } },
        { ...aggregate("old", "APPROVED", { freshness: "STALE" }), storyboard: { dialogue: "旧台词" } },
        { ...aggregate("next", "APPROVED"), storyboard: { dialogue: "你终于回来了。" } },
      ], nextCursor: null });
      return read(path, init);
    });
    render(<BeginnerFlow projectId={P1} />);
    fireEvent.click(await screen.findByRole("tab", { name: /第 2 集/ }));
    expect((await screen.findByRole("link", { name: "去配音" })).getAttribute("href"))
      .toBe(`/projects/${P1}/board?view=dubbing&shot=next-r`);
    fireEvent.click(screen.getByRole("tab", { name: /第 1 集/ }));
    expect(screen.queryByRole("link", { name: "去配音" })).toBeNull();
  });

  it("finalizes only the active episode and keeps trial reading available before any shots exist", async () => {
    const world: World = { title: "夜班", story: story("APPROVED"), episodes: [episode(1, null)], project: { episodeCount: 1 } };
    install({ [P1]: world });
    const read = globalThis.fetch;
    const scriptPath = `/api/v1/projects/${P1}/episodes/episode-1/scripts`;
    const writes: unknown[] = [];
    const text = "少年：师傅，等一等！";
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        writes.push([path, new Headers(init.headers).get("If-Match"), body.to ?? body.content.text]);
        if (path === scriptPath) {
          expect(body.sourceStoryRevisionId).toBe("story-1");
          return json({ revisionId: "script-1", rowVersion: 2 });
        }
        if (body.to === "APPROVED") world.episodes = [{ ...episode(1, "APPROVED"), rowVersion: 4 }];
        return json({ rowVersion: writes.length + 1, reviewVersion: body.expectedReviewVersion + 1 });
      }
      if (path === scriptPath && world.episodes[0]?.approvedScriptRevisionId) {
        return json({ items: [{ ...story("APPROVED"), id: "script-1", content: { text }, sourceStoryRevisionId: "story-1" }], nextCursor: null });
      }
      return read(path, init);
    });
    render(<BeginnerFlow projectId={P1} />);
    fireEvent.change(await screen.findByLabelText("正文"), { target: { value: text } });
    fireEvent.click(screen.getByRole("button", { name: "本集定稿" }));
    await screen.findByRole("link", { name: "从定稿制作分镜" });
    expect(screen.queryByRole("link", { name: "去配音" })).toBeNull();
    expect(screen.getByRole("button", { name: "单句试音" })).toBeTruthy();
    expect(writes).toEqual([[scriptPath, "1", text], [scriptPath + "/script-1/review", "2", "IN_REVIEW"],
      [scriptPath + "/script-1/review", "3", "APPROVED"]]);
    expect((screen.getByLabelText("正文") as HTMLTextAreaElement).value).toBe(text);
    expect(document.querySelector("#scene-heading")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "场景与分镜" }));
    await waitFor(() => expect(document.querySelector("#scene-heading")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "收起场景与分镜" }));
    expect(document.querySelector("#scene-heading")).toBeNull();
  });

  it.each([200, 502])("sends only the selected draft line, never auto-charges or repeats a request (%i)", async status => {
    const calls = install({ [P1]: { title: "夜班", story: story("DRAFT"), episodes: [] } });
    const read = globalThis.fetch;
    const model = "qwen-audio-3.1-tts-plus";
    const voiceId = "longanlingxin_v3.1";
    const speech = vi.fn(async (init: RequestInit) => {
      if (init.method === "POST") {
        if (status !== 200) return json({}, status);
        const bytes = Buffer.from("524946462600000057415645666d74201000000001000100c05d000080bb00000200100064617461020000000000", "hex");
        return new Response(bytes, { headers: { "Content-Type": "audio/wav" } });
      }
      return json({ accountId: "creator", available: true, catalogVersion: model, voices: [{
        name: "龙安灵心", description: "自然", locale: "zh-CN", voiceId, catalogVoiceId: voiceId,
        providerConfigurationId: P1, providerConfigurationVersion: "1", providerKey: "bailian-tts",
        model, modelVersion: model, rightsRef: "fixture", speedMin: 0.7, speedMax: 1.4,
        capabilities: { emotions: ["neutral"], speedMin: 0.7, speedMax: 1.4, maxTextCharacters: 160 },
      }] });
    });
    vi.stubGlobal("fetch", (path: string, init: RequestInit) => path.endsWith("/bailian-speech") ? speech(init) : read(path, init));
    render(<BeginnerFlow projectId={P1} />);
    const area = await screen.findByLabelText("正文") as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "少年：等一等！\n司机：上来吧。" } });
    area.setSelectionRange(11, 15);
    fireEvent.click(screen.getByRole("button", { name: "单句试音" }));
    expect((await screen.findByLabelText("试音台词") as HTMLInputElement).value).toBe("上来吧。");
    expect(speech).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/按量付费，不使用套餐/)).toBeTruthy();
    const generate = screen.getByRole("button", { name: /确认生成/ });
    fireEvent.click(generate);
    fireEvent.click(generate);
    if (status === 200) {
      await screen.findByLabelText("试听录音");
      expect(screen.getByRole("link", { name: "下载 WAV" }).getAttribute("href")).toMatch(/^blob:/);
      expect(screen.queryByRole("button", { name: /确认生成/ })).toBeNull();
    } else {
      await screen.findByText(/可能已计费/);
      expect((generate as HTMLButtonElement).disabled).toBe(true);
    }
    expect(speech).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(speech.mock.calls[1]![0].body))).toEqual({ text: "上来吧。", speed: 1, voiceId, confirmed: true });
    expect(calls.some(call => call.startsWith("POST "))).toBe(false);
  });

  it("a work made by automatic creation always offers the way back to its run; reading it starts nothing", async () => {
    const autoRun = automatic("pending");
    const calls = install({ [P1]: { title: "夜班", story: story("DRAFT"), episodes: [], autoRun }, [P2]: { title: "手写", story: null, episodes: [] } });
    const view = render(<BeginnerFlow projectId={P1} />);
    const entry = await screen.findByTestId("auto-run-entry");
    await within(entry).findByText("故事待确认");
    expect(within(entry).getByRole("link", { name: "查看创作任务" }).getAttribute("href")).toBe(`/projects/${P1}/auto`);
    expect(within(entry).queryByRole("button", { name: "写入并查看剧本" })).toBeNull();
    // Only reads: no start, resume, cancel or placement request.
    expect(calls.filter((call) => call.includes("auto-runs")).every((call) => call.startsWith("GET ") && call.endsWith("/auto-runs/latest"))).toBe(true);
    view.unmount();
    // A work without a run shows no entry.
    render(<BeginnerFlow projectId={P2} />);
    await screen.findByRole("heading", { name: "第 1 步 · 定故事" });
    await waitFor(() => expect(calls.some((call) => call.includes(`${P2}/auto-runs/latest`))).toBe(true));
    expect(screen.queryByTestId("auto-run-entry")).toBeNull();
  });

  it.each(["story", "script"])("places only on click from %s, then opens the saved draft once, including after reload", async step => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=${step}`);
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const run = automatic("pending");
    const world: World = {
      title: "回信", story: story("APPROVED"), episodes: [episode(1, null)], autoRun: run, project: { episodeCount: 1 },
      place: async init => {
        expect(JSON.parse(String(init.body))).toEqual({ acceptStoryChanged: false });
        await hold;
        world.autoRun = automatic("saved");
        world.episodes = [episode(1, "DRAFT")];
        world.scriptText = "这封信，我等了整整十年。";
        return json({ run: world.autoRun });
      },
    };
    const calls = install({ [P1]: world });
    const view = render(<BeginnerFlow projectId={P1} />);
    const place = await screen.findByRole("button", { name: "写入并查看剧本" });
    expect(calls.some(call => call.startsWith("POST"))).toBe(false);
    fireEvent.click(place);
    expect((place as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(place);
    await act(async () => { release(); });
    await screen.findByText("分集剧本已写入");
    await screen.findByDisplayValue("这封信，我等了整整十年。");
    expect(window.location.search).toBe("?step=script");
    view.unmount();
    render(<BeginnerFlow projectId={P1} />);
    await screen.findByText("分集剧本已写入");
    expect(screen.queryByRole("button", { name: "写入并查看剧本" })).toBeNull();
    expect(calls.filter(call => call.startsWith("POST"))).toEqual([`POST /api/v1/projects/${P1}/auto-runs/${run.runId}/scripts`]);
  });

  it("requires acknowledgement after a story edit and reports preserved episodes separately", async () => {
    const world: World = { title: "回信", story: { ...story("APPROVED"), id: "edited" }, episodes: [episode(1, "DRAFT"), episode(2, null)],
      project: { episodeCount: 2 }, autoRun: automatic("pending", "pending"), scriptText: "手写剧本",
      place: async init => {
        expect(JSON.parse(String(init.body))).toEqual({ acceptStoryChanged: true });
        world.episodes[1] = episode(2, "DRAFT");
        return json({ run: automatic("conflict", "saved") });
      } };
    const calls = install({ [P1]: world });
    render(<BeginnerFlow projectId={P1} />);
    const place = await screen.findByRole("button", { name: "写入并查看剧本" }) as HTMLButtonElement;
    expect(place.disabled).toBe(true);
    fireEvent.click(place);
    expect(calls.some(call => call.startsWith("POST"))).toBe(false);
    fireEvent.click(screen.getByLabelText("我已了解差异，仍使用这版剧本"));
    fireEvent.click(place);
    await screen.findByText(/第 1 集已有内容，未覆盖/);
    await screen.findByDisplayValue("手写剧本");
    expect(screen.queryByText("分集剧本已写入")).toBeNull();
  });

  it.each(["network", "other run", "incomplete", "reread", "rejected"])("does not retry or navigate on %s", async mode => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=story`);
    const world: World = { title: "回信", story: story("APPROVED"), episodes: [episode(1, null)],
      project: { episodeCount: 1 }, autoRun: automatic("pending"),
      place: async () => {
        if (mode === "network") throw new Error("offline");
        if (mode === "rejected") return json({ error: { code: "AUTO_CREATION_STORY_CHANGED", message: "审核版本已变更" } }, 409);
        if (mode === "reread") world.projectFailures = 1;
        if (mode === "other run") return json({ run: { ...automatic("saved"), runId: P2 } });
        return json({ run: automatic(mode === "incomplete" ? "pending" : "saved") });
      } };
    const calls = install({ [P1]: world });
    render(<BeginnerFlow projectId={P1} />);
    fireEvent.click(await screen.findByRole("button", { name: "写入并查看剧本" }));
    if (mode === "reread") await screen.findByText(/最新进度暂时没有读到/);
    else {
      await screen.findByRole("button", { name: "重新读取" });
      await screen.findByText(mode === "rejected" ? /审核版本已变更/ : /写入结果尚未确认/);
    }
    expect(window.location.search).toBe("?step=story");
    expect(calls.filter(call => call.startsWith("POST"))).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "写入并查看剧本" })).toBeNull();
  });

  it("does not imply the revised package replaced previously saved scripts", async () => {
    const autoRun = { ...automatic("saved"), storySave: "conflict", errorCode: "story_update_conflict" };
    install({ [P1]: { title: "回信", story: story("APPROVED"), episodes: [episode(1, "DRAFT")], autoRun } });
    render(<BeginnerFlow projectId={P1} />);
    await screen.findByText("分集已有剧本");
    expect(screen.getByText(/当前故事与生成剧本时的版本不同/)).toBeTruthy();
    expect(screen.queryByText("分集剧本已写入")).toBeNull();
    expect(screen.queryByRole("button", { name: "写入并查看剧本" })).toBeNull();
  });

  it("keeps a local script edit and disables placement until it is saved", async () => {
    window.sessionStorage.setItem(`ads-draft:${P1}:script:episode-1:new`, JSON.stringify({ fingerprint: "x", idempotencyKey: "y", payload: { content: { text: "手写" } } }));
    window.history.replaceState(null, "", `/projects/${P1}/create?step=story`);
    install({ [P1]: { title: "回信", story: story("APPROVED"), episodes: [episode(1, null)], autoRun: automatic("pending") } });
    render(<BeginnerFlow projectId={P1} />);
    await screen.findByText(/请先保存本页未提交/);
    expect((screen.getByRole("button", { name: "写入并查看剧本" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each(["stale", "initial conflict", "missing stage", "incomplete package", "wrong work"])("never offers placement on %s", async mode => {
    const run = automatic("pending");
    if (mode === "missing stage") run.stages = [];
    if (mode === "initial conflict") run.storySave = "conflict";
    if (mode === "incomplete package") run.packageStatus = "incomplete";
    if (mode === "wrong work") run.projectId = P2;
    install({ [P1]: { title: "回信", story: { ...story("APPROVED"), freshnessStatus: mode === "stale" ? "STALE" : "CURRENT" },
      episodes: [episode(1, null)], autoRun: run } });
    render(<BeginnerFlow projectId={P1} />);
    await screen.findByRole("heading", { name: /第 [12] 步 ·/ });
    if (mode === "wrong work") expect(screen.queryByTestId("auto-run-entry")).toBeNull();
    else await screen.findByTestId("auto-run-entry");
    expect(screen.queryByRole("button", { name: "写入并查看剧本" })).toBeNull();
  });

  it("shows each episode's real state and keeps review to the shown episode", async () => {
    install({ [P1]: { title: "夜班", story: story("APPROVED"), episodes: [episode(1, "APPROVED"), episode(2, "DRAFT"), episode(3, null)] } });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("heading", { name: "第 2 步 · 看剧本" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /第 1 集 · ✓ 已完成/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /第 2 集 · ？ 待确认/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /第 3 集 · ＋ 待补充/ })).toBeTruthy();
    expect(screen.queryByText(/审核只针对当前展示的这一集、这一个版本/)).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /第 2 集/ }));
    expect(screen.getByRole("link", { name: "高级编辑" }).getAttribute("href")).toBe(`/projects/${P1}?focus=script&episode=2`);
  });

  it("reopens the step named in the URL after a refresh and moves on only when the server says done", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=story`);
    install({ [P1]: { title: "夜班", story: story("APPROVED"), episodes: [episode(1, null), episode(2, null), episode(3, null)] } });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("heading", { name: "第 1 步 · 定故事" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "打开剧本" }));
    expect(await screen.findByRole("heading", { name: "第 2 步 · 看剧本" })).toBeTruthy();
    expect(window.location.search).toBe("?step=script");
  });

  it("explains the sample step's demo media and blocks it until the episode script is approved", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    install({ [P1]: { title: "夜班", story: story("APPROVED"), episodes: [episode(1, "DRAFT"), episode(2, null), episode(3, null)] } });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("heading", { name: "第 4 步 · 试一段" })).toBeTruthy();
    expect(screen.getByText(/演示视频约 1 秒/)).toBeTruthy();
    expect(screen.getByText(/时长提示.*不等于视频的实际时长/)).toBeTruthy();
    expect(screen.getByText("这一集的剧本还没有确认通过。请先在「看剧本」里完成审核。")).toBeTruthy();
  });

  it("asks before leaving with unsaved edits and says where the draft lives", async () => {
    install({ [P1]: { title: "夜班", story: story("DRAFT"), episodes: [] } });
    const assign = vi.fn();
    const original = window.location;
    Object.defineProperty(window, "location", { configurable: true, value: { ...original, assign, search: original.search } });
    try {
      render(<BeginnerFlow projectId={P1} />);
      const editor = await screen.findByLabelText("正文");
      fireEvent.change(editor, { target: { value: "改过的故事" } });
      await waitFor(() => expect(screen.getByText(/有未保存修改/, { selector: "p" })).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: "稍后继续" }));
      expect(screen.getByRole("alert").textContent).toContain("关闭浏览器或换设备后不保证能恢复");
      expect(assign).not.toHaveBeenCalled();
      expect(screen.getByRole("link", { name: "保留本标签页草稿并离开" }).getAttribute("href")).toBe("/studio");
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: original });
    }
  });

  it("drops a late answer for the previous project", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    install({ [P1]: { title: "旧作品", story: story("DRAFT"), episodes: [], hold },
      [P2]: { title: "新作品", story: story("DRAFT"), episodes: [] } });
    const view = render(<BeginnerFlow projectId={P1} />);
    view.rerender(<BeginnerFlow projectId={P2} />);
    expect(await screen.findByRole("heading", { name: "新作品" })).toBeTruthy();
    await act(async () => { release(); await hold; });
    expect(screen.queryByRole("heading", { name: "旧作品" })).toBeNull();
  });

  it("updates the cast tab with each newly saved row while the media progress reread is pending", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=cast`);
    const world = sceneWorld({ characters: [] });
    install({ [P1]: world });
    const read = globalThis.fetch;
    const created: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && url.endsWith("/characters")) {
        const { name } = JSON.parse(String(init.body)) as { name: string };
        created.push(name);
        const entityId = `person-${created.length}`;
        world.characters = [...(world.characters ?? []), aggregate(entityId, "DRAFT", { name })];
        world.project = { version: 3 + created.length };
        return json({ entityId });
      }
      return read(url, init);
    });
    render(<BeginnerFlow projectId={P1} />);
    await screen.findByRole("tab", { name: "角色 · 还没有" });
    const form = within(screen.getByRole("heading", { name: "新建角色" }).closest("form")!);
    let release!: () => void;
    world.mediaHold = new Promise<void>(resolve => { release = resolve; });
    try {
      for (const [index, name] of ["少年", "司机"].entries()) {
        fireEvent.change(form.getByLabelText("名称"), { target: { value: name } });
        fireEvent.click(form.getByRole("button", { name: "保存新版本" }));
        await screen.findByRole("button", { name: new RegExp(`person-${index + 1} · ${name}`) });
        expect(screen.getByRole("tab", { name: `角色 · 0/${index + 1} 已确认` })).toBeTruthy();
        expect(screen.queryByRole("tab", { name: "角色 · 还没有" })).toBeNull();
      }
      expect(created).toEqual(["少年", "司机"]);
    } finally {
      await act(async () => { release(); });
    }
  });

  it("keeps the visible count while reading the remaining characters and ignores a superseded cursor", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=cast`);
    install({ [P1]: sceneWorld() });
    const read = globalThis.fetch;
    const people = [aggregate("first", "DRAFT", { name: "少年" }), aggregate("second", "DRAFT", { name: "司机" })];
    let saved = 0;
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.endsWith("/characters") && init?.method === "POST") {
        const person = people[saved++]!;
        return json({ entityId: person.entityId });
      }
      if (url.endsWith("/characters") && saved > 0) {
        return json({ items: people.slice(0, saved), nextCursor: saved === 1 ? "old" : null });
      }
      if (url.includes("/characters?") && url.includes("cursor=old")) {
        await delayed;
        return json({ items: [aggregate("old", "APPROVED")], nextCursor: null });
      }
      return read(url, init);
    });
    render(<BeginnerFlow projectId={P1} />);
    const form = within((await screen.findByRole("heading", { name: "新建角色" })).closest("form")!);
    const add = (name: string) => {
      fireEvent.change(form.getByLabelText("名称"), { target: { value: name } });
      fireEvent.click(form.getByRole("button", { name: "保存新版本" }));
    };
    try {
      add("少年");
      await screen.findByRole("button", { name: /first · 少年/ });
      expect(screen.getByRole("tab", { name: "角色 · 已读 1 个，正在读取…" })).toBeTruthy();
      add("司机");
      await screen.findByRole("button", { name: /second · 司机/ });
      expect(screen.getByRole("tab", { name: "角色 · 0/2 已确认" })).toBeTruthy();
    } finally {
      await act(async () => { release(); });
    }
    expect(screen.getByRole("tab", { name: "角色 · 0/2 已确认" })).toBeTruthy();
  });

  it("removes the saved character draft from the header after creation, approval and a reload", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=cast`);
    const world = sceneWorld();
    install({ [P1]: world });
    const read = globalThis.fetch;
    const writes: string[] = [];
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      if (init?.method === "POST" && (input.endsWith("/characters") || input.endsWith("/review"))) {
        const body = JSON.parse(String(init.body));
        const status = body.to ?? "DRAFT";
        writes.push(status);
        world.characters = [aggregate("driver", status, { name: "司机" })];
        world.revisions = { driver: entityRevisions("driver", status, null) };
        world.project = { version: 4 };
        return json({ entityId: "driver" });
      }
      return read(input, init);
    });
    const page = render(<BeginnerFlow projectId={P1} />);
    const form = (await screen.findByRole("heading", { name: "新建角色" })).closest("form")!;
    fireEvent.change(within(form).getByLabelText("名称"), { target: { value: "司机" } });
    expect(screen.getByText("保存状态：有未保存修改（本标签页草稿）：新建角色")).toBeTruthy();
    fireEvent.click(within(form).getByRole("button", { name: "保存新版本" }));
    fireEvent.click(await screen.findByRole("button", { name: /driver · 司机/ }));
    fireEvent.click(await screen.findByRole("button", { name: "提交审核" }));
    fireEvent.click(await screen.findByRole("button", { name: "通过" }));
    await waitFor(() => expect(writes).toEqual(["DRAFT", "IN_REVIEW", "APPROVED"]));
    expect(window.sessionStorage.getItem(`ads-draft:${P1}:character:new:new`)).toBeNull();
    expect(screen.queryByText(/有未保存修改.*新建角色/)).toBeNull();
    page.unmount();
    render(<BeginnerFlow projectId={P1} />);
    await screen.findByRole("button", { name: /driver · 司机/ });
    expect(screen.getByText("保存状态：没有未保存的修改")).toBeTruthy();
  });

  it("reports a draft restored from this tab as unsaved and warns before leaving (review)", async () => {
    window.sessionStorage.setItem(`ads-draft:${P1}:story:story-1`, JSON.stringify({ fingerprint: "f", idempotencyKey: "k",
      payload: { text: "上次没保存的故事" }, ifMatch: 3 }));
    install({ [P1]: { title: "夜班", story: story("DRAFT"), episodes: [] } });
    const assign = vi.fn();
    const original = window.location;
    Object.defineProperty(window, "location", { configurable: true, value: { ...original, assign, search: original.search } });
    try {
      render(<BeginnerFlow projectId={P1} />);
      expect(await screen.findByText("保存状态：有未保存修改（本标签页草稿）：故事")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "稍后继续" }));
      expect(screen.getByRole("alert").textContent).toContain("还有未保存的修改");
      expect(assign).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: original });
    }
  });

  it("waits for every progress fact before choosing the first step and episode (review)", async () => {
    let release!: () => void;
    const mediaHold = new Promise<void>((done) => { release = done; });
    const approved = [episode(1, "APPROVED"), episode(2, "APPROVED"), episode(3, "APPROVED")];
    install({ [P1]: { title: "夜班", story: story("APPROVED"), episodes: approved, mediaHold,
      candidates: { "episode-1": [{ shotId: "one" }, { shotId: "two" }], "episode-2": [{ shotId: "one" }, { shotId: "two" }], "episode-3": [{ shotId: "one" }, { shotId: "two" }] },
      composites: { "episode-1": [{ status: "ACTIVE", reviewStatus: "APPROVED" }], "episode-2": [{ status: "ACTIVE", reviewStatus: "DRAFT" }] } } });
    render(<BeginnerFlow projectId={P1} />);
    await screen.findByRole("heading", { name: "夜班" });
    // Before the media facts arrive no step is chosen, so nothing can be pinned to the wrong one.
    expect(screen.queryByRole("heading", { name: /第 \d 步/ })).toBeNull();
    expect(screen.getByText("正在读取创作进度…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /第 \d 步/ })).toBeNull();
    await act(async () => { release(); await mediaHold; });
    // Cast has no characters yet, so step 3 is first; switching to 出成片 opens episode 2, the one waiting for review.
    expect(await screen.findByRole("heading", { name: "第 3 步 · 定人物" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /第 5 步 出成片/ }));
    expect(await screen.findByRole("tab", { name: /第 2 集 · ？ 待确认/, selected: true })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /第 1 集 · ✓ 已完成/ })).toBeTruthy();
  });

  it("shows only the episode whose compose is running as 处理中 and lists compose jobs in the task drawer (review)", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=final`);
    const approved = [episode(1, "APPROVED"), episode(2, "APPROVED"), episode(3, "APPROVED")];
    install({ [P1]: { title: "夜班", story: story("APPROVED"), episodes: approved,
      runs: [{ id: "run-1", type: "MEDIA_COMPOSE", status: "RUNNING", createdAt: "2026-10-07T00:00:00.000Z",
        jobs: [{ id: "job-1", kind: "MEDIA_COMPOSE", state: "RUNNING", errorCode: null, errorMessage: null,
          sourceShotRevisionId: null, composeEpisodeId: "episode-1", attempts: [] }] },
      { id: "run-2", type: "MEDIA_VIDEO", status: "RUNNING", createdAt: "2026-10-07T00:00:00.000Z",
        jobs: [{ id: "job-2", kind: "MEDIA_VIDEO", state: "RUNNING", errorCode: null, errorMessage: null,
          sourceShotRevisionId: "shot-r", attempts: [] }] }] } });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("tab", { name: /第 1 集 · … 处理中/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /第 2 集 · ○ 未开始/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /第 3 集 · ○ 未开始/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "查看合成进度" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /第 4 步 试一段/ }));
    fireEvent.click(await screen.findByRole("button", { name: "查看任务进度" }));
    expect(await screen.findByText(/本地合成 · /)).toBeTruthy();
  });

  it("clears a project-load error once a later load succeeds (review)", async () => {
    install({ [P1]: { title: "夜班", story: story("DRAFT"), episodes: [], projectFailures: 1 } });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByText(/作品读取失败/)).toBeTruthy();
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(await screen.findByRole("heading", { name: "第 1 步 · 定故事" })).toBeTruthy();
    expect(screen.queryByText(/作品读取失败/)).toBeNull();
  });

  it("tells a failed scene read apart from an episode without scenes (review)", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    let fail = true;
    install({ [P1]: { title: "夜班", story: story("APPROVED"), episodes: [episode(1, "APPROVED"), episode(2, null), episode(3, null)],
      scenesFail: () => fail } });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByText(/场景列表读取失败，不能确定这一集有没有场景/)).toBeTruthy();
    expect(screen.queryByText(/这一集还没有场景/)).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "重新读取场景" }));
    expect(await screen.findByText(/这一集还没有场景/)).toBeTruthy();
  });

  it("opens the episode whose script still needs work (review)", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=script`);
    install({ [P1]: { title: "夜班", story: story("APPROVED"), episodes: [episode(1, "APPROVED"), episode(2, "DRAFT"), episode(3, null)] } });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("tab", { name: /第 2 集/, selected: true })).toBeTruthy();
    expect(screen.getByRole("link", { name: "高级编辑" }).getAttribute("href")).toBe(`/projects/${P1}?focus=script&episode=2`);
  });
});

function aggregate(id: string, review: string, options: { name?: string; freshness?: string; approved?: boolean } = {}) {
  return { entityId: id, name: options.name, rowVersion: 2, currentRevisionId: `${id}-r`,
    approvedRevisionId: options.approved ?? review === "APPROVED" ? `${id}-r` : null,
    currentRevision: { reviewStatus: review, freshnessStatus: options.freshness ?? "CURRENT", reviewVersion: 2 } };
}

function entityRevisions(id: string, review: string, note: string | null) {
  return { aggregate: aggregate(id, review), items: [{ id: `${id}-r`, revisionNo: 1, content: { text: `${id} 的设定` },
    sourceScriptRevisionId: "script-1", reviewStatus: review, freshnessStatus: "CURRENT", reviewVersion: 2, reviewNote: note }] };
}

function sceneWorld(overrides: Partial<World> = {}): World {
  return { title: "夜班", story: story("APPROVED"), episodes: [episode(1, "APPROVED"), episode(2, null), episode(3, null)],
    scenes: [{ ...aggregate("scene-1", "APPROVED") }], ...overrides,
    revisions: { "scene-1": sceneRevisions(), ...overrides.revisions } };
}

function sceneRevisions() {
  return { aggregate: aggregate("scene-1", "APPROVED"), items: [{ id: "scene-1-r", revisionNo: 1, sourceScriptRevisionId: "script-1",
    locationRevisionId: "loc-03-r", ordinal: 1, heading: "雨夜", timeOfDay: null, summary: "", reviewStatus: "APPROVED",
    freshnessStatus: "CURRENT", reviewVersion: 2 }] };
}

describe("beginner flow targets the right object (Issue #52)", () => {
  it("reopens the chosen episode and scene on reload, only while it is still listed for the approved script", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    const world = sceneWorld({ episodes: [episode(1, "APPROVED"), episode(2, "APPROVED")] });
    install({ [P1]: world });
    const view = render(<BeginnerFlow projectId={P1} />);
    fireEvent.click(await screen.findByRole("tab", { name: /第 2 集/ }));
    fireEvent.click(await screen.findByRole("button", { name: /场景 1/ }));
    await screen.findByLabelText("场地");
    expect(screen.getByText("至少确认 2 个镜头才能出单集。")).toBeTruthy();
    const savedUrl = window.location.href;
    view.unmount();
    const reopened = render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("button", { name: /场景 1/, pressed: true })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /第 2 集/, selected: true })).toBeTruthy();
    await screen.findByLabelText("场地");
    reopened.unmount();
    world.scenes = [];
    window.history.replaceState(null, "", savedUrl);
    render(<BeginnerFlow projectId={P1} />);
    await screen.findByText(/这一集还没有场景/);
    expect(new URL(window.location.href).searchParams.has("scene")).toBe(false);
    expect(screen.queryByLabelText("场地")).toBeNull();
  });
  it("item 1: after episode 1 is approved, 补齐剧本 opens the episode that still needs a script", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=script`);
    const world: World = { title: "夜班", story: story("APPROVED"), episodes: [episode(1, "DRAFT"), episode(2, null), episode(3, null)] };
    install({ [P1]: world });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("tab", { name: /第 1 集 · ？ 待确认/, selected: true })).toBeTruthy();
    // Episode 1 is approved elsewhere (same step, no navigation); the page rereads the base.
    world.episodes = [episode(1, "APPROVED"), episode(2, null), episode(3, null)];
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(await screen.findByRole("tab", { name: /第 1 集 · ✓ 已完成/, selected: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "补齐剧本并保存" }));
    expect(await screen.findByRole("tab", { name: /第 2 集 · ＋ 待补充/, selected: true })).toBeTruthy();
  });

  it("item 1: with every episode done, the final step still opens a finished episode to view and download", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=final`);
    const approved = [episode(1, "APPROVED"), episode(2, "APPROVED"), episode(3, "APPROVED")];
    const done = [{ status: "ACTIVE", reviewStatus: "APPROVED" }];
    install({ [P1]: { title: "夜班", story: story("APPROVED"), episodes: approved,
      characters: [aggregate("c1", "APPROVED", { name: "林夏" })], candidates: { "episode-1": [{ shotId: "one" }, { shotId: "two" }], "episode-2": [{ shotId: "one" }, { shotId: "two" }], "episode-3": [{ shotId: "one" }, { shotId: "two" }] },
      composites: { "episode-1": done, "episode-2": done, "episode-3": done } } });
    render(<BeginnerFlow projectId={P1} />);
    fireEvent.click(await screen.findByRole("button", { name: "查看并下载成片" }));
    expect(screen.getByRole("tab", { name: /第 1 集 · ✓ 已完成/, selected: true })).toBeTruthy();
  });

  it("item 2: 查看原因并修改 opens the one returned location with its reason and its draft, not the new form", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=cast`);
    window.sessionStorage.setItem(`ads-draft:${P1}:location:l1:l1-r`, JSON.stringify({ fingerprint: "f", idempotencyKey: "k",
      payload: { mode: "text", text: "我改到一半的场地", raw: "", parsed: null, sourceId: "script-1" }, ifMatch: 2 }));
    install({ [P1]: sceneWorld({ characters: [aggregate("c1", "APPROVED", { name: "林夏" })],
      locations: [aggregate("l1", "REJECTED", { name: "便利店" })], revisions: { l1: entityRevisions("l1", "REJECTED", "光线描述不够具体") } }) });
    render(<BeginnerFlow projectId={P1} />);
    fireEvent.click(await screen.findByRole("button", { name: "查看原因并修改" }));
    expect(await screen.findByRole("tab", { name: /场地/, selected: true })).toBeTruthy();
    expect(await screen.findByText(/退回原因：光线描述不够具体/)).toBeTruthy();
    const editor = document.querySelector<HTMLElement>("[data-entity-editor='l1'] textarea") as HTMLTextAreaElement;
    expect(editor.value).toBe("我改到一半的场地");
    await waitFor(() => expect(document.activeElement).toBe(editor));
    expect(document.activeElement?.id).not.toBe("entity-name");
  });

  it("item 2: several returned objects are offered as a choice, each opening its own editor", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=cast`);
    install({ [P1]: sceneWorld({ characters: [aggregate("c1", "REJECTED", { name: "林夏" })],
      locations: [aggregate("l1", "APPROVED", { name: "便利店", freshness: "STALE" })],
      revisions: { c1: entityRevisions("c1", "REJECTED", "年龄不对"), l1: entityRevisions("l1", "APPROVED", null) } }) });
    render(<BeginnerFlow projectId={P1} />);
    fireEvent.click(await screen.findByRole("button", { name: /查看原因并修改|修改并保存新版本/ }));
    const group = await screen.findByRole("group", { name: "需要处理的人物与场地" });
    expect(group.textContent).toContain("角色 · 林夏");
    expect(group.textContent).toContain("场地 · 便利店");
    fireEvent.click(screen.getByRole("button", { name: /角色 · 林夏/ }));
    expect(await screen.findByText(/退回原因：年龄不对/)).toBeTruthy();
    expect(document.querySelector("[data-entity-editor='c1']")).toBeTruthy();
  });

  it("item 3: single-shot compose switched off shows the closed state and no action the server would reject", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    capabilities = { compose: { shot: false, episode: false } };
    install({ [P1]: sceneWorld() });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByText(/当前环境没有开启单镜成片所需的功能/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "选一个镜头试做" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "重新检查功能状态" })[0]!).toBeTruthy();
  });

  it("item 3: a failed capability read is neither closed nor open, and a recheck recovers", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    capabilities = 503;
    install({ [P1]: sceneWorld() });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByText(/没能读取服务端的合成功能状态/)).toBeTruthy();
    expect(screen.queryByText(/当前环境没有开启单镜成片所需的功能/)).toBeNull();
    capabilities = { compose: { shot: true, episode: true } };
    fireEvent.click(screen.getAllByRole("button", { name: "重新检查功能状态" })[0]!);
    // Switched on with no approved sample yet: the ordinary first action, and no feature notice.
    expect(await screen.findByRole("button", { name: "选一个镜头试做" })).toBeTruthy();
    expect(screen.queryByText(/没能读取服务端的合成功能状态/)).toBeNull();
    expect(screen.queryByText(/当前环境没有开启单镜成片所需的功能/)).toBeNull();
  });

  it("item 4: a new script revision of the same episode closes the open scene; approving again lets it be chosen anew", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    const world = sceneWorld();
    install({ [P1]: world });
    render(<BeginnerFlow projectId={P1} />);
    fireEvent.click(await screen.findByRole("button", { name: /场景 1/ }));
    expect(await screen.findByLabelText("场地")).toBeTruthy();
    expect(screen.getByText(/在下方场景里打开一个镜头/)).toBeTruthy();
    // Same episode id, new current script revision awaiting review.
    world.episodes = [{ ...episode(1, "DRAFT"), currentScriptRevisionId: "script-1b" }, episode(2, null), episode(3, null)];
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(await screen.findByText("这一集的剧本还没有确认通过。请先在「看剧本」里完成审核。")).toBeTruthy();
    expect(screen.queryByText(/在下方场景里打开一个镜头/)).toBeNull();
    // The stale scene editor and its media controls are closed.
    expect(document.getElementById("edit-location")).toBeNull();
    // Approved again: nothing is restored by itself; the user picks a scene again.
    world.episodes = [{ ...episode(1, "APPROVED"), currentScriptRevisionId: "script-1b", approvedScriptRevisionId: "script-1b" }, episode(2, null), episode(3, null)];
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(await screen.findByRole("button", { name: /场景 1/, pressed: false })).toBeTruthy();
    expect(screen.queryByText(/在下方场景里打开一个镜头/)).toBeNull();
    expect(document.getElementById("edit-location")).toBeNull();
  });

  it("item 5: a completed 试一段 opens the episode that has the approved sample, and 继续制作 opens one that still needs it", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    const approved = [episode(1, "APPROVED"), episode(2, "APPROVED"), episode(3, "APPROVED")];
    install({ [P1]: sceneWorld({ episodes: approved, candidates: { "episode-2": [{ shotId: "one" }] } }) });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("tab", { name: /第 2 集 · ✓ 已完成/, selected: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "继续制作第 1 集" }));
    expect(await screen.findByRole("tab", { name: /第 1 集 · ＋ 待补充/, selected: true })).toBeTruthy();
  });
});

describe("beginner scene editor locations (Issue #52 item 8)", () => {
  it("offers a location past the first page, keeps the old reference and the explicit clear", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    const locations = Array.from({ length: 25 }, (_, index) => aggregate(`loc-${String(index + 1).padStart(2, "0")}`, "APPROVED", { name: `场地${index + 1}` }));
    const world = sceneWorld({ locations });
    install({ [P1]: world });
    render(<BeginnerFlow projectId={P1} />);
    fireEvent.click(await screen.findByRole("button", { name: /场景 1/ }));
    const select = await screen.findByLabelText("场地") as HTMLSelectElement;
    await waitFor(() => expect(Array.from(select.options).some((option) => option.textContent?.includes("场地25"))).toBe(true));
    expect(select.value).toBe("loc-03-r");
    expect(Array.from(select.options)[0]?.textContent).toBe("不引用场地");
    expect(screen.queryByText(/场地列表没有读全/)).toBeNull();
  });

  it("says when the complete location list failed instead of presenting the first page as all", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    const locations = Array.from({ length: 21 }, (_, index) => aggregate(`loc-${index}`, "APPROVED"));
    install({ [P1]: sceneWorld({ locations }) });
    const realFetch = globalThis.fetch;
    let locationReads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      // The first 20 locations are known; only the remaining page fails.
      if (url.includes("/locations") && url.includes("cursor=20")) {
        locationReads += 1;
        return json({ error: { code: "INTERNAL", message: "boom" } }, 500);
      }
      return realFetch(input, init);
    }));
    render(<BeginnerFlow projectId={P1} />);
    fireEvent.click(await screen.findByRole("button", { name: /场景 1/ }));
    expect(await screen.findByText(/场地列表没有读全（读取失败）/)).toBeTruthy();
    expect(locationReads).toBeGreaterThan(0);
  });
});

function candidate(id: string, ordinal: number) {
  return { assetId: id, shotId: `shot-${id}`, sceneOrdinal: 1, sceneHeading: "雨夜", shotOrdinal: ordinal, durationMs: 1000,
    reviewStatus: "APPROVED" };
}

describe("compose capability gate (PR #53 review 2 and 3)", () => {
  it("recheck really reads the capability again: closed, enabled on the server, recheck, open", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    capabilities = { compose: { shot: false, episode: false } };
    install({ [P1]: sceneWorld() });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByText(/当前环境没有开启单镜成片所需的功能/)).toBeTruthy();
    const before = capabilityReads;
    capabilities = { compose: { shot: true, episode: true } };
    fireEvent.click(screen.getAllByRole("button", { name: "重新检查功能状态" })[0]!);
    expect(await screen.findByRole("button", { name: "选一个镜头试做" })).toBeTruthy();
    expect(capabilityReads).toBe(before + 1);
    expect(screen.queryByText(/当前环境没有开启单镜成片所需的功能/)).toBeNull();
  });

  it("a recheck in flight is not repeated, and a late answer of an older check never overrides a newer one", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    let lateOld!: () => void;
    capabilityQueue = [() => new Promise<Response>((done) => { lateOld = () => done(capabilityAnswer({ shot: false, episode: false })); })];
    const worlds = { [P1]: sceneWorld(), [P2]: sceneWorld({ title: "第二部" }) };
    install(worlds);
    const view = render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByText(/正在检查服务端的合成功能状态/)).toBeTruthy();
    const primary = screen.getByRole("button", { name: "正在检查功能状态" });
    fireEvent.click(primary);
    fireEvent.click(primary);
    expect(capabilityReads).toBe(1);
    // Another work opens in the same component: its own check answers "open"; the old check answers "closed" late.
    view.rerender(<BeginnerFlow projectId={P2} />);
    expect(await screen.findByRole("heading", { name: "第二部" })).toBeTruthy();
    await waitFor(() => expect(capabilityReads).toBe(2));
    await act(async () => { lateOld(); });
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    expect(screen.queryByText(/当前环境没有开启单镜成片所需的功能/)).toBeNull();
  });

  it("a failed recheck keeps the chosen scene, says unconfirmed, and a later recheck succeeds", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    capabilities = 503;
    install({ [P1]: sceneWorld() });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByText(/没能读取服务端的合成功能状态/)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: /场景 1/ }));
    expect(await screen.findByLabelText("场地")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "重新检查功能状态" })[0]!);
    expect(await screen.findByText(/没能读取服务端的合成功能状态/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /场景 1/, pressed: true })).toBeTruthy();
    capabilities = { compose: { shot: true, episode: true } };
    fireEvent.click(screen.getAllByRole("button", { name: "重新检查功能状态" })[0]!);
    await waitFor(() => expect(screen.queryByText(/没能读取服务端的合成功能状态/)).toBeNull());
    expect(screen.getByRole("button", { name: /场景 1/, pressed: true })).toBeTruthy();
    expect(screen.getByLabelText("场地")).toBeTruthy();
  });

  it("while the capability is pending, step 4 offers no compose action even though every other fact is ready", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    let answer!: () => void;
    capabilityQueue = [() => new Promise<Response>((done) => { answer = () => done(capabilityAnswer({ shot: true, episode: true })); })];
    install({ [P1]: sceneWorld() });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByText(/正在检查服务端的合成功能状态/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "选一个镜头试做" })).toBeNull();
    expect((screen.getByRole("button", { name: "正在检查功能状态" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { answer(); });
    expect(await screen.findByRole("button", { name: "选一个镜头试做" })).toBeTruthy();
  });

  it("keeps the previous cut's quality finding playable after saving a new script draft", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=final`);
    const cut = { assetId: "previous-cut", status: "STALE", reviewStatus: "APPROVED", rowVersion: 2, durationMs: 3000, segments: [],
      qualityCheckEnabled: true, qualityReport: { skill: "qc-skill", version: "1", status: "FAIL", findings: [{ code: "BLACK", startMs: 1250, endMs: 1750 }] } };
    // Existing output may still be marked ACTIVE when a new script draft first appears.
    const pendingUpdate = { ...cut, assetId: "pending-update", status: "ACTIVE", reviewStatus: "DRAFT", qualityReport: undefined };
    const calls = install({ [P1]: sceneWorld({ episodes: [episode(1, "DRAFT")], project: { episodeCount: 1 },
      composites: { "episode-1": [cut, pendingUpdate] } }) });
    render(<BeginnerFlow projectId={P1} />);
    const historical = await screen.findByText(/历史成片 · 审核 APPROVED/);
    const card = historical.closest("li")!;
    const video = within(card).getByLabelText("成片预览") as HTMLVideoElement;
    expect(video.getAttribute("src")).toBe("/api/v1/assets/previous-cut/content");
    Object.defineProperty(video, "readyState", { value: 1 });
    fireEvent.click(within(card).getByRole("button", { name: "定位黑屏，0:01.25" }));
    expect(video.currentTime).toBe(1.25);
    expect(screen.getAllByRole("region", { name: "成片质检结果" })).toHaveLength(1);
    expect(screen.queryByRole("region", { name: "多镜编排" })).toBeNull();
    expect(screen.queryByRole("button", { name: /开始多镜合成|批准成片|退回成片|下载 MP4|下载来源清单/ })).toBeNull();
    expect(calls.some(call => call.includes("compose-candidates") || !call.startsWith("GET "))).toBe(false);
  });

  it("step 5 opened directly: the inner preflight and submit stay closed until enabled, the arrangement survives, and an approved cut stays downloadable", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=final`);
    let answer!: () => void;
    capabilityQueue = [() => new Promise<Response>((done) => { answer = () => done(capabilityAnswer({ shot: true, episode: true })); })];
    install({ [P1]: sceneWorld({
      candidates: { "episode-1": [candidate("cut-a", 1), candidate("cut-b", 2)] },
      composites: { "episode-1": [{ assetId: "episode-cut", status: "ACTIVE", reviewStatus: "APPROVED", rowVersion: 2, durationMs: 2000,
        reviewedContentHash: "h", contentHash: "h", segments: [] } as never] },
    }) });
    render(<BeginnerFlow projectId={P1} />);
    const panel = await screen.findByRole("region", { name: "多镜编排" });
    expect(await screen.findByText(/正在检查服务端的合成功能状态/)).toBeTruthy();
    for (const button of await within(panel).findAllByRole("button", { name: "加入" })) fireEvent.click(button);
    expect(panel.querySelectorAll("[data-selected-asset-id]")).toHaveLength(2);
    expect((within(panel).getByRole("button", { name: "预检编排" }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(panel).getByRole("button", { name: "开始多镜合成" }) as HTMLButtonElement).disabled).toBe(true);
    // The approved cut is still listed and downloadable: viewing does not depend on compose.
    expect(await within(panel).findByRole("button", { name: "下载 MP4" })).toBeTruthy();
    await act(async () => { answer(); });
    await waitFor(() => expect((within(panel).getByRole("button", { name: "预检编排" }) as HTMLButtonElement).disabled).toBe(false));
    expect(panel.querySelectorAll("[data-selected-asset-id]")).toHaveLength(2);
  });

  it.each([
    { legacyCompositesOff: false, enabled: false },
    { legacyCompositesOff: true, enabled: false },
    { legacyCompositesOff: true, enabled: true },
  ])("step 5 shows 2/2 and the closed state (legacy=$legacyCompositesOff, capability=$enabled)", async ({ legacyCompositesOff, enabled }) => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=final`);
    capabilities = { compose: { shot: true, episode: enabled } };
    install({ [P1]: sceneWorld({ legacyCompositesOff, episodes: [episode(1, "APPROVED")], project: { episodeCount: 1 },
      candidates: { "episode-1": [candidate("cut-a", 1), candidate("cut-b", 2)] } }) });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByText("集级合成由平台统一开启，目前还没开。")).toBeTruthy();
    expect(screen.getByText("已确认单镜进度 2/2")).toBeTruthy();
    expect(screen.getByRole("button", { name: "第 5 步 出成片：还不能完成" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /第 1 集 · — 还不能完成/ })).toBeTruthy();
    expect(screen.queryByText(/部分进度没有读到|暂时不能确认是否完成|Episode compose is not enabled/)).toBeNull();
    expect(screen.queryByText(/排好顺序，预检后提交合成/)).toBeNull();
    const panel = await screen.findByRole("region", { name: "多镜编排" });
    for (const button of await within(panel).findAllByRole("button", { name: "加入" })) fireEvent.click(button);
    expect((within(panel).getByRole("button", { name: "预检编排" }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(panel).getByRole("button", { name: "开始多镜合成" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "重新查询成片" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "重新检查功能状态" }).length).toBeGreaterThan(0);
  });
});

describe("refresh banner tells the truth about retries (PR #53 review 1)", () => {
  it("a failed reread while idle shows 正在自动重试 and recovers without a click", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=story`);
    const world: World = { title: "夜班", story: story("DRAFT"), episodes: [] };
    install({ [P1]: world });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("heading", { name: "第 1 步 · 定故事" })).toBeTruthy();
    world.projectFailures = 1;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(await screen.findByText(/正在自动重试/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/正在自动重试/)).toBeNull(), { timeout: 6000 });
  });
});

describe("primary action targets the episode behind the step state (Issue #54 A)", () => {
  it("episode 1 DRAFT shown, episode 2 REJECTED: 查看原因并修改 opens episode 2 and keeps episode 1's draft", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=script`);
    window.sessionStorage.setItem(`ads-draft:${P1}:script:episode-1:script-1`, JSON.stringify({ fingerprint: "f", idempotencyKey: "k",
      payload: { mode: "text", text: "第一集草稿", raw: "", parsed: null, sourceId: null }, ifMatch: 1 }));
    install({ [P1]: { title: "夜班", story: story("APPROVED"), episodes: [episode(1, "DRAFT"), episode(2, "REJECTED"), episode(3, "APPROVED")] } });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("tab", { name: /第 1 集/, selected: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看原因并修改" }));
    expect(await screen.findByRole("tab", { name: /第 2 集 · ！ 需要处理/, selected: true })).toBeTruthy();
    expect(window.sessionStorage.getItem(`ads-draft:${P1}:script:episode-1:script-1`)).toContain("第一集草稿");
  });
});

/** A capability answer that never comes and ignores abort, like a stuck connection. */
const never = () => new Promise<Response>(() => undefined);

describe("a stuck capability read ends with a timeout and a retry (Issue #54 C)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  it("never answers: after the timeout the page stops waiting, says so, and a retry recovers", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    capabilityQueue = [never];
    install({ [P1]: sceneWorld() });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByText(/正在检查服务端的合成功能状态/)).toBeTruthy();
    await advance(14_000);
    expect(screen.queryByText(/功能状态检查超时，请重试/)).toBeNull();
    await advance(1_000);
    expect(await screen.findByText(/功能状态检查超时，请重试/)).toBeTruthy();
    // The stuck read was cancelled; no new read starts by itself.
    expect(capabilitySignals[0]?.aborted).toBe(true);
    expect(capabilityReads).toBe(1);
    await advance(60_000);
    expect(capabilityReads).toBe(1);
    expect(screen.queryByRole("button", { name: "选一个镜头试做" })).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "重新检查功能状态" })[0]!);
    expect(await screen.findByRole("button", { name: "选一个镜头试做" })).toBeTruthy();
    expect(capabilityReads).toBe(2);
  });

  it("an old read answering after its timeout (success or failure) never overrides the retry", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    let lateClosed!: () => void;
    let lateFailure!: () => void;
    capabilityQueue = [
      () => new Promise<Response>((done) => { lateClosed = () => done(capabilityAnswer({ shot: false, episode: false })); }),
      () => new Promise<Response>((done) => { lateFailure = () => done(capabilityAnswer(503)); }),
    ];
    install({ [P1]: sceneWorld() });
    render(<BeginnerFlow projectId={P1} />);
    await advance(15_000);
    fireEvent.click((await screen.findAllByRole("button", { name: "重新检查功能状态" }))[0]!);
    await advance(15_000);
    expect(await screen.findByText(/功能状态检查超时，请重试/)).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "重新检查功能状态" })[0]!);
    expect(await screen.findByRole("button", { name: "选一个镜头试做" })).toBeTruthy();
    await act(async () => { lateClosed(); lateFailure(); });
    await advance(100);
    expect(screen.getByRole("button", { name: "选一个镜头试做" })).toBeTruthy();
    expect(screen.queryByText(/当前环境没有开启单镜成片所需的功能/)).toBeNull();
    expect(screen.queryByText(/没能读取服务端的合成功能状态/)).toBeNull();
  });

  it("rapid clicks while a check runs start one read; a quick answer never shows the timeout", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    capabilities = { compose: { shot: false, episode: false } };
    install({ [P1]: sceneWorld() });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByText(/当前环境没有开启单镜成片所需的功能/)).toBeTruthy();
    capabilityQueue = [never];
    fireEvent.click(screen.getAllByRole("button", { name: "重新检查功能状态" })[0]!);
    for (const button of screen.queryAllByRole("button", { name: /功能状态/ })) fireEvent.click(button);
    expect(capabilityReads).toBe(2);
    await advance(15_000);
    capabilities = { compose: { shot: true, episode: true } };
    fireEvent.click(screen.getAllByRole("button", { name: "重新检查功能状态" })[0]!);
    expect(await screen.findByRole("button", { name: "选一个镜头试做" })).toBeTruthy();
    await advance(30_000);
    expect(screen.queryByText(/功能状态检查超时/)).toBeNull();
  });

  it("switching works or unmounting cancels the pending read and its timer", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    capabilityQueue = [never, never];
    install({ [P1]: sceneWorld(), [P2]: sceneWorld({ title: "第二部" }) });
    const view = render(<BeginnerFlow projectId={P1} />);
    await waitFor(() => expect(capabilityReads).toBe(1));
    view.rerender(<BeginnerFlow projectId={P2} />);
    await waitFor(() => expect(capabilityReads).toBe(2));
    expect(capabilitySignals[0]?.aborted).toBe(true);
    view.unmount();
    expect(capabilitySignals[1]?.aborted).toBe(true);
    await advance(30_000);
    expect(capabilityReads).toBe(2);
  });
});

describe("a closed compose notice always offers a recheck (Issue #54 D)", () => {
  it("试一段 done on episode 1, episode 2 unfinished, shot compose closed: the notice rechecks and reopens", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    capabilities = { compose: { shot: false, episode: false } };
    const approved = [episode(1, "APPROVED"), episode(2, "APPROVED"), episode(3, null)];
    install({ [P1]: sceneWorld({ episodes: approved, candidates: { "episode-1": [{ shotId: "one" }] } }) });
    render(<BeginnerFlow projectId={P1} />);
    const notice = await screen.findByText(/当前环境没有开启单镜成片所需的功能/);
    // The step is done, so the primary action continues; the recheck lives in the notice.
    expect(screen.getByRole("button", { name: "继续下一步" })).toBeTruthy();
    const box = notice.closest("[role='status']") as HTMLElement;
    capabilities = { compose: { shot: true, episode: true } };
    const before = capabilityReads;
    fireEvent.click(within(box).getByRole("button", { name: "重新检查功能状态" }));
    await waitFor(() => expect(screen.queryByText(/当前环境没有开启单镜成片所需的功能/)).toBeNull());
    expect(capabilityReads).toBe(before + 1);
    expect(screen.getByRole("button", { name: "继续下一步" })).toBeTruthy();
  });

  it("every episode cut done and episode compose closed: recheck is offered, the approved cut stays downloadable and the arrangement stays", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=final`);
    capabilities = { compose: { shot: true, episode: false } };
    const approved = [episode(1, "APPROVED"), episode(2, "APPROVED"), episode(3, "APPROVED")];
    const cut = (id: string) => ({ assetId: id, status: "ACTIVE", reviewStatus: "APPROVED", rowVersion: 2, durationMs: 2000,
      reviewedContentHash: "h", contentHash: "h", segments: [] }) as never;
    install({ [P1]: sceneWorld({ episodes: approved,
      candidates: { "episode-1": [candidate("cut-a", 1), candidate("cut-b", 2)], "episode-2": [{ shotId: "one" }, { shotId: "two" }], "episode-3": [{ shotId: "one" }, { shotId: "two" }] },
      composites: { "episode-1": [cut("e1-cut")], "episode-2": [cut("e2-cut")], "episode-3": [cut("e3-cut")] } }) });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("button", { name: "查看并下载成片" })).toBeTruthy();
    const notice = await screen.findByText(/集级合成由平台统一开启，目前还没开/);
    const panel = await screen.findByRole("region", { name: "多镜编排" });
    for (const button of await within(panel).findAllByRole("button", { name: "加入" })) fireEvent.click(button);
    expect(await within(panel).findByRole("button", { name: "下载 MP4" })).toBeTruthy();
    capabilities = { compose: { shot: true, episode: true } };
    fireEvent.click(within(notice.closest("[role='status']") as HTMLElement).getByRole("button", { name: "重新检查功能状态" }));
    await waitFor(() => expect((within(panel).getByRole("button", { name: "预检编排" }) as HTMLButtonElement).disabled).toBe(false));
    expect(panel.querySelectorAll("[data-selected-asset-id]")).toHaveLength(2);
    expect(within(panel).getByRole("button", { name: "下载 MP4" })).toBeTruthy();
    // Single-shot compose is open, so the sample step has no closed notice.
    fireEvent.click(screen.getByRole("button", { name: /第 4 步 试一段/ }));
    expect(screen.queryByText(/当前环境没有开启单镜成片所需的功能/)).toBeNull();
  });
});

describe("a timed-out capability read settles once (PR #55 review r4214455406)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  /** Like a real fetch: the request rejects with AbortError as soon as its signal aborts. */
  const honorsAbort = (signal?: AbortSignal) => new Promise<Response>((_, reject) => {
    signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
  });

  it("a fetch that honours the abort still ends on the timeout message, not the network error", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    capabilityQueue = [honorsAbort];
    install({ [P1]: sceneWorld() });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByText(/正在检查服务端的合成功能状态/)).toBeTruthy();
    await advance(15_000);
    await advance(100);
    expect(capabilitySignals[0]?.aborted).toBe(true);
    expect(await screen.findByText(/功能状态检查超时，请重试/)).toBeTruthy();
    expect(screen.queryByText(/没能读取服务端的合成功能状态/)).toBeNull();
    // The timeout released the check: a retry starts at once and recovers.
    fireEvent.click(screen.getAllByRole("button", { name: "重新检查功能状态" })[0]!);
    expect(await screen.findByRole("button", { name: "选一个镜头试做" })).toBeTruthy();
    expect(capabilityReads).toBe(2);
  });

  it.each([
    ["success", () => capabilityAnswer({ shot: true, episode: true })],
    ["failure", () => capabilityAnswer(503)],
  ])("a network that ignores the abort: a late %s before any retry does not replace the timeout", async (_label, late) => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    let answer!: () => void;
    capabilityQueue = [() => new Promise<Response>((done) => { answer = () => done(late()); })];
    install({ [P1]: sceneWorld() });
    render(<BeginnerFlow projectId={P1} />);
    await advance(15_000);
    expect(await screen.findByText(/功能状态检查超时，请重试/)).toBeTruthy();
    await act(async () => { answer(); });
    await advance(100);
    expect(screen.getByText(/功能状态检查超时，请重试/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "选一个镜头试做" })).toBeNull();
    expect(screen.queryByText(/没能读取服务端的合成功能状态/)).toBeNull();
  });
});

describe("round 8, 1: a series work stays in the text workbench (story and episode scripts only)", () => {
  /** Reads of media, cast or production facts: none may happen for a series work. */
  const MEDIA = /\/(scenes|shots|compose-candidates|composites|media|references)(\/|\?|$)/u;
  const seriesWorld = (episodes: ReturnType<typeof episode>[], count = episodes.length): World =>
    ({ title: "系列作品", story: story("APPROVED"), episodes, project: { writingMode: "series", episodeCount: count } });

  it.each([true, false])("media switched %s: only 定故事 and 看剧本, the text-only notice and the way back to the series page", async (on) => {
    capabilities = { compose: { shot: on, episode: on } };
    const calls = install({ [P1]: seriesWorld([episode(1, "DRAFT"), episode(2, null), episode(3, null)]) });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("heading", { name: "第 2 步 · 看剧本" })).toBeTruthy();
    const steps = within(screen.getByRole("navigation", { name: "创作步骤" })).getAllByRole("button");
    expect(steps.map((item) => item.getAttribute("aria-label"))).toEqual([expect.stringMatching(/^第 1 步 定故事/u), expect.stringMatching(/^第 2 步 看剧本/u)]);
    expect(screen.getByTestId("series-text-only").textContent).toContain("系列模式当前仅支持文本编剧");
    expect(screen.getByTestId("series-text-only").textContent).toContain("媒体生产尚未开放");
    expect(within(screen.getByTestId("series-text-only")).getByRole("link", { name: "返回系列编剧" }).getAttribute("href")).toBe(`/projects/${P1}/series`);
    expect(screen.queryByRole("button", { name: /试一段|出成片|定人物/u })).toBeNull();
    await waitFor(() => expect(calls.some((call) => call.includes("/scripts"))).toBe(true));
    expect(calls.filter((call) => MEDIA.test(call))).toEqual([]);
  });

  it.each(["cast", "sample", "final"])("an old ?step=%s link opens a text step; no media panel mounts and nothing is generated", async (old) => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=${old}`);
    const calls = install({ [P1]: seriesWorld([episode(1, "APPROVED"), episode(2, "DRAFT"), episode(3, null)]) });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("heading", { name: "第 2 步 · 看剧本" })).toBeTruthy();
    expect(window.location.search).toBe("?step=script");
    expect(document.querySelector("[data-beginner-picker], [aria-label='多镜编排'], [aria-label='费用'], [data-cast-choices]")).toBeNull();
    expect(screen.queryByText(/样片说明|单镜成片|集级合成/u)).toBeNull();
    await new Promise((done) => setTimeout(done, 30));
    expect(calls.filter((call) => MEDIA.test(call) || !call.startsWith("GET "))).toEqual([]);
  });

  it("every script approved: the step's action leads back to the series page, never into a media step", async () => {
    install({ [P1]: seriesWorld([episode(1, "APPROVED"), episode(2, "APPROVED"), episode(3, "APPROVED")]) });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("heading", { name: "第 2 步 · 看剧本" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "继续下一步" })).toBeNull();
    expect(screen.getByRole("link", { name: "返回系列编剧页" }).getAttribute("href")).toBe(`/projects/${P1}/series`);
  });

  it("all 60 episodes keep their own edit, review and source state; the scene and breakdown panels are not mounted", async () => {
    const episodes = Array.from({ length: 60 }, (_, index) => episode(index + 1, index === 0 ? "APPROVED" : index === 1 ? "DRAFT" : index === 2 ? "REJECTED" : null));
    episodes[3] = { ...episode(4, "DRAFT"), currentScriptFreshnessStatus: "STALE" };
    const calls = install({ [P1]: seriesWorld(episodes, 60) });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("heading", { name: "第 2 步 · 看剧本" })).toBeTruthy();
    const tabs = within(screen.getByRole("tablist", { name: "选择剧集" })).getAllByRole("tab");
    expect(tabs).toHaveLength(60);
    expect(tabs[0]!.textContent).toContain("已完成");
    expect(tabs[1]!.textContent).toContain("待确认");
    expect(tabs[59]!.textContent).toContain("第 60 集");
    fireEvent.click(tabs[3]!);
    await waitFor(() => expect(calls.some((call) => call.includes("/episodes/episode-4/scripts"))).toBe(true));
    expect(tabs[3]!.textContent).toMatch(/来源已更新|需要处理/u);
    expect(calls.filter((call) => MEDIA.test(call))).toEqual([]);
  });

  it("a short drama keeps its five steps, its media steps and their deep links", async () => {
    window.history.replaceState(null, "", `/projects/${P1}/create?step=sample`);
    install({ [P1]: { title: "短剧", story: story("APPROVED"), episodes: [episode(1, "APPROVED")], project: { writingMode: "short", episodeCount: 1 } } });
    render(<BeginnerFlow projectId={P1} />);
    expect(await screen.findByRole("heading", { name: "第 4 步 · 试一段" })).toBeTruthy();
    expect(within(screen.getByRole("navigation", { name: "创作步骤" })).getAllByRole("button")).toHaveLength(5);
    expect(screen.queryByTestId("series-text-only")).toBeNull();
  });
});
