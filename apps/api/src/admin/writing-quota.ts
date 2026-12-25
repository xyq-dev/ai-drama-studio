import { createHash } from "node:crypto";
import { z } from "zod";
import {
  autoCreationNormalCalls, writingQuotaSettingsSchema, writingQuotaChangeSchema, writingQuotaViewSchema,
  type WritingQuotaSettings, type WritingQuotaView, type WritingQuotaUpdate, type WritingAvailability,
} from "@ai-drama/contracts";
import { AdminHttpError } from "./admin-auth";
import { PrivateSettingsVault } from "./private-settings-vault";

const savedSchema = z.object({
  revision: z.number().int().positive(),
  settings: writingQuotaSettingsSchema,
  history: z.array(writingQuotaChangeSchema).max(30),
}).strict();
type Saved = z.infer<typeof savedSchema>;
type Usage = WritingQuotaView["usage"];

export class WritingQuota {
  private readonly vault: PrivateSettingsVault<Saved>;
  constructor(config: { path: string; masterKey: Buffer }, workspaceId: string,
    private readonly initial: WritingQuotaSettings,
    private readonly usage: (settings: WritingQuotaSettings, required: number) => Promise<Usage>,
    private readonly writer: () => Promise<WritingQuotaView["writer"]>,
  ) {
    const scope = createHash("sha256").update(workspaceId).digest("hex");
    this.vault = new PrivateSettingsVault(config, {
      format: "ai-drama-studio.writing-quota.v1." + scope, filename: "writing-quota-" + scope + ".enc",
      schema: savedSchema, maxBytes: 128 * 1024,
    });
  }

  private async current(): Promise<Saved> {
    return await this.vault.read() ?? { revision: 0, settings: this.initial, history: [] };
  }
  async override() { return (await this.vault.read())?.settings; }
  async settings() { return (await this.current()).settings; }

  private async preview(state: Saved): Promise<WritingQuotaView> {
    const [usage, writer] = await Promise.all([this.usage(state.settings, autoCreationNormalCalls(1)), this.writer()]);
    // Explicit projection keeps feature credentials and identifiers outside the API.
    return writingQuotaViewSchema.parse({ ...state, usage, writer: writer && { provider: writer.provider, model: writer.model } });
  }
  async view() { return this.preview(await this.current()); }

  async save(input: WritingQuotaUpdate, actor: string) {
    const current = await this.current();
    const { expectedRevision, ...settings } = input;
    if (current.revision !== expectedRevision) throw new AdminHttpError(409, "ADMIN_CONFIG_CONFLICT");
    const revision = expectedRevision + 1;
    const entry = { revision, at: new Date().toISOString(), actor, before: current.settings, after: settings };
    const next: Saved = { revision, settings, history: [entry, ...current.history].slice(0, 30) };
    // Fail before persisting if no trustworthy counters can be shown. The vault compares
    // revisions again with the exclusive lock held and publishes settings + audit in one rename.
    const view = await this.preview(next);
    await this.vault.write(next);
    return view;
  }
}

export async function writingAvailability(settings: WritingQuotaSettings, requiredCalls: number,
  usage: (settings: WritingQuotaSettings, required: number) => Promise<Usage>): Promise<WritingAvailability> {
  const snapshot = await usage(settings, requiredCalls);
  return {
    mode: settings.mode, requiredCalls, activeRuns: snapshot.activeRuns, readyAt: snapshot.readyAt,
    remainingCalls: settings.mode === "unlimited" ? null : Math.max(0, settings.maxCallsPerDay - snapshot.used),
  };
}
