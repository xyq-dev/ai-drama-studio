// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { FrameBoard, FrameImage, FrameQuote, FrameShot } from "@ai-drama/contracts";
import type { CastingView } from "../lib/casting-client";
import { StoryboardStudio } from "./storyboard-studio";

const base = "/api/v1/projects/project/auto-runs/writing/frames/1";
const picture = (id: string): FrameImage => ({
  id, source: "generated", url: base + "/images/" + id + "/content", createdAt: "2026-01-01",
});
const shot = (n: number): FrameShot => ({
  id: "s" + n, number: "0" + n, sceneNo: n === 5 ? 2 : 1, description: "分镜 " + n,
  action: "雨中回头", location: "公交站", angle: "平视", framing: "近景", seconds: 5,
  dialogue: [], imagePrompt: "夜景", videoPrompt: "", assetIds: ["C1"],
  images: n === 1 ? [picture("one"), picture("two")] : n === 2 ? [picture("candidate")] : [],
  adoptedId: n === 1 ? "one" : null,
});
const board: FrameBoard = {
  version: "current", episodeNo: 1, episodeNumbers: [1, 2], projectTitle: "雨夜", title: "重逢",
  shots: [1, 2, 3, 4, 5].map(shot), pending: ["s3"], issues: [], blocker: null,
  assets: [{ id: "C1", name: "林夏", description: "风衣", kind: "character", locked: false,
    shotIds: ["s1", "s2", "s3", "s4", "s5"], images: [], adoptedId: null }],
};
const quote: FrameQuote = {
  hash: "quoted", count: 1, amount: "0.20000000", unitPrice: "0.2", model: "mock-image",
  provider: "dashscope-media", items: [{ targetId: "s4", price: "0.20", referenceCount: 0 }],
};
const cast: CastingView = { actors: [], grants: [], bindings: [] };
function mount(overrides: Record<string, unknown> = {}, actors = cast) {
  const fetcher = vi.fn(async (input: string, _options?: RequestInit) => {
    if (input === "/api/v1/projects/project/casting") return Response.json(actors);
    if (!input.startsWith(base)) throw Error("Unexpected API " + input);
    const route = input.slice(base.length);
    const result = route in overrides ? overrides[route] : route === "/quote" ? quote : board;
    if (result instanceof Error) throw result;
    if (result instanceof Response) return result;
    return Response.json(result);
  });
  vi.stubGlobal("fetch", fetcher);
  render(<StoryboardStudio projectId="project" writingId="writing" episode={1} />);
  return () => fetcher.mock.calls.filter(([, init]) => init?.method === "POST")
    .map(([url, init]) => ({ url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) }));
}
const button = (name: string | RegExp) => screen.getAllByRole("button", { name }).at(-1) as HTMLButtonElement;
async function startBatch() {
  fireEvent.click(await screen.findByRole("button", { name: /补齐缺图（1）/ }));
  expect(button("查看报价").disabled).toBe(true);
  fireEvent.click(screen.getByLabelText(/已审核/));
  fireEvent.click(button("查看报价"));
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("skips existing candidates, pending jobs and other scenes, and sends only the confirmed quote", async () => {
  const posts = mount();
  await startBatch();
  const confirm = await screen.findByRole("button", { name: "确认生成 1 张" });
  const plan = { mode: "missing", version: "current", targetIds: ["s4"], authorApproved: true };
  expect(posts()).toMatchObject([{ url: base + "/quote", body: plan }]);
  expect(screen.getByText(/阿里云百炼/)).toBeTruthy();
  expect(screen.getAllByText("¥0.20")).toHaveLength(2);
  fireEvent.click(confirm);
  await screen.findByText(/已收到生成结果/);
  expect(posts()[1]?.body).toEqual({ ...plan, quoteHash: quote.hash, confirmed: true });
  expect(posts()[1]?.headers.get("Idempotency-Key")).toMatch(/^[a-f0-9-]{36}$/);
});

it("refreshes a changed FF estimate without automatically submitting a second paid request", async () => {
  const image = { ...quote, provider: "ff-api", model: "fixture-image", unitPrice: "1.50000000", amount: "1.50000000",
    items: [{ targetId: "s4", price: "1.50", referenceCount: 0 }] };
  const routes: Record<string, unknown> = { "/quote": image,
    "/generate": Response.json({ error: { code: "FRAME_PRICE_CHANGED", message: "报价已变化" } }, { status: 409 }) };
  const posts = mount(routes);
  await startBatch();
  await screen.findByText("¥1.50/张");
  expect(screen.getByText(/以 FF API 结算为准/)).toBeTruthy();
  routes["/quote"] = { ...image, hash: "new", unitPrice: "1.765", amount: "1.765", items: [{ ...image.items[0], price: "1.765" }] };
  fireEvent.click(button("确认生成 1 张"));
  await screen.findByText("¥1.765/张");
  expect(within(screen.getByRole("dialog")).getByRole("alert").textContent).toMatch(/核对新报价/);
  expect(posts().map(p => p.url)).toEqual([base + "/quote", base + "/generate", base + "/quote"]);
  routes["/generate"] = board;
  fireEvent.click(button("确认生成 1 张"));
  await screen.findByText(/已收到生成结果/);
  expect(posts()[3]?.body.quoteHash).toBe("new");
});

it("rejects an FF image quote whose unit price differs from the selected shot", async () => {
  const posts = mount({ "/quote": { ...quote, provider: "ff-api", unitPrice: "0.01" } });
  await startBatch();
  await screen.findByText(/报价或生成范围无法核对/);
  expect(posts()).toHaveLength(1);
});

it("rejects changed amounts before any model request", async () => {
  const posts = mount({ "/quote": { ...quote, amount: "0.21" } });
  await startBatch();
  await screen.findByText(/报价或生成范围无法核对/);
  expect(screen.queryByRole("button", { name: /确认生成/ })).toBeNull();
  expect(posts()).toHaveLength(1);
});

it("does not confirm if a quote unexpectedly includes a reference", async () => {
  mount({ "/quote": { ...quote, items: [{ ...quote.items[0], referenceCount: 1 }] } });
  await startBatch();
  await screen.findByText(/报价中的参考图/);
  expect(button("确认生成 1 张").disabled).toBe(true);
});

it("rereads instead of resending an ambiguous paid request", async () => {
  const posts = mount({ "/generate": new TypeError("offline") });
  await startBatch();
  fireEvent.click(await screen.findByRole("button", { name: "确认生成 1 张" }));
  await screen.findByText(/无法确认生成结果/);
  await waitFor(() => expect(screen.queryByText(/正在核对分镜/)).toBeNull());
  expect(posts().map(p => p.url)).toEqual([base + "/quote", base + "/generate"]);
});

it("previews without replacing, requires adoption and blocks vision for a missing adopted image", async () => {
  const posts = mount({ "/adopt": { ...board, shots: board.shots.map(s => s.id === "s1" ? { ...s, adoptedId: "two" } : s) } });
  fireEvent.click(await screen.findByRole("button", { name: "B 版" }));
  expect(screen.getByText(/B 版 · 预览中/)).toBeTruthy();
  fireEvent.click(button("采用 B 版"));
  expect(posts()).toHaveLength(0);
  fireEvent.click(button("确认采用"));
  await screen.findByText(/已采用新版本/);
  expect(posts()[0]?.body).toEqual({ version: board.version, targetId: "s1", imageId: "two" });
  expect(button("已采用 B 版").disabled).toBe(true);
  fireEvent.click(button("下一镜"));
  fireEvent.click(button("视频提示词"));
  expect(button("从首帧生成提示词").disabled).toBe(true);
});

it("edits only the selected prompt and sends no model request", async () => {
  const posts = mount();
  fireEvent.click(await screen.findByRole("button", { name: "夜景" }));
  fireEvent.change(screen.getByLabelText("提示词内容"), { target: { value: "新提示" } });
  fireEvent.click(button("保存"));
  await screen.findByText(/提示词已保存/);
  expect(posts()).toMatchObject([{ url: base + "/edit", body: { version: board.version, targetId: "s1", imagePrompt: "新提示" } }]);
});

it("routes a character upload through the private library, never the raw upload endpoint", async () => {
  const posts = mount();
  fireEvent.click(await screen.findByRole("button", { name: /角色.*林夏/ }));
  const details = within(screen.getByRole("region", { name: "素材详情" }));
  expect(details.getByText("指定演员")).toBeTruthy();
  fireEvent.click(details.getByText("上传参考图"));
  await screen.findByText("我的演员库");
  expect(screen.queryByLabelText("选择图片")).toBeNull();
  expect(posts()).toHaveLength(0);
});

it("blocks the quote when the selected actor no longer has an approved grant", async () => {
  const posts = mount({}, { ...cast, bindings: [{ writingRunId: "writing", characterId: "C1", grantId: "revoked" }] });
  fireEvent.click(await screen.findByRole("button", { name: /补齐缺图（1）/ }));
  expect(screen.getByText(/核对林夏的肖像授权/)).toBeTruthy();
  fireEvent.click(screen.getByLabelText(/已审核/));
  expect(button("查看报价").disabled).toBe(true);
  expect(posts()).toHaveLength(0);
});

it("keeps the workbench open if a commercial download is denied", async () => {
  const posts = mount({ "/images/one/content?download=1": new Response("", { status: 403 }) });
  await screen.findByText("夜景");
  fireEvent.click(button("下载图片"));
  await screen.findByText(/核对肖像授权是否包含商业发行/);
  expect(posts()).toHaveLength(0);
});

it("does not accept a changed grant even when the reference count is unchanged", async () => {
  const actors: CastingView = {
    actors: [{ id: "actor", name: "小禾", photoIds: ["portrait"] }],
    grants: [{ id: "approved", actorId: "actor", projectId: "project", uses: ["image"], expiresOn: "2035-01-01",
      status: "approved", reason: null, portraitProofId: "proof", photoProofId: "license" }],
    bindings: [{ writingRunId: "writing", characterId: "C1", grantId: "approved" }],
  };
  const posts = mount({ "/quote": { ...quote, items: [{ ...quote.items[0], referenceCount: 1,
    actorBindings: [{ characterId: "C1", grantId: "replacement" }] }] } }, actors);
  await startBatch();
  await screen.findByText(/报价中的参考图/);
  expect(button("确认生成 1 张").disabled).toBe(true);
  expect(posts()).toHaveLength(1);
});
