// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SCRIPT_BREAKDOWN_LIMITS, type ScriptBreakdownOptionsView } from "@ai-drama/contracts";
import type { AutoStoryboardEpisode, AutoStoryboardShot, AutoStoryboardView, StoryboardGate } from "../lib/auto-episode-storyboards-client";
import { AutoEpisodeStoryboards } from "./auto-episode-storyboards";

const P = "11111111-1111-4111-8111-111111111111";
const R = "22222222-2222-4222-8222-222222222222";
const A = "33333333-3333-4333-8333-333333333333";
const B = "44444444-4444-4444-8444-444444444444";
const ASSET = "55555555-5555-4555-8555-555555555555";
const Q = "66666666-6666-4666-8666-666666666666";
const AUTH = "77777777-7777-4777-8777-777777777777";
const J = "88888888-8888-4888-8888-888888888888";
const BASE = `/api/v1/projects/${P}/auto-runs/${R}/storyboards`;
const shot = (id: string, state: AutoStoryboardShot["state"] = "ready", asset: string | null = null): AutoStoryboardShot => ({
  shotRevisionId: id, shotId: id, caption: id === A ? "门口一镜" : "庭院二镜",
  state, jobId: null, quoteId: null, previewAssetId: asset, keptAssetId: null,
});
const episode = (episodeNo: number, shots = [shot(A)], blocked: StoryboardGate | null = null): AutoStoryboardEpisode => ({
  episodeNo, episodeId: episodeNo === 1 ? A : B, blocked, shots,
});
const view = (...episodes: AutoStoryboardEpisode[]): AutoStoryboardView => ({
  imageAvailable: true, selectionAvailable: true, characterReferencesAvailable: false, episodes,
});

function fixture(initial = view(episode(1)), secondQuote: Partial<Record<"currency" | "providerConfigurationId" | "providerConfigurationVersion" | "priceVersion", string>> = {}) {
  const state = { value: initial, authorizationFailure: "", generationRefusal: "", loseReceiptFor: "", zeroQuote: false, breakdownOptions: null as ScriptBreakdownOptionsView | null };
  const writes: Array<{ method: string; url: string; body: unknown; key: string | null }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
    const method = options?.method ?? "GET";
    if (method === "GET") {
      if (url === BASE) return Response.json(state.value);
      if (url.endsWith("/writing/script-breakdowns/options")) return state.breakdownOptions
        ? Response.json(state.breakdownOptions) : Response.json({}, { status: 503 });
      return Response.json({}, { status: 404 });
    }
    writes.push({ method, url, body: JSON.parse(String(options?.body)), key: new Headers(options?.headers).get("Idempotency-Key") });
    if (url.endsWith("/quote")) return Response.json({
      quoteId: Q, inputHash: "e".repeat(64), capability: "image.generate", currency: "USD",
      estimatedAmount: state.zeroQuote ? "0" : url.includes(A) ? "0.1" : "0.2",
      maximumAmount: "1", expiresAt: "2099-01-01T00:00:00.000Z",
      providerConfigurationId: J, providerConfigurationVersion: "1", priceVersion: "1",
      actualCost: "unknown", singleOperation: true,
      ...(url.includes(B) ? secondQuote : {}),
    });
    if (url.endsWith("/authorize")) {
      if (state.authorizationFailure === "network") throw new TypeError("network");
      if (state.authorizationFailure === "503") return Response.json({ error: { code: "REAL_MEDIA_NOT_READY", message: "暂时无法授权。" } }, { status: 503 });
      return Response.json({ quoteId: Q, budgetAuthorizationId: AUTH });
    }
    if (url.endsWith("/generate")) {
      if (state.loseReceiptFor && url.includes(state.loseReceiptFor)) throw new TypeError("network");
      if (state.generationRefusal) return Response.json({ error: { code: state.generationRefusal, message: "暂时无法提交生成。" } }, { status: 503 });
      return Response.json({ jobId: J, workflowRunId: J });
    }
    if (url.endsWith("/selection")) return Response.json({ selectedAssetId: ASSET });
    throw new Error(`Unexpected route ${url}`);
  }));
  return { state, writes };
}

async function confirmSingleShot() {
  await screen.findByText("0.1 USD");
  fireEvent.click(screen.getByRole("checkbox", { name: "确认按上述额度生成分镜图" }));
  fireEvent.click(screen.getByRole("button", { name: "确认生成 1 镜" }));
}
afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe("Auto episode storyboard", () => {
  it.each([{ currency: "CNY" }, { providerConfigurationId: AUTH }, { providerConfigurationVersion: "2" }, { priceVersion: "2" }])(
    "discards a mixed batch before showing a total or authorizing it (%j)", async (change) => {
      const { writes } = fixture(view(episode(1), episode(2, [shot(B)])), change);
      render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
      expect(await screen.findByText(/报价期间生图服务或价格发生变化/)).toBeTruthy();
      expect(screen.queryByText(/合计估算/)).toBeNull();
      expect(screen.queryByRole("button", { name: /确认生成/ })).toBeNull();
      expect(writes).toHaveLength(2);
      expect(writes.every((item) => item.url.endsWith("/quote"))).toBe(true);
    },
  );

  it("opens an exact scoped estimate once and authorizes only after confirmation", async () => {
    const { writes } = fixture(view(episode(1, [shot(A)]), episode(2, [shot(B)])));
    const page = render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    expect(await screen.findByText("0.3 USD")).toBeTruthy();
    expect(screen.getByText(/预计生成 2 张图，每镜一张/)).toBeTruthy();
    expect(screen.getByText("第 2 集 · 第 1 镜，共 1 镜")).toBeTruthy();
    expect(writes.map((item) => item.body)).toEqual([
      { capability: "image.generate", autoStoryboardRunId: R, imageProvider: "openai-media" },
      { capability: "image.generate", autoStoryboardRunId: R, imageProvider: "openai-media" },
    ]);
    page.rerender(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote refreshKey={1} />);
    expect(writes).toHaveLength(2);
    fireEvent.click(screen.getByRole("checkbox", { name: "确认按上述额度生成分镜图" }));
    fireEvent.click(screen.getByRole("button", { name: "确认生成 2 镜" }));
    await waitFor(() => expect(writes.filter((item) => item.url.endsWith("/generate"))).toHaveLength(2));
    const authorization = writes.find((item) => item.url.endsWith("/authorize"))!;
    const generate = writes.find((item) => item.url.endsWith("/generate"))!;
    expect(authorization.key).toBe(generate.key);
    expect(authorization.body).toMatchObject({ maximumAmount: "0.1", confirmedUncertainJobIds: [] });
  });

  it("holds paid quotes behind script gates and lets an explicit failed-shot retry skip all other shots", async () => {
    const { state, writes } = fixture(view(episode(1, [shot(A, "failed")]), episode(2, [], "script_review_required")));
    const page = render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    expect(await screen.findByText("请先审核通过本集剧本。")).toBeTruthy();
    expect(writes).toHaveLength(0);
    state.value = view(episode(1, [shot(A, "failed"), shot(B, "unknown")]));
    page.rerender(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote={false} refreshKey={1} />);
    expect(await screen.findByText("结果待核实")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重试本镜 门口一镜" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]?.url).toContain(`/shot-revisions/${A}/`);
  });

  it("manually quotes only ready shots and explains which episodes were skipped", async () => {
    const { writes } = fixture(view(episode(1), episode(2, [], "shots_not_ready")));
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    const all = screen.getByRole("button", { name: "为全部集生成分镜头" }) as HTMLButtonElement;
    await waitFor(() => expect(all.disabled).toBe(false));
    expect(writes).toHaveLength(0);
    fireEvent.click(all);
    expect(await screen.findByText(/第 2 集已跳过/)).toBeTruthy();
    expect(writes).toEqual([expect.objectContaining({ url: expect.stringContaining(`/shot-revisions/${A}/real-media/quote`) })]);
  });

  it("explains missing image provider configuration without quoting or substituting a provider", async () => {
    const { writes } = fixture({ ...view(episode(1)), imageAvailable: false });
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote storyboardImageProvider="dashscope-media" />);
    await screen.findByTestId("auto-storyboard-unavailable");
    expect(screen.getByTestId("auto-storyboard-unavailable").textContent).toContain("暂停生成分镜图");
    expect(screen.getByTestId("auto-storyboard-unavailable").textContent).not.toMatch(/百炼|OpenAI|qwen/);
    expect(screen.getByTestId("auto-storyboard-keep-note").textContent).toContain("不等于分镜审核通过");
    expect((screen.getByRole("button", { name: "生成这一集的分镜头" }) as HTMLButtonElement).disabled).toBe(true);
    expect(writes).toEqual([]);
  });

  it("passes frozen imageProvider into quote body and accepts CNY quotes", async () => {
    const { state, writes } = fixture(view(episode(1, [shot(A)])));
    vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
      const method = options?.method ?? "GET";
      if (method === "GET" && url === BASE) return Response.json(state.value);
      if (method === "GET") return Response.json({}, { status: 404 });
      writes.push({ method, url, body: JSON.parse(String(options?.body)), key: new Headers(options?.headers).get("Idempotency-Key") });
      if (url.endsWith("/quote")) return Response.json({
        quoteId: Q, inputHash: "e".repeat(64), capability: "image.generate", currency: "CNY",
        estimatedAmount: "0.12", maximumAmount: "1", expiresAt: "2099-01-01T00:00:00.000Z",
        providerConfigurationId: J, providerConfigurationVersion: "1", priceVersion: "1",
        actualCost: "unknown", singleOperation: true,
      });
      throw new Error(`Unexpected route ${url}`);
    }));
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote={false} storyboardImageProvider="dashscope-media" />);
    fireEvent.click(await screen.findByRole("button", { name: "生成本镜 门口一镜" }));
    expect(await screen.findByText("0.12 CNY")).toBeTruthy();
    expect(writes[0]?.body).toEqual({
      capability: "image.generate", autoStoryboardRunId: R, imageProvider: "dashscope-media",
    });
  });

  it("upload mode shows file input, never quotes, and completes UploadSession then keep", async () => {
    const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const writes: Array<{ method: string; url: string; body: unknown; headers?: Headers }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
      const method = options?.method ?? "GET";
      const headers = new Headers(options?.headers);
      if (method === "GET" && url === BASE) {
        return Response.json({
          ...view(episode(1, [shot(A)])),
          imageAvailable: false,
        });
      }
      if (method === "GET") return Response.json({}, { status: 404 });
      writes.push({ method, url, body: options?.body ?? null, headers });
      if (url.endsWith("/assets/uploads")) {
        return Response.json({
          uploadSession: {
            id: sessionId, projectId: P, storageProvider: "s3", temporaryStorageKey: "uploads/tmp",
            expectedMimeType: "image/png", expectedByteSize: 4, expectedContentHash: "a".repeat(64),
            status: "PENDING", expiresAt: "2099-01-01T00:00:00.000Z", createdBy: "u", createdAt: "2026-01-01T00:00:00.000Z",
            completedAt: null, completedAssetId: null, sourceShotRevisionId: A,
          },
          uploadUrl: `/api/v1/asset-upload-sessions/${sessionId}/object`,
        }, { status: 201 });
      }
      if (url.endsWith("/object") && method === "PUT") {
        return Response.json({
          uploadSession: {
            id: sessionId, projectId: P, storageProvider: "s3", temporaryStorageKey: "uploads/tmp",
            expectedMimeType: "image/png", expectedByteSize: 4, expectedContentHash: "a".repeat(64),
            status: "UPLOADED", expiresAt: "2099-01-01T00:00:00.000Z", createdBy: "u", createdAt: "2026-01-01T00:00:00.000Z",
            completedAt: null, completedAssetId: null, sourceShotRevisionId: A,
          },
        });
      }
      if (url.endsWith("/complete")) return Response.json({ assetId: ASSET });
      if (url.endsWith("/selection")) return Response.json({ selectedAssetId: ASSET });
      throw new Error(`Unexpected route ${url}`);
    }));
    // Deterministic digest for the tiny PNG-like bytes used below.
    const digest = new Uint8Array(32).fill(0xaa);
    vi.stubGlobal("crypto", {
      ...crypto,
      subtle: { digest: async () => digest.buffer },
      randomUUID: crypto.randomUUID.bind(crypto),
    });
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote storyboardSource="upload" />);
    expect(await screen.findByTestId("auto-storyboard-upload-mode-note")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "为全部集生成分镜头" })).toBeNull();
    expect(screen.queryByRole("button", { name: "生成本镜 门口一镜" })).toBeNull();
    const input = await screen.findByTestId(`auto-storyboard-upload-${A}`) as HTMLInputElement;
    const file = new File([new Uint8Array([1, 2, 3, 4])], "shot.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(writes.some((item) => item.url.endsWith("/selection"))).toBe(true));
    expect(writes.some((item) => String(item.url).includes("/quote"))).toBe(false);
    expect(writes.some((item) => String(item.url).includes("/authorize"))).toBe(false);
    const put = writes.find((item) => item.method === "PUT");
    expect(put?.headers?.get("Content-Type")).toBe("image/png");
    expect(put?.headers?.get("X-Content-SHA256")).toBe("aa".repeat(32));
    expect(screen.getByTestId("auto-storyboard-keep-note").textContent).toContain("不等于分镜审核通过");
  });

  it("opens a quote only after confirmation gates and never treats keep as review approval", async () => {
    const { writes } = fixture(view(episode(1, [shot(A)])));
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote={false} />);
    expect(await screen.findByTestId("auto-storyboard-keep-note")).toBeTruthy();
    expect(screen.getByTestId("auto-storyboard-keep-note").textContent).toContain("未审核不得进入后续受控制作");
    expect(writes).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "生成本镜 门口一镜" }));
    expect(await screen.findByText("0.1 USD")).toBeTruthy();
    expect(writes).toHaveLength(1);
    expect(writes[0]?.url).toMatch(/\/quote$/u);
    expect(writes.some((item) => item.url.endsWith("/authorize") || item.url.endsWith("/generate"))).toBe(false);
    fireEvent.click(screen.getByRole("checkbox", { name: "确认按上述额度生成分镜图" }));
    fireEvent.click(screen.getByRole("button", { name: "确认生成 1 镜" }));
    await waitFor(() => expect(writes.filter((item) => item.url.endsWith("/generate"))).toHaveLength(1));
  });

  it("phase 5: unconfirmed quote click is not billed and never auto-submits authorize/generate or external publish", async () => {
    const { writes } = fixture(view(episode(1, [shot(A)])));
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote={false} />);
    fireEvent.click(await screen.findByRole("button", { name: "生成本镜 门口一镜" }));
    expect(await screen.findByText("0.1 USD")).toBeTruthy();
    const confirm = screen.getByRole("button", { name: "确认生成 1 镜" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(writes.every((item) => item.url.endsWith("/quote"))).toBe(true);
    expect(writes.some((item) => item.url.endsWith("/authorize") || item.url.endsWith("/generate"))).toBe(false);
    expect(screen.getByTestId("auto-storyboard-keep-note").textContent).toContain("不等于分镜审核通过");
    expect(screen.queryByRole("button", { name: /一键发布|发布到红果|发布到抖音|自动外发|发布/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /一键发布|发布到红果|发布到抖音/ })).toBeNull();
  });

  it.each([
    ["TITLE_WRITING_DISABLED", "当前未开启 AI 剧本拆解。"],
    ["SCRIPT_BREAKDOWN_STORAGE_UNAVAILABLE", "剧本拆解的数据存储还没有就绪。"],
  ])("explains %s without starting a breakdown or quoting images", async (code, message) => {
    const { state, writes } = fixture(view(episode(1, [], "shots_not_ready")));
    state.breakdownOptions = { enabled: code !== "TITLE_WRITING_DISABLED", code, storageReady: code === "TITLE_WRITING_DISABLED",
      operatorTokenRequired: false, defaultProvider: null, providers: [], maxCallsPerDay: 30, callCapPerRun: 3,
      billing: "unknown", limits: SCRIPT_BREAKDOWN_LIMITS };
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    await screen.findByText(message);
    expect(screen.getByRole("link", { name: "打开第 1 集工作台" }).getAttribute("href"))
      .toBe(`/projects/${P}?focus=script&episode=1#script-breakdown`);
    expect(writes).toEqual([]);
  });

  it("waits for the full episode gate and never requests authorization for a zero quote", async () => {
    const { state, writes } = fixture(view(episode(1, [], "script_not_placed")));
    state.zeroQuote = true;
    const page = render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    await screen.findByText("请先把本集剧本写入作品。");
    expect(writes).toHaveLength(0);
    state.value = view(episode(1));
    page.rerender(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote refreshKey={1} />);
    expect(await screen.findByText(/报价不可核实/)).toBeTruthy();
    expect(writes).toHaveLength(1);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText("0 USD", { exact: true })).toBeNull();
  });

  it.each(["network", "503"])("replays only the saved authorization after %s and submits the same confirmed request", async (failure) => {
    const { state, writes } = fixture();
    state.authorizationFailure = failure;
    const initial = render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    await screen.findByText("0.1 USD");
    fireEvent.click(screen.getByRole("checkbox", { name: "确认按上述额度生成分镜图" }));
    fireEvent.click(screen.getByRole("button", { name: "确认生成 1 镜" }));
    await waitFor(() => expect(writes).toHaveLength(2));
    const [quote, originalAuthorization] = writes;
    expect(originalAuthorization?.url).toMatch(/\/authorize$/u);
    expect(originalAuthorization?.key).toBeTruthy();

    initial.unmount();
    state.authorizationFailure = "";
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    const resume = await screen.findByRole("button", { name: "继续上次授权 门口一镜" });
    expect(writes).toEqual([quote, originalAuthorization]);

    fireEvent.click(resume);
    await waitFor(() => expect(writes).toHaveLength(4));
    expect(writes[2]).toEqual(originalAuthorization);
    expect(writes[3]).toMatchObject({ url: expect.stringMatching(/\/generate$/u),
      key: originalAuthorization?.key, body: { quoteId: Q, budgetAuthorizationId: AUTH } });
  });

  it("only reads the existing job when the same quote has been submitted before authorization recovery", async () => {
    const { state, writes } = fixture();
    state.authorizationFailure = "network";
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    await screen.findByText("0.1 USD");
    fireEvent.click(screen.getByRole("checkbox", { name: "确认按上述额度生成分镜图" }));
    fireEvent.click(screen.getByRole("button", { name: "确认生成 1 镜" }));
    const resume = await screen.findByRole("button", { name: "继续上次授权 门口一镜" });

    state.value = view(episode(1, [{ ...shot(A, "unknown"), jobId: J, quoteId: Q }]));
    fireEvent.click(resume);
    await screen.findByText("结果待核实", { exact: true });
    expect(writes).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "继续上次授权 门口一镜" })).toBeNull();
  });

  it("clears expired authorization-only recovery without sending an authorization, a quote, or a generation", async () => {
    const { state, writes } = fixture();
    state.authorizationFailure = "503";
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    await screen.findByText("0.1 USD");
    fireEvent.click(screen.getByRole("checkbox", { name: "确认按上述额度生成分镜图" }));
    fireEvent.click(screen.getByRole("button", { name: "确认生成 1 镜" }));
    const resume = await screen.findByRole("button", { name: "继续上次授权 门口一镜" });

    const time = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2099-01-01T00:00:00.000Z"));
    try {
      fireEvent.click(resume);
      await screen.findByText("上次报价已过期，尚未提交出图。请重新报价。");
      await waitFor(() => expect(screen.queryByRole("button", { name: "继续上次授权 门口一镜" })).toBeNull());
      expect(writes).toHaveLength(2);
    } finally { time.mockRestore(); }
  });

  it("continues the same authorized request after a definite generation rejection and reload", async () => {
    const { state, writes } = fixture();
    state.generationRefusal = "AUTO_STORYBOARD_OPENAI_UNAVAILABLE";
    const initial = render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    await confirmSingleShot();
    await screen.findByRole("button", { name: "继续上次出图 门口一镜" });
    const originalWrites = [...writes];
    expect(originalWrites.map((row) => row.url.split("/").at(-1))).toEqual(["quote", "authorize", "generate"]);
    expect(originalWrites[1]?.body).toMatchObject({ quoteId: Q, maximumAmount: "0.1" });
    expect(originalWrites[2]).toMatchObject({ key: originalWrites[1]?.key, body: { quoteId: Q, budgetAuthorizationId: AUTH } });

    initial.unmount();
    state.generationRefusal = "";
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    const resume = await screen.findByRole("button", { name: "继续上次出图 门口一镜" });
    expect(writes).toEqual(originalWrites);
    fireEvent.click(resume);
    await screen.findByText("任务已受理，等待核实状态");
    expect(writes).toEqual([...originalWrites, originalWrites[2]]);
  });

  it("only reads the matching job when a previously rejected generation has an existing request", async () => {
    const { state, writes } = fixture();
    state.generationRefusal = "AUTO_STORYBOARD_OPENAI_UNAVAILABLE";
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    await confirmSingleShot();
    const resume = await screen.findByRole("button", { name: "继续上次出图 门口一镜" });

    state.value = view(episode(1, [{ ...shot(A, "unknown"), jobId: J, quoteId: Q }]));
    fireEvent.click(resume);
    await screen.findByText("结果待核实", { exact: true });
    expect(writes).toHaveLength(3);
    expect(screen.queryByRole("button", { name: "继续上次出图 门口一镜" })).toBeNull();
  });

  it("stops after a recovery loses the generation receipt, even when a preceding refusal was definite", async () => {
    const { state, writes } = fixture();
    state.generationRefusal = "REAL_MEDIA_STORAGE_NOT_READY";
    const initial = render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    await confirmSingleShot();
    const resume = await screen.findByRole("button", { name: "继续上次出图 门口一镜" });

    state.loseReceiptFor = A;
    fireEvent.click(resume);
    await screen.findByText("提交结果待核实", { exact: true });
    const originalWrites = [...writes];
    expect(originalWrites).toHaveLength(4);
    expect(originalWrites[3]).toEqual(originalWrites[2]);
    initial.unmount();
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    await screen.findByText("提交结果待核实", { exact: true });
    expect(screen.queryByRole("button", { name: "继续上次出图 门口一镜" })).toBeNull();
    expect(writes).toEqual(originalWrites);
  });

  it("does not treat an unclassified 503 as a definite generation rejection", async () => {
    const { state, writes } = fixture();
    state.generationRefusal = "UNAVAILABLE";
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    await confirmSingleShot();
    await screen.findByText("提交结果待核实", { exact: true });
    expect(screen.queryByRole("button", { name: "继续上次出图 门口一镜" })).toBeNull();
    expect(writes).toHaveLength(3);
  });

  it("clears an expired authorized quote after a definite generation rejection without starting a new request", async () => {
    const { state, writes } = fixture();
    state.generationRefusal = "AUTO_STORYBOARD_OPENAI_UNAVAILABLE";
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    await confirmSingleShot();
    const resume = await screen.findByRole("button", { name: "继续上次出图 门口一镜" });

    const time = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2099-01-01T00:00:00.000Z"));
    try {
      fireEvent.click(resume);
      await screen.findByText("上次报价已过期，尚未提交出图。请重新报价。");
      await screen.findByRole("button", { name: "生成本镜 门口一镜" });
      expect(writes).toHaveLength(3);
    } finally { time.mockRestore(); }
  });

  it("pauses one unconfirmed shot while submitting the other, and never reposts the lost receipt after refresh", async () => {
    const { state, writes } = fixture(view(episode(1, [shot(A), shot(B)])));
    state.loseReceiptFor = A;
    const first = render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    await screen.findByText("0.3 USD");
    fireEvent.click(screen.getByRole("checkbox", { name: "确认按上述额度生成分镜图" }));
    fireEvent.click(screen.getByRole("button", { name: "确认生成 2 镜" }));
    await screen.findByText("提交结果待核实");
    await screen.findByText("任务已受理，等待核实状态");
    expect(writes.filter((row) => row.url.endsWith("/generate")).map((row) => row.url)).toEqual([
      expect.stringContaining(`/shot-revisions/${A}/`),
      expect.stringContaining(`/shot-revisions/${B}/`),
    ]);
    state.value = view(episode(1, [{ ...shot(A, "failed"), jobId: AUTH, quoteId: B }, { ...shot(B, "generated", ASSET), jobId: J, quoteId: Q }]));
    const previous = writes.length;
    first.unmount();
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote />);
    await screen.findByText("提交结果待核实");
    expect(screen.queryByRole("button", { name: "重试本镜 门口一镜" })).toBeNull();
    expect(screen.queryByRole("button", { name: "继续上次授权 门口一镜" })).toBeNull();
    expect(writes).toHaveLength(previous);
    state.value = view(episode(1, [{ ...shot(A, "unknown"), jobId: AUTH, quoteId: Q }]));
    fireEvent.click(screen.getByRole("button", { name: "刷新分镜图状态" }));
    await screen.findByText("结果待核实", { exact: true });
    expect(writes).toHaveLength(previous);
  });

  it("keeps a successful candidate with an explicit compare-and-set", async () => {
    const { writes } = fixture(view(episode(1, [shot(A, "generated", ASSET)])));
    render(<AutoEpisodeStoryboards projectId={P} runId={R} autoQuote={false} />);
    expect((await screen.findByTestId("auto-storyboard-keep-note")).textContent).toContain("不等于分镜审核通过");
    fireEvent.click(await screen.findByRole("button", { name: "保留本图 门口一镜" }));
    await waitFor(() => expect(writes).toEqual([expect.objectContaining({
      method: "PUT", url: `${BASE}/${A}/selection`, body: { assetId: ASSET, expectedSelectedAssetId: null },
    })]));
    // Keep only selects the image draft; it is not a storyboard-review approval write.
    expect(writes.every((item) => !item.url.includes("/review") && !String(item.body).includes("APPROVE"))).toBe(true);
  });
});
