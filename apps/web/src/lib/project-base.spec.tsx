// @vitest-environment happy-dom
// useProjectBase against a stubbed fetch with controllable answers and fake timers. No browser or server.
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POLL_MS, REFERENCE_WORKFLOW_TYPE, useProjectBase, type WorkflowRun } from "./project-base";

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

function composeRun(state: string): WorkflowRun {
  return { id: "run-compose", type: "MEDIA_COMPOSE", status: state, createdAt: "2026-10-07T00:00:00.000Z",
    jobs: [{ id: "job-compose", kind: "MEDIA_COMPOSE", state, errorCode: null, errorMessage: null, sourceShotRevisionId: null,
      composeEpisodeId: "e1" }] };
}

interface Server {
  runs: WorkflowRun[];
  /** Answers for /projects/:id, consumed in order; a function is awaited (to hold or fail a request). */
  project: Array<() => Promise<Response>>;
  runsHold?: Promise<void>;
  /** How many of the next workflow-runs reads answer 503. */
  runsFail?: number;
  /** Answers for the next workflow-runs reads, taken in order before the rules above (to hold one read). */
  runsQueue?: Array<() => Promise<Response>>;
  calls: string[];
}

function install(server: Server) {
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = String(input).split("?")[0] ?? "";
    server.calls.push(path);
    if (/^\/api\/v1\/projects\/[^/]+$/.test(path)) {
      const next = server.project.shift();
      if (next) return next();
      const id = path.split("/").at(-1);
      return json({ id, title: `作品 ${id?.slice(0, 2)}`, premise: "", version: 1, status: "ACTIVE" });
    }
    if (path.endsWith("/workflow-runs")) {
      const queued = server.runsQueue?.shift();
      if (queued) return queued();
      if (server.runsHold) await server.runsHold;
      if (server.runsFail) {
        server.runsFail -= 1;
        return json({ error: { code: "UNAVAILABLE", message: "暂时不可用" } }, 503);
      }
      return json(server.runs);
    }
    if (path.endsWith("/episodes")) return json({ items: [] });
    return json({ items: [], nextCursor: null });
  }));
}

const projectReads = (server: Server) => server.calls.filter((path) => /^\/api\/v1\/projects\/[^/]+$/.test(path)).length;

let visibility: "visible" | "hidden" = "visible";

function setVisibility(next: "visible" | "hidden") {
  visibility = next;
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
}

const runsReads = (server: Server) => server.calls.filter((path) => path.endsWith("/workflow-runs")).length;

async function settle() {
  await act(async () => { for (let index = 0; index < 20; index += 1) await Promise.resolve(); });
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useProjectBase follows compose runs it did not submit (final review 1)", () => {
  it("keeps reading a RUNNING compose found on entry, and stops once it is SUCCEEDED", async () => {
    const server: Server = { runs: [composeRun("RUNNING")], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    expect(result.current.allRuns[0]?.status).toBe("RUNNING");
    const epoch = result.current.imageEpoch;
    expect(runsReads(server)).toBe(1);
    await advance(2000);
    expect(runsReads(server)).toBe(2);
    server.runs = [composeRun("SUCCEEDED")];
    await advance(2000);
    expect(runsReads(server)).toBe(3);
    expect(result.current.allRuns[0]?.status).toBe("SUCCEEDED");
    // The compose finishing rereads the media and progress facts.
    expect(result.current.imageEpoch).toBe(epoch + 1);
    await advance(20_000);
    expect(runsReads(server)).toBe(3);
  });

  it.each(["FAILED", "CANCELED"])("leaves 处理中 when the compose is %s and stops reading", async (state) => {
    const server: Server = { runs: [composeRun("RUNNING")], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    server.runs = [composeRun(state)];
    await advance(2000);
    expect(result.current.allRuns[0]?.status).toBe(state);
    const reads = runsReads(server);
    await advance(20_000);
    expect(runsReads(server)).toBe(reads);
  });

  it("never overlaps reads while one is slow", async () => {
    const server: Server = { runs: [composeRun("RUNNING")], project: [], calls: [] };
    install(server);
    renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    let release!: () => void;
    server.runsHold = new Promise<void>((done) => { release = done; });
    await advance(2000);
    expect(runsReads(server)).toBe(2);
    await advance(20_000);
    // Still the one slow read: nothing was scheduled while it was in flight.
    expect(runsReads(server)).toBe(2);
    server.runsHold = undefined;
    await act(async () => { release(); await Promise.resolve(); });
    await settle();
    await advance(2000);
    expect(runsReads(server)).toBe(3);
  });
});

describe("useProjectBase ignores answers of superseded loads (final review 3)", () => {
  it("holds the next write until a superseding reread has installed the current project version", async () => {
    const server: Server = { runs: [], calls: [], project: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();

    let finishSaveRead!: () => void;
    let finishBackgroundRead!: () => void;
    const project = (version: number) => json({ id: P1, title: "作品", premise: "", version, status: "ACTIVE" });
    server.project.push(
      () => new Promise(resolve => { finishSaveRead = () => resolve(project(2)); }),
      () => new Promise(resolve => { finishBackgroundRead = () => resolve(project(3)); }),
    );
    const resumed = vi.fn();
    act(() => { void result.current.reloadAfterWrite().then(resumed); });
    act(() => { void result.current.reloadBase(); });
    finishSaveRead();
    await settle();
    expect(resumed).not.toHaveBeenCalled();
    finishBackgroundRead();
    await settle();
    expect(resumed).toHaveBeenCalledOnce();
    expect(result.current.project?.version).toBe(3);
  });

  it("does not let an old load's late failure overwrite a newer success", async () => {
    let failOld!: () => void;
    const server: Server = { runs: [], calls: [], project: [
      () => new Promise<Response>((done) => { failOld = () => done(json({ error: { code: "INTERNAL", message: "旧请求失败" } }, 500)); }),
    ] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    expect(result.current.loading).toBe(true);
    await act(async () => { await result.current.reloadBase(); });
    expect(result.current.project?.id).toBe(P1);
    await act(async () => { failOld(); });
    await settle();
    expect(result.current.error).toBeNull();
    expect(result.current.project?.id).toBe(P1);
  });

  it("keeps loading on while the current load runs, whatever an older load's finally does", async () => {
    let failOld!: () => void;
    let finishNew!: () => void;
    const server: Server = { runs: [], calls: [], project: [
      () => new Promise<Response>((done) => { failOld = () => done(json({ error: { code: "INTERNAL", message: "旧" } }, 500)); }),
      () => new Promise<Response>((done) => { finishNew = () => done(json({ id: P2, title: "新作品", premise: "", version: 1, status: "ACTIVE" })); }),
    ] };
    install(server);
    const { result, rerender } = renderHook(({ id }) => useProjectBase(id, "失败"), { initialProps: { id: P1 } });
    await settle();
    rerender({ id: P2 });
    await settle();
    await act(async () => { failOld(); });
    await settle();
    // The old project's failure neither closes the new load nor shows as the new project's error.
    expect(result.current.loading).toBe(true);
    expect(result.current.error).toBeNull();
    await act(async () => { finishNew(); });
    await settle();
    expect(result.current.loading).toBe(false);
    expect(result.current.project?.id).toBe(P2);
    expect(result.current.error).toBeNull();
  });

  it("shows a real failure of the current load, and clears it after a later success", async () => {
    const server: Server = { runs: [], calls: [], project: [
      async () => json({ error: { code: "INTERNAL", message: "当前失败" } }, 500),
    ] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    expect(result.current.error).toBe("当前失败");
    expect(result.current.loading).toBe(false);
    // reloadBase still rejects for the current request, so callers do not mistake a failure for success.
    server.project.push(async () => json({ error: { code: "INTERNAL", message: "再次失败" } }, 500));
    await act(async () => { await expect(result.current.reloadBase()).rejects.toMatchObject({ detail: "再次失败" }); });
    await act(async () => { await result.current.reloadBase(); });
    expect(result.current.error).toBeNull();
    expect(result.current.project?.id).toBe(P1);
  });
});

describe("useProjectBase survives one rewrite-proxy reset on the initial load (M4 revision-history)", () => {
  it("shows the project when locations and workflow-runs are reset once, and stays failed when the reset repeats", async () => {
    const once = new Set<string>();
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const path = String(input).split("?")[0] ?? "";
      if ((path.endsWith("/locations") || path.endsWith("/workflow-runs")) && !once.has(path)) {
        once.add(path);
        return new Response("Internal Server Error", { status: 500, headers: { "content-type": "text/plain" } });
      }
      if (/^\/api\/v1\/projects\/[^/]+$/.test(path)) {
        return json({ id: path.split("/").at(-1), title: "M3 AV E2E", premise: "", version: 1, status: "ACTIVE" });
      }
      if (path.endsWith("/workflow-runs")) return json([]);
      if (path.endsWith("/episodes")) return json({ items: [] });
      return json({ items: [], nextCursor: null });
    }));
    const recovered = renderHook(() => useProjectBase(P1, "工作台加载失败"));
    await settle();
    expect(recovered.result.current.loading).toBe(false);
    expect(recovered.result.current.error).toBeNull();
    expect(recovered.result.current.project?.title).toBe("M3 AV E2E");
    expect([...once].sort()).toEqual([`/api/v1/projects/${P1}/locations`, `/api/v1/projects/${P1}/workflow-runs`].sort());
    recovered.unmount();

    let locations = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const path = String(input).split("?")[0] ?? "";
      if (path.endsWith("/locations")) {
        locations += 1;
        return new Response("Internal Server Error", { status: 500 });
      }
      if (/^\/api\/v1\/projects\/[^/]+$/.test(path)) {
        return json({ id: P1, title: "M3 AV E2E", premise: "", version: 1, status: "ACTIVE" });
      }
      if (path.endsWith("/workflow-runs")) return json([]);
      if (path.endsWith("/episodes")) return json({ items: [] });
      return json({ items: [], nextCursor: null });
    }));
    const stuck = renderHook(() => useProjectBase(P1, "工作台加载失败"));
    await settle();
    expect(stuck.result.current.loading).toBe(false);
    expect(stuck.result.current.project).toBeNull();
    expect(stuck.result.current.error).toBe("工作台加载失败");
    expect(locations).toBe(2);
    stuck.unmount();
  });
});

describe("useProjectBase keeps one loading identity per project (Issue #52 item 9)", () => {
  it("does not let the superseded initial load end a same-project reload still in flight", async () => {
    let finishOld!: () => void;
    let finishNew!: () => void;
    const answer = () => json({ id: P1, title: "作品", premise: "", version: 1, status: "ACTIVE" });
    const server: Server = { runs: [], calls: [], project: [
      () => new Promise<Response>((done) => { finishOld = () => done(answer()); }),
      () => new Promise<Response>((done) => { finishNew = () => done(answer()); }),
    ] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    let manual!: Promise<void>;
    act(() => { manual = result.current.reloadBase(); });
    await settle();
    await act(async () => { finishOld(); });
    await settle();
    // The initial request was superseded: it writes nothing, and its end does not end the newer read.
    expect(result.current.loading).toBe(true);
    expect(result.current.project).toBeNull();
    await act(async () => { finishNew(); await manual; });
    await settle();
    expect(result.current.loading).toBe(false);
    expect(result.current.project?.id).toBe(P1);
  });

  it("shows the failure of the reload that superseded the initial load", async () => {
    let finishOld!: () => void;
    const server: Server = { runs: [], calls: [], project: [
      () => new Promise<Response>((done) => { finishOld = () => done(json({ id: P1, title: "旧", premise: "", version: 1, status: "ACTIVE" })); }),
      async () => json({ error: { code: "INTERNAL", message: "新读取失败" } }, 500),
    ] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    await act(async () => { await result.current.reloadBase().catch(() => undefined); });
    await act(async () => { finishOld(); });
    await settle();
    expect(result.current.loading).toBe(false);
    expect(result.current.project).toBeNull();
    expect(result.current.error).toBe("新读取失败");
  });

  it("a background reload never turns loading back on or clears what is shown", async () => {
    let finish!: () => void;
    const server: Server = { runs: [], calls: [], project: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    expect(result.current.project?.id).toBe(P1);
    server.project.push(() => new Promise<Response>((done) => { finish = () => done(json({ id: P1, title: "改名", premise: "", version: 2, status: "ACTIVE" })); }));
    let manual!: Promise<void>;
    act(() => { manual = result.current.reloadBase(); });
    await settle();
    expect(result.current.loading).toBe(false);
    expect(result.current.project?.id).toBe(P1);
    await act(async () => { finish(); await manual; });
    expect(result.current.project?.title).toBe("改名");
  });
});

describe("useProjectBase recovers polling after a failed visible refresh (Issue #52 item 7)", () => {
  it("a connection reset on the visible reread still raises the retry notice, then clears", async () => {
    const server: Server = { runs: [composeRun("RUNNING")], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    setVisibility("hidden");
    await advance(2000);
    server.project.push(async () => { throw new TypeError("Failed to fetch"); });
    setVisibility("visible");
    await settle();
    expect(result.current.refreshFailed).toBe(true);
    expect(result.current.project?.id).toBe(P1);
    expect(result.current.error).toBeNull();
    await advance(10_000);
    expect(result.current.refreshFailed).toBe(false);
  });

  it("hidden, visible, one 503, and the terminal state still appears by itself", async () => {
    const server: Server = { runs: [composeRun("RUNNING")], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    setVisibility("hidden");
    await advance(2000);
    const hiddenReads = server.calls.length;
    await advance(60_000);
    // Nothing is read while hidden.
    expect(server.calls.length).toBe(hiddenReads);
    // The job finishes meanwhile; the first visible reread hits a transient 503 on the project read, so
    // Promise.all drops the workflow answer too.
    server.runs = [composeRun("SUCCEEDED")];
    server.project.push(async () => json({ error: { code: "UNAVAILABLE", message: "暂时不可用" } }, 503));
    setVisibility("visible");
    await settle();
    expect(result.current.allRuns[0]?.status).toBe("RUNNING");
    expect(result.current.refreshFailed).toBe(true);
    // No click, no reload: the bounded retry rereads the base and reaches the terminal state.
    await advance(10_000);
    expect(result.current.allRuns[0]?.status).toBe("SUCCEEDED");
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.error).toBeNull();
    const reads = server.calls.length;
    await advance(60_000);
    // Terminal: nothing more is read.
    expect(server.calls.length).toBe(reads);
  });

  it("does not start a second visible refresh while the first is still in flight", async () => {
    const server: Server = { runs: [composeRun("RUNNING")], project: [], calls: [] };
    install(server);
    renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    setVisibility("hidden");
    await advance(2000);
    let release!: () => void;
    server.project.push(() => new Promise<Response>((done) => { release = () => done(json({ id: P1, title: "作品", premise: "", version: 1, status: "ACTIVE" })); }));
    const before = projectReads(server);
    setVisibility("visible");
    setVisibility("hidden");
    setVisibility("visible");
    await settle();
    expect(projectReads(server)).toBe(before + 1);
    await advance(20_000);
    expect(projectReads(server)).toBe(before + 1);
    await act(async () => { release(); });
    await settle();
  });

  it("backs off while workflow reads keep failing instead of retrying every two seconds", async () => {
    const server: Server = { runs: [composeRun("RUNNING")], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    expect(result.current.allRuns[0]?.status).toBe("RUNNING");
    server.runsFail = 1000;
    const before = runsReads(server);
    await advance(60_000);
    // 2 s, 4 s, 8 s, 16 s, 30 s: a bounded rate, never a tight loop.
    expect(runsReads(server) - before).toBeLessThanOrEqual(6);
    expect(runsReads(server) - before).toBeGreaterThanOrEqual(3);
    server.runsFail = 0;
    server.runs = [composeRun("SUCCEEDED")];
    await advance(60_000);
    expect(result.current.allRuns[0]?.status).toBe("SUCCEEDED");
  });
});

describe("useProjectBase wakes the retry after an idle read failure (PR #53 review 1)", () => {
  it("idle, callback reread gets a 503, the server recovers: the page reads again by itself and finds the new job", async () => {
    const server: Server = { runs: [], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    // Nothing runs: the poll chain has ended.
    await advance(30_000);
    const idle = projectReads(server);
    // A save or compose callback rereads; that read fails once, and a job was accepted meanwhile.
    server.project.push(async () => json({ error: { code: "UNAVAILABLE", message: "暂时不可用" } }, 503));
    server.runs = [composeRun("QUEUED")];
    await act(async () => { await result.current.reloadBase().catch(() => undefined); });
    expect(result.current.refreshFailed).toBe(true);
    // No click: the retry runs, reads the new job, and keeps following it to its end.
    await advance(2000);
    expect(projectReads(server)).toBe(idle + 2);
    expect(result.current.refreshPaused).toBe(false);
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.allRuns[0]?.status).toBe("QUEUED");
    server.runs = [composeRun("SUCCEEDED")];
    await advance(2000);
    expect(result.current.allRuns[0]?.status).toBe("SUCCEEDED");
    const reads = server.calls.length;
    await advance(120_000);
    expect(server.calls.length).toBe(reads);
  });

  it("one retry chain only: repeated failed callbacks do not stack timers, and slow retries never overlap", async () => {
    const server: Server = { runs: [], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    await advance(30_000);
    const idle = projectReads(server);
    for (let index = 0; index < 3; index += 1) {
      server.project.push(async () => json({ error: { code: "UNAVAILABLE", message: "x" } }, 503));
      await act(async () => { await result.current.reloadBase().catch(() => undefined); });
    }
    expect(projectReads(server)).toBe(idle + 3);
    let release!: () => void;
    server.project.push(() => new Promise<Response>((done) => { release = () => done(json({ id: P1, title: "作品", premise: "", version: 1, status: "ACTIVE" })); }));
    await advance(2000);
    expect(projectReads(server)).toBe(idle + 4);
    await advance(60_000);
    // Still the one slow retry: nothing else was started.
    expect(projectReads(server)).toBe(idle + 4);
    await act(async () => { release(); });
    await settle();
    expect(result.current.refreshFailed).toBe(false);
    await advance(60_000);
    expect(projectReads(server)).toBe(idle + 4);
  });

  it("pauses while hidden and resumes the pending retry when visible", async () => {
    const server: Server = { runs: [], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    server.project.push(async () => json({ error: { code: "UNAVAILABLE", message: "x" } }, 503));
    await act(async () => { await result.current.reloadBase().catch(() => undefined); });
    setVisibility("hidden");
    const hidden = server.calls.length;
    await advance(60_000);
    expect(server.calls.length).toBe(hidden);
    setVisibility("visible");
    await settle();
    expect(result.current.refreshFailed).toBe(false);
  });

  it("a switched or unmounted project never wakes its old retry", async () => {
    const server: Server = { runs: [], project: [], calls: [] };
    install(server);
    const { result, rerender, unmount } = renderHook(({ id }) => useProjectBase(id, "失败"), { initialProps: { id: P1 } });
    await settle();
    let failOld!: () => void;
    server.project.push(() => new Promise<Response>((done) => { failOld = () => done(json({ error: { code: "UNAVAILABLE", message: "x" } }, 503)); }));
    let pending!: Promise<void>;
    act(() => { pending = result.current.reloadBase().catch(() => undefined); });
    rerender({ id: P2 });
    await settle();
    await act(async () => { failOld(); await pending; });
    expect(result.current.refreshFailed).toBe(false);
    const after = server.calls.filter((path) => path.includes(P1)).length;
    await advance(60_000);
    expect(server.calls.filter((path) => path.includes(P1)).length).toBe(after);
    unmount();
    const total = server.calls.length;
    await advance(60_000);
    expect(server.calls.length).toBe(total);
  });

  it("after the automatic retries are used up it says so, and a manual retry recovers", async () => {
    const server: Server = { runs: [], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    const fail = async () => json({ error: { code: "UNAVAILABLE", message: "x" } }, 503);
    server.project.push(fail, fail, fail, fail, fail, fail, fail, fail);
    await act(async () => { await result.current.reloadBase().catch(() => undefined); });
    await advance(600_000);
    expect(result.current.refreshFailed).toBe(true);
    expect(result.current.refreshPaused).toBe(true);
    const reads = projectReads(server);
    await advance(600_000);
    expect(projectReads(server)).toBe(reads);
    server.project.length = 0;
    await act(async () => { await result.current.retryNow(); });
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.refreshPaused).toBe(false);
  });
});

describe("a current successful reread ends the failure backoff (Issue #54 B)", () => {
  const fail = async () => json({ error: { code: "UNAVAILABLE", message: "x" } }, 503);

  it("retries exhausted, an outside reread succeeds, a new 503 gets automatic retries again", async () => {
    const server: Server = { runs: [], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    server.project.push(fail, fail, fail, fail, fail, fail, fail, fail);
    await act(async () => { await result.current.reloadBase().catch(() => undefined); });
    await advance(600_000);
    expect(result.current.refreshPaused).toBe(true);
    server.project.length = 0;
    await act(async () => { await result.current.reloadBase(); });
    expect(result.current.refreshPaused).toBe(false);
    expect(result.current.refreshFailed).toBe(false);
    server.project.push(fail);
    await act(async () => { await result.current.reloadBase().catch(() => undefined); });
    expect(result.current.refreshPaused).toBe(false);
    const reads = projectReads(server);
    await advance(2000);
    expect(projectReads(server)).toBe(reads + 1);
    expect(result.current.refreshFailed).toBe(false);
  });

  it("after failed retries, an outside success that finds a new job follows it at the normal interval", async () => {
    const server: Server = { runs: [], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    server.project.push(fail, fail, fail);
    await act(async () => { await result.current.reloadBase().catch(() => undefined); });
    await advance(2000);
    await advance(4000);
    // Two automatic retries failed: the next one waits 8 s.
    expect(server.project).toHaveLength(0);
    server.runs = [composeRun("QUEUED")];
    await act(async () => { await result.current.reloadBase(); });
    const runs = runsReads(server);
    await advance(2000);
    expect(runsReads(server)).toBe(runs + 1);
    server.runs = [composeRun("SUCCEEDED")];
    await advance(2000);
    expect(result.current.allRuns[0]?.status).toBe("SUCCEEDED");
    const total = server.calls.length;
    await advance(120_000);
    expect(server.calls.length).toBe(total);
  });

  it("an old success arriving after a newer failure does not clear that failure", async () => {
    const server: Server = { runs: [], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    let finishOld!: () => void;
    server.project.push(() => new Promise<Response>((done) => { finishOld = () => done(json({ id: P1, title: "旧", premise: "", version: 1, status: "ACTIVE" })); }), fail);
    let old!: Promise<void>;
    act(() => { old = result.current.reloadBase(); });
    await act(async () => { await result.current.reloadBase().catch(() => undefined); });
    await act(async () => { finishOld(); await old; });
    expect(result.current.refreshFailed).toBe(true);
    expect(result.current.project?.title).not.toBe("旧");
    await advance(2000);
    expect(result.current.refreshFailed).toBe(false);
  });

  it("an old failure arriving after a newer success adds no failure and starts no retry", async () => {
    const server: Server = { runs: [], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    let failOld!: () => void;
    server.project.push(() => new Promise<Response>((done) => { failOld = () => done(json({ error: { code: "UNAVAILABLE", message: "x" } }, 503)); }));
    let old!: Promise<void>;
    act(() => { old = result.current.reloadBase().catch(() => undefined); });
    await act(async () => { await result.current.reloadBase(); });
    await act(async () => { failOld(); await old; });
    expect(result.current.refreshFailed).toBe(false);
    const reads = server.calls.length;
    await advance(60_000);
    expect(server.calls.length).toBe(reads);
  });

  it("several callbacks finishing together leave one chain: no stacked timers, no overlapping reads", async () => {
    const server: Server = { runs: [composeRun("RUNNING")], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    await act(async () => { await Promise.all([result.current.reloadBase(), result.current.reloadBase(), result.current.reloadBase()]); });
    const runs = runsReads(server);
    await advance(2000);
    expect(runsReads(server)).toBe(runs + 1);
    await advance(2000);
    expect(runsReads(server)).toBe(runs + 2);
  });
});

describe("a superseded workflow poll failure does not restart the backoff (PR #55 review r4214682662)", () => {
  const unavailable = () => json({ error: { code: "UNAVAILABLE", message: "x" } }, 503);

  it("poll held, a full reread succeeds with the job still running, the old poll fails: the next poll keeps the normal interval", async () => {
    const server: Server = { runs: [composeRun("RUNNING")], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    let failOld!: () => void;
    server.runsQueue = [() => new Promise<Response>((done) => { failOld = () => done(unavailable()); })];
    await advance(POLL_MS);
    // The poll is in flight and held.
    const heldAt = runsReads(server);
    await act(async () => { await result.current.reloadBase(); });
    expect(result.current.allRuns[0]?.status).toBe("RUNNING");
    await act(async () => { failOld(); });
    await settle();
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.refreshPaused).toBe(false);
    expect(result.current.error).toBeNull();
    const before = runsReads(server);
    expect(before).toBe(heldAt + 1);
    await advance(POLL_MS);
    // Normal interval, not the doubled backoff.
    expect(runsReads(server)).toBe(before + 1);
  });

  it("a current poll failure still backs off", async () => {
    const server: Server = { runs: [composeRun("RUNNING")], project: [], calls: [] };
    install(server);
    renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    server.runsQueue = [async () => unavailable()];
    await advance(POLL_MS);
    const after = runsReads(server);
    await advance(POLL_MS);
    expect(runsReads(server)).toBe(after);
    await advance(POLL_MS);
    expect(runsReads(server)).toBe(after + 1);
  });

  it("an old work's poll failing after a switch or unmount changes nothing", async () => {
    const server: Server = { runs: [composeRun("RUNNING")], project: [], calls: [] };
    install(server);
    const { result, rerender, unmount } = renderHook(({ id }) => useProjectBase(id, "失败"), { initialProps: { id: P1 } });
    await settle();
    let failOld!: () => void;
    server.runsQueue = [() => new Promise<Response>((done) => { failOld = () => done(unavailable()); })];
    await advance(POLL_MS);
    server.runs = [];
    rerender({ id: P2 });
    await settle();
    await act(async () => { failOld(); });
    await settle();
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.error).toBeNull();
    const reads = server.calls.length;
    await advance(60_000);
    expect(server.calls.length).toBe(reads);
    unmount();
  });
});

function referenceRun(state: string): WorkflowRun {
  return { id: "run-reference", type: REFERENCE_WORKFLOW_TYPE, status: state, createdAt: "2026-10-13T00:00:00.000Z",
    jobs: [{ id: "job-reference", kind: REFERENCE_WORKFLOW_TYPE, state, errorCode: null, errorMessage: null }] };
}

describe("a character reference job accepted while nothing runs reaches the task list (PR #49 review 1)", () => {
  it("idle, the panel's acceptance callback rereads: the job is listed and followed to its end without touching text or media", async () => {
    const server: Server = { runs: [], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    // Nothing runs: the poll chain has ended, and on its own nothing would read the runs again.
    await advance(30_000);
    const idleReads = runsReads(server);
    expect(result.current.workflows).toHaveLength(0);
    // The reference panel got its 202 and calls back with its project (EntityPane wires it to reloadForProject).
    server.runs = [referenceRun("QUEUED")];
    act(() => { result.current.reloadForProject(P1); });
    await settle();
    expect(runsReads(server)).toBe(idleReads + 1);
    expect(result.current.workflows.map((run) => run.type)).toEqual([REFERENCE_WORKFLOW_TYPE]);
    const epochs = { image: result.current.imageEpoch, refresh: result.current.refreshEpoch,
      reference: result.current.referenceEpoch };
    // Followed like other tasks until terminal.
    server.runs = [referenceRun("SUCCEEDED")];
    await advance(POLL_MS);
    expect(result.current.workflows[0]?.status).toBe("SUCCEEDED");
    // The reference panel is told (referenceEpoch); text entities and shot media are not reloaded for it.
    expect(result.current.imageEpoch).toBe(epochs.image);
    expect(result.current.refreshEpoch).toBe(epochs.refresh);
    expect(result.current.referenceEpoch).toBe(epochs.reference + 1);
    const reads = server.calls.length;
    await advance(60_000);
    expect(server.calls.length).toBe(reads);
  });
});

describe("a reference run this page did not accept still refreshes the panel when it ends (Codex review on 0541b1b)", () => {
  it("found RUNNING on entry (another tab, or a reload): its terminal state bumps referenceEpoch once", async () => {
    const server: Server = { runs: [referenceRun("RUNNING")], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    const start = { reference: result.current.referenceEpoch, image: result.current.imageEpoch, refresh: result.current.refreshEpoch };
    await advance(POLL_MS);
    expect(result.current.referenceEpoch).toBe(start.reference);
    server.runs = [referenceRun("FAILED")];
    await advance(POLL_MS);
    expect(result.current.referenceEpoch).toBe(start.reference + 1);
    expect(result.current.imageEpoch).toBe(start.image);
    expect(result.current.refreshEpoch).toBe(start.refresh);
    // Terminal on entry or seen again: no further bumps.
    await advance(60_000);
    expect(result.current.referenceEpoch).toBe(start.reference + 1);
  });

  it("a run first seen already terminal bumps it once (Codex review on eaea3dd)", async () => {
    const server: Server = { runs: [referenceRun("SUCCEEDED")], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    expect(result.current.referenceEpoch).toBe(1);
    await act(async () => { await result.current.reloadBase(); });
    expect(result.current.referenceEpoch).toBe(1);
  });

  it("a job started and finished in another tab while this one was hidden is picked up on return", async () => {
    const server: Server = { runs: [], project: [], calls: [] };
    install(server);
    const { result } = renderHook(() => useProjectBase(P1, "失败"));
    await settle();
    setVisibility("hidden");
    // Meanwhile another tab submits a reference job and it completes; this tab never saw it running.
    server.runs = [referenceRun("SUCCEEDED")];
    const before = result.current.referenceEpoch;
    setVisibility("visible");
    await settle();
    expect(result.current.workflows[0]?.status).toBe("SUCCEEDED");
    expect(result.current.referenceEpoch).toBe(before + 1);
  });
});

describe("reloadForProject only rereads the project still shown (Codex review on b6aef4a)", () => {
  it("drops a late acceptance for a project the page has left, so old data never replaces the new project's", async () => {
    const server: Server = { runs: [], project: [], calls: [] };
    install(server);
    const { result, rerender } = renderHook(({ id }) => useProjectBase(id, "失败"), { initialProps: { id: P1 } });
    await settle();
    const lateCallback = result.current.reloadForProject;
    rerender({ id: P2 });
    await settle();
    expect(result.current.project?.id).toBe(P2);
    const reads = server.calls.length;
    // The P1 panel's 202 arrives now, through the callback it was given while P1 was shown.
    act(() => { lateCallback(P1); });
    await settle();
    expect(server.calls.length).toBe(reads);
    expect(result.current.project?.id).toBe(P2);
    // For the project shown, it rereads.
    act(() => { result.current.reloadForProject(P2); });
    await settle();
    expect(server.calls.slice(reads)).toContain(`/api/v1/projects/${P2}/workflow-runs`);
    expect(result.current.project?.id).toBe(P2);
  });
});
