import type { FrameBoard, FrameImage, FramePlan, FrameQuote } from "@ai-drama/contracts";
import { ApiError, StudioClient } from "./studio-client";
import { withSession } from "./site-session";

type Edit = {
  targetId: string; description?: string; locked?: boolean; assetIds?: string[];
  framing?: string; angle?: string; imagePrompt?: string; videoPrompt?: string;
};
type Extra = { name: string; kind: "prop" | "location"; description: string; shotIds: string[] };
const encode = encodeURIComponent;
const price = /^(?:0|[1-9]\d*)(?:\.\d{1,8})?$/;
const units = (value: string) => BigInt(value.split(".")[0]!) * 100000000n + BigInt((value.split(".")[1] ?? "").padEnd(8, "0"));

export function checkFrameQuote(quote: FrameQuote, plan: FramePlan) {
  if (!quote?.hash || !quote.model || !["dashscope-media", "ff-api"].includes(quote.provider)
    || !price.test(quote.amount) || units(quote.amount) <= 0n || !Array.isArray(quote.items)
    || quote.count !== plan.targetIds.length || quote.items.length !== quote.count
    || new Set(quote.items.map(row => row.targetId)).size !== quote.count
    || quote.items.some(item => !plan.targetIds.includes(item.targetId) || !price.test(item.price)
      || units(item.price) <= 0n || !Number.isInteger(item.referenceCount) || item.referenceCount < 0)
    || (quote.provider === "ff-api" && plan.mode !== "vision" && (
      typeof quote.unitPrice !== "string" || !price.test(quote.unitPrice)
      || quote.items.some(row => row.referenceCount !== 0 || units(row.price) !== units(quote.unitPrice))))
    || quote.items.reduce((total, item) => total + units(item.price), 0n) !== units(quote.amount))
    throw Error("报价或生成范围无法核对，未提交生成。");
  return quote;
}

export async function downloadFrame(image: FrameImage) {
  const response = await withSession(fetch)(image.url + "?download=1", { cache: "no-store", redirect: "error" });
  if (response.status === 403) throw Error("无法下载，请核对肖像授权是否包含商业发行与宣传。");
  const mime = response.headers.get("content-type")?.split(";")[0];
  if (!response.ok || !mime || !["image/jpeg", "image/png"].includes(mime)
    || !response.headers.get("content-disposition")?.startsWith("attachment;")) {
    throw Error("下载失败，请刷新后检查图片状态和肖像授权。");
  }
  const file = URL.createObjectURL(await response.blob());
  try {
    const link = document.createElement("a");
    link.href = file;
    link.download = "frame-" + image.id + (mime === "image/png" ? ".png" : ".jpg");
    link.click();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(file), 1000);
  }
}

export function storyboardClient(project: string, run: string, episode: number) {
  const studio = new StudioClient();
  const prefix = "/projects/" + encode(project) + "/auto-runs/" + encode(run) + "/frames/" + episode;
  function checked(board: FrameBoard) {
    if (!board?.version || board.episodeNo !== episode || !Array.isArray(board.episodeNumbers)
      || !Array.isArray(board.shots) || !Array.isArray(board.assets) || !Array.isArray(board.issues)
      || !Array.isArray(board.pending) || [...board.shots, ...board.assets].some(item =>
        !Array.isArray(item.images) || item.images.some(image =>
          image.url !== "/api/v1" + prefix + "/images/" + encode(image.id) + "/content")))
      throw Error("分镜版本或图片来源无法核对，请重新读取。");
    return board;
  }
  const post = async (action: string, body: object) => checked(await studio.postJson<FrameBoard>(prefix + "/" + action, body));
  return {
    read: async (signal?: AbortSignal) => checked(await studio.get<FrameBoard>(prefix, { signal })),
    quote: async (plan: FramePlan) => checkFrameQuote(await studio.postJson<FrameQuote>(prefix + "/quote", plan), plan),
    generate: async (plan: FramePlan, quote: FrameQuote) => {
      const result = await studio.write<FrameBoard>({ path: prefix + "/generate",
        body: { ...plan, quoteHash: quote.hash, confirmed: true }, idempotencyKey: crypto.randomUUID() });
      return checked(result.body);
    },
    edit: (version: string, edit: Edit) => post("edit", { ...edit, version }),
    add: (version: string, asset: Extra) => post("add", { ...asset, version }),
    adopt: (version: string, targetId: string, imageId: string) => post("adopt", { version, targetId, imageId }),
    async upload(version: string, targetId: string, file: File) {
      if (file.size === 0 || file.size > 8 * 1024 * 1024 || !["image/png", "image/jpeg"].includes(file.type))
        throw Error("请选择 8 MiB 内的 PNG 或 JPEG 图片。");
      const result = await withSession(fetch)("/api/v1" + prefix + "/upload/" + encode(targetId) + "/" + encode(version), {
        method: "POST", body: file, headers: { "Content-Type": file.type, "X-Confirm-Image-Rights": "yes" },
      });
      const body = await result.json();
      if (!result.ok) throw new ApiError(result.status, body?.error?.code ?? "UPLOAD_FAILED", body?.error?.message ?? "上传失败，请核对格式和尺寸。");
      return checked(body);
    },
  };
}

export type StoryboardClient = ReturnType<typeof storyboardClient>;
