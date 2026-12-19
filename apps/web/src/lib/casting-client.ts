import { withSession } from "./site-session";

export type CastingUse = "image" | "video" | "commercial";
export type CastingStatus = "pending" | "approved" | "rejected" | "revoked" | "expired";
export type CastingActor = { id: string; name: string; photoIds: string[] };
export type CastingGrant = {
  id: string; actorId: string; projectId: string; portraitProofId: string; photoProofId: string;
  uses: CastingUse[]; expiresOn: string; status: CastingStatus; reason: string | null;
};
export type CastingReviewItem = CastingGrant & { actor: CastingActor; projectTitle: string };
export type CastingView = {
  actors: CastingActor[]; grants: CastingGrant[];
  bindings: { writingRunId: string; characterId: string; grantId: string }[];
};
export type CastingSubmission = {
  portraitProofId: string; photoProofId: string; uses: CastingUse[]; expiresOn: string; explicitConsent: true;
} & ({ actorId: string } | { name: string; photoIds: string[] });

export const useNames: Record<CastingUse, string> = { image: "AI 分镜生成", video: "AI 视频生成", commercial: "商业发行与宣传" };
export const statusNames: Record<CastingStatus, string> = {
  pending: "待审核", approved: "已核验", rejected: "已驳回", revoked: "已撤销", expired: "已到期",
};

export function boundActor(data: CastingView, runId: string, characterId: string) {
  const binding = data.bindings.find(i => i.writingRunId === runId && i.characterId === characterId);
  const grant = data.grants.find(i => i.id === binding?.grantId);
  const actor = data.actors.find(i => i.id === grant?.actorId);
  return grant && actor ? { actor, grant } : undefined;
}

const root = "/api/v1";
const project = (projectId: string) => "/projects/" + encodeURIComponent(projectId) + "/casting";
export function castingPhoto(id: string, reviewId?: string) {
  const path = reviewId ? "/admin/casting/" + encodeURIComponent(reviewId) : "/casting";
  return root + path + "/files/" + encodeURIComponent(id);
}

export function castingFileError(file: File) {
  if (file.type !== "image/jpeg" && file.type !== "image/png") return "请选择 JPG 或 PNG 图片。";
  if (!file.size || file.size > 4 * 1024 * 1024) return "文件为空或超过 4 MiB，请重新选择。";
  return "";
}

const fail = (message: string): never => { throw new Error(message); };
const networkFailure = "无法确认提交结果，请刷新核对后再操作。";
async function request<T>(path: string, body?: object): Promise<T> {
  const file = body instanceof File;
  const response = await withSession(globalThis.fetch.bind(globalThis))(root + path, {
    method: body ? "POST" : "GET", credentials: "same-origin", cache: "no-store",
    headers: { Accept: "application/json", ...(body && { "Content-Type": file ? body.type : "application/json" }) },
    body: file ? body : body ? JSON.stringify(body) : undefined,
  }).catch(() => fail(body ? networkFailure : "无法读取演员资料，请检查网络后重试。"));
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const code = payload?.error?.code ?? payload?.code;
    if (code === "CASTING_NOT_AUTHORIZED") return fail("授权无效，请核对适用作品、用途和有效期。");
    if (response.status === 401) return fail("请重新登录。");
    if (response.status === 403) return fail("当前账号无权访问这份资料或执行此操作。");
    if (response.status === 409) return fail("资料已变化，请刷新后再确认。");
    if (response.status === 413) return fail("图片过大或空间不足，请核对图片大小和剩余空间。");
    if (response.status === 404) return fail("找不到该作品、角色或授权，请刷新后重新选择。");
    if (response.status === 503) return fail("私有演员库暂未就绪，请联系管理员。");
    if (file) return fail("上传失败，请使用有效的 JPG 或 PNG 图片，宽高均不超过 4096 像素。");
    if (response.status === 400) return fail("请核对姓名、授权用途、凭证和有效期。");
    return fail(body ? networkFailure : "读取失败，请稍后重试。");
  }
  return response.json().catch(() => fail(body ? networkFailure : "读取资料失败，请刷新重试。")) as Promise<T>;
}

export const castingClient = {
  read: (projectId: string) => request<CastingView>(project(projectId)),
  upload(file: File, kind: "photo" | "proof") {
    const problem = castingFileError(file);
    if (problem) return fail(problem);
    return request<{ id: string }>("/casting/files?kind=" + kind, file);
  },
  submit: (projectId: string, body: CastingSubmission) =>
    request<{ actorId: string; grantId: string }>(project(projectId) + "/submit", body),
  bind: (projectId: string, body: { writingRunId: string; characterId: string; grantId: string | null; expectedGrantId: string | null }) =>
    request<{ ok: true }>(project(projectId) + "/bind", body),
  revoke: (projectId: string, grantId: string) => request<{ ok: true }>(project(projectId) + "/revoke", { grantId }),
  reviews: () => request<{ items: CastingReviewItem[] }>("/admin/casting"),
  review: (grantId: string, decision: "approved" | "rejected" | "revoked", reason: string) =>
    request<{ ok: true }>("/admin/casting/" + encodeURIComponent(grantId) + "/review", { decision, reason }),
};
