import { z } from "zod";
import type { AdminVendorCheckResult } from "@ai-drama/contracts";

type Evidence = Pick<AdminVendorCheckResult, "status" | "message">;
const unknown: Evidence = { status: "unknown", message: "结果未知" };
const modelPage = z.object({
  data: z.array(z.object({ id: z.string() })),
  has_more: z.boolean().optional(),
});

/** Direct metadata lookup. FF API uses its own credential-bound directory. */
export async function checkDeepSeekCatalog(model: string, key: string, fetchImpl: typeof fetch): Promise<Evidence> {
  const headers = { accept: "application/json", authorization: `Bearer ${key}` };
  try {
    const response = await fetchImpl("https://api.deepseek.com/models", {
      method: "GET", headers, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 408 || response.status === 504 || response.status >= 500) return unknown;
    if (response.status === 401 || response.status === 403) {
      return { status: "failed", message: "无法读取模型列表，请检查密钥及访问权限。" };
    }
    if (!response.ok) return { status: "failed", message: "模型列表请求被拒绝，请检查供应商配置。" };
    const body: unknown = await response.json();
    const page = modelPage.safeParse(body);
    if (!page.success) return unknown;
    const found = page.data.data.some((item) => item.id === model);
    if (!found && page.data.has_more) return unknown;
    return found
      ? { status: "listed", message: "已读取模型列表" }
      : { status: "unavailable", message: "已读取模型列表，当前凭证未列出所选模型。" };
  } catch {
    return unknown;
  }
}
