import { isBailianWorkspaceId } from "@ai-drama/contracts";
import { z } from "zod";
import { isBailianTtsConfig } from "../studio/bailian-tts-transport";
import { PrivateSettingsVault } from "./private-settings-vault";
export { PrivateSettingsConflict as BailianTtsConflict } from "./private-settings-vault";

const recordSchema = z.object({
  revision: z.number().int().positive(),
  apiKey: z.string().nullable(),
  workspaceId: z.string(),
  enabled: z.boolean(),
  recommendationEnabled: z.boolean(),
  generationEnabled: z.boolean(),
  maxCallsPerDay: z.number().int().min(1).max(10_000),
  verification: z.enum(["untested", "passed", "failed", "unknown"]),
  verifiedAt: z.string().datetime().nullable(),
}).strict().refine(({ workspaceId, apiKey }) => apiKey === null
  ? !workspaceId || (isBailianWorkspaceId(workspaceId) && !workspaceId.startsWith("sk-"))
  : isBailianTtsConfig({ apiKey, workspaceId }));
export type BailianTtsRecord = z.infer<typeof recordSchema>;

export class BailianTtsVault extends PrivateSettingsVault<BailianTtsRecord> {
  constructor(config: { path: string; masterKey: Buffer }) {
    super(config, {
      format: "ai-drama-studio.bailian-tts.v1", filename: "bailian-tts.enc", schema: recordSchema, maxBytes: 8192,
    });
  }
}
