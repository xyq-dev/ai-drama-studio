import { StudioClient } from "./studio-client";
import { reviewRequest } from "./studio-model";

export interface WritingTarget {
  id: string;
  reviewVersion: number;
  reviewStatus: string;
  reviewNote?: string | null;
  freshnessStatus: string;
}

export interface CreatedText {
  revisionId: string;
  rowVersion: number;
}

const client = new StudioClient();
const version = (n: number) => Number.isSafeInteger(n) && n > 0;

// A single explicit confirmation of the displayed text. Never pick a different
// revision from a later list read, or infer that a missing receipt was successful.
export async function confirmWriting(path: string, target: WritingTarget, ifMatch: number) {
  if (!target.id || !version(ifMatch) || !version(target.reviewVersion) ||
    target.freshnessStatus !== "CURRENT" || !["DRAFT", "IN_REVIEW"].includes(target.reviewStatus)) {
    throw new Error("请重新读取当前稿件。");
  }
  let rowVersion = ifMatch;
  let reviewVersion = target.reviewVersion;
  const steps = target.reviewStatus === "DRAFT" ? ["IN_REVIEW", "APPROVED"] : ["APPROVED"];
  for (const to of steps) {
    const { body } = await client.write<{ rowVersion: number; reviewVersion: number }>({
      path: path + "/" + encodeURIComponent(target.id) + "/review",
      body: reviewRequest({ reviewVersion }, to, ""),
      ifMatch: rowVersion,
      idempotencyKey: crypto.randomUUID(),
    });
    if (!version(body?.rowVersion) || !version(body?.reviewVersion)
      || body.rowVersion !== rowVersion + 1 || body.reviewVersion !== reviewVersion + 1) {
      throw new Error("没有收到完整的确认结果。");
    }
    rowVersion = body.rowVersion;
    reviewVersion = body.reviewVersion;
  }
}
