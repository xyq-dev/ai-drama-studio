// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { boundActor, castingClient, castingFileError, type CastingGrant, type CastingView } from "../lib/casting-client";
import { CastingLibrary } from "./casting-library";
import { CastingReview } from "./casting-review";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const actor = { id: "actor", name: "演员 01", photoIds: ["front", "side"] };
const grant: CastingGrant = { id: "g1", projectId: "p", actorId: actor.id, uses: ["image"], portraitProofId: "p1", photoProofId: "p2",
  expiresOn: "2099-12-31", status: "approved", reason: null };
const data = (grants: CastingGrant[] = [grant]): CastingView => ({
  actors: [actor], grants, bindings: [{ characterId: "C1", grantId: "g1", writingRunId: "previous" }],
});
const props = { projectId: "p", projectTitle: "雨停之前", runId: "new", episodeNo: 1, character: { id: "C1", name: "林夏" },
  shots: [{ id: "s1", number: 1, description: "背影" }], onClose: vi.fn(), onChanged: vi.fn() };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const pick = (label: string, file: File) => fireEvent.change(document.querySelector('input[type=file][aria-label="' + label + '"]')!, { target: { files: [file] } });

it("keeps the actor and character separate across writing runs and checks the current binding", async () => {
  expect(boundActor(data(), "new", "C1")).toBeUndefined();
  expect(boundActor(data(), "previous", "C1")?.actor.id).toBe("actor");
  const network = vi.fn(async (_url: string, init: RequestInit) => init.method === "POST" ? response({ ok: true }) : response(data()));
  vi.stubGlobal("fetch", network);
  render(<CastingLibrary {...props} />);
  await screen.findByRole("button", { name: "确认绑定到林夏" });
  click("四分之三侧面");
  expect(screen.getByAltText("演员 01定妆照").getAttribute("src")).toBe("/api/v1/casting/files/side");
  expect(network).toHaveBeenCalledTimes(1);
  click("确认绑定到林夏");
  await waitFor(() => expect(props.onClose).toHaveBeenCalled());
  expect(network.mock.calls[1]?.[0]).toBe("/api/v1/projects/p/casting/bind");
  expect(JSON.parse(String(network.mock.calls[1]?.[1].body))).toEqual({ writingRunId: "new", characterId: "C1", grantId: "g1", expectedGrantId: null });
});

it.each(["pending", "revoked", "rejected", "expired"] as const)("does not offer to bind a %s grant", async status => {
  vi.spyOn(castingClient, "read").mockResolvedValue(data([{ ...grant, status }]));
  render(<CastingLibrary {...props} />);
  expect((await screen.findByRole("button", { name: /暂不能绑定/ }) as HTMLButtonElement).disabled).toBe(true);
});

it("previews locally and uploads private photos separately from evidence only after explicit consent", async () => {
  const photo = new File(["front"], "face.png", { type: "image/png" });
  const proof = new File(["signed"], "permission.jpg", { type: "image/jpeg" });
  expect(castingFileError(new File(["text"], "text.jpg", { type: "text/plain" }))).toMatch(/JPG/);
  const network = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === "GET") return response(data([]));
    if (url.includes("files?kind=")) return response({ id: url.includes("photo") ? "pic" : "evidence" });
    return response({ actorId: "actor", grantId: "g2" });
  });
  vi.stubGlobal("fetch", network);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  render(<CastingLibrary {...props} />);
  await screen.findByText("我的演员库");
  click("上传指定照片");
  pick("正面主图", photo);
  click("下一步，填写授权");
  fireEvent.change(screen.getByLabelText("演员名称"), { target: { value: "演员 01" } });
  pick("演员肖像授权", proof);
  fireEvent.click(screen.getByLabelText("两项许可在同一份文件中"));
  fireEvent.change(screen.getByLabelText("有效期至"), { target: { value: "2099-12-31" } });
  expect(network).toHaveBeenCalledTimes(1);
  expect((screen.getByRole("button", { name: "提交审核" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByLabelText(/我已取得/));
  fireEvent.click(screen.getByLabelText("AI 视频生成"));
  expect((screen.getByLabelText(/我已取得/) as HTMLInputElement).checked).toBe(false);
  fireEvent.click(screen.getByLabelText(/我已取得/));
  click("提交审核");
  await screen.findByText(/申请已提交/);
  expect(network.mock.calls.slice(1, 4).map(c => c[0])).toEqual(["/api/v1/casting/files?kind=photo",
    "/api/v1/casting/files?kind=proof", "/api/v1/projects/p/casting/submit"]);
  expect(JSON.parse(String(network.mock.calls[3]?.[1].body))).toEqual({
    name: "演员 01", photoIds: ["pic"], portraitProofId: "evidence", photoProofId: "evidence",
    expiresOn: "2099-12-31", explicitConsent: true, uses: ["image", "video"],
  });
  // The success message may render before React flushes passive effect cleanup.
  await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:test"));
});

it("does not read private applications as a creator", async () => {
  const network = vi.fn(async () => response({ enabled: true, authenticated: true, role: "creator" }));
  vi.stubGlobal("fetch", network);
  render(<CastingReview />);
  await screen.findByText("没有配置权限");
  expect(network).toHaveBeenCalledTimes(1);
});

it("uses grant-scoped proof URLs, requires review notes and an explicit check to approve", async () => {
  const network = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("auth/session")) return response({ enabled: true, authenticated: true, role: "operator" });
    if (init.method === "POST") return response({ ok: true });
    return response({ items: [{ ...grant, actor, projectTitle: "雨停之前", status: "pending" }] });
  });
  vi.stubGlobal("fetch", network);
  render(<CastingReview />);
  await screen.findByText("授权凭证");
  expect(screen.getByRole("link", { name: "查看演员肖像授权原件" }).getAttribute("href")).toBe("/api/v1/admin/casting/g1/files/p1");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "已核对原件" } });
  expect((screen.getByRole("button", { name: "通过申请" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("checkbox"));
  click("通过申请");
  await waitFor(() => expect(network.mock.calls[2]?.[0]).toBe("/api/v1/admin/casting/g1/review"));
  expect(JSON.parse(String(network.mock.calls[2]?.[1].body))).toEqual({ decision: "approved", reason: "已核对原件" });
});

it("stages unlock until explicit confirmation and never silently overwrites a changed binding", async () => {
  const current = data();
  current.bindings[0]!.writingRunId = "new";
  const network = vi.fn(async (_url: string, init: RequestInit) => init.method === "POST"
    ? response({ code: "REVISION_CONFLICT" }, 409) : response(current));
  vi.stubGlobal("fetch", network);
  vi.stubGlobal("confirm", vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true));
  const close = vi.fn();
  render(<CastingLibrary {...props} onClose={close} />);
  const toggle = await screen.findByRole("switch", { name: "锁定人物外貌" });
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  click("解除绑定，改用 AI 原创");
  expect(network).toHaveBeenCalledTimes(1);
  click("解除绑定，改用 AI 原创");
  expect((await screen.findByRole("alert")).textContent).toContain("资料已变化");
  expect(close).not.toHaveBeenCalled();
  expect(JSON.parse(String(network.mock.calls[1]?.[1].body))).toEqual({
    writingRunId: "new", characterId: "C1", grantId: null, expectedGrantId: "g1",
  });
});

it("revokes only the chosen project grant and reloads its effective status", async () => {
  vi.spyOn(castingClient, "read").mockResolvedValueOnce(data()).mockResolvedValue(data([{ ...grant, status: "revoked" }]));
  const revoke = vi.spyOn(castingClient, "revoke").mockResolvedValue({ ok: true });
  vi.stubGlobal("confirm", vi.fn().mockReturnValue(true));
  const changed = vi.fn();
  render(<CastingLibrary {...props} onChanged={changed} />);
  await screen.findByText("查看凭证");
  click("查看凭证");
  click("撤销授权");
  const blocked = await screen.findByRole("button", { name: "已撤销，暂不能绑定" });
  expect((blocked as HTMLButtonElement).disabled).toBe(true);
  expect(revoke).toHaveBeenCalledExactlyOnceWith("p", "g1");
  expect(changed).toHaveBeenCalledOnce();
});
