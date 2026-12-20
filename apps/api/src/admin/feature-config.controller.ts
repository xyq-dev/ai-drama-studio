import { Body, Controller, Get, Headers, Inject, Optional, Param, Post, Put, Query, Res } from "@nestjs/common";
import {
  isActiveFeatureChannel,
  CREATOR_SKILL_RELEASES,
  creatorSkillIdSchema,
  skillToggleSchema,
  FEATURE_LABELS,
  FEATURE_VENDOR_LABELS,
  ffApiCheckSchema, ffApiConnectionSaveSchema, ffApiSyncSchema,
  frameSettingsSaveSchema,
  imageReceiptQuerySchema,
  featureDraftSaveSchema,
  featureEnableRequestSchema,
  featureRollbackRequestSchema,
  featureTestRequestSchema,
  type FeatureKey,
  type FeatureConfigView,
  type FeatureVendor,
} from "@ai-drama/contracts";
import { sessionAllowsStaffPermission, type StaffPermission } from "@ai-drama/domain";
import { noteCredentialChange, noteOperation } from "./operation-log-store";
import { SITE_AUTH, SiteAuthError, type RequestHeaders, type SiteAuth, type SiteSessionView, type SiteAuthState } from "../auth/site-auth";
import { StaffAccessError, assertStaffPermission } from "./staff-access.service";
import { AdminHttpError, safeAdminError, setAdminResponseHeaders } from "./admin-auth";
import { FeatureConfigError, type FeatureConfigService } from "./feature-config.service";

export const FEATURE_CONFIG_SERVICE = "FEATURE_CONFIG_SERVICE";

interface AdminResponse {
  setHeader(name: string, value: string): void;
  status(code: number): void;
}

/**
 * Feature configuration and call records. Operator session only. Responses never include a credential.
 * Test and enable do not run unless the body passes the schema; a missing confirmCost never reaches the probe.
 */
@Controller("admin")
export class FeatureConfigController {
  constructor(
    @Inject(FEATURE_CONFIG_SERVICE) private readonly backend: FeatureConfigService | null,
    @Optional() @Inject(SITE_AUTH) private readonly site: SiteAuthState | null = null,
  ) {}

  @Get("models/ff-api")
  ffApiConnection(@Headers() headers: RequestHeaders, @Res({ passthrough: true }) response: AdminResponse) {
    return this.connection("ffApi", "read", headers, response);
  }

  @Get("models/ff-api-image")
  ffImageConnection(@Headers() headers: RequestHeaders, @Res({ passthrough: true }) response: AdminResponse) {
    return this.connection("ffApiImage", "read", headers, response);
  }

  @Put("models/ff-api")
  saveFfApiConnection(@Headers() headers: RequestHeaders, @Body() body: unknown, @Res({ passthrough: true }) response: AdminResponse) {
    return this.connection("ffApi", "save", headers, response, body);
  }

  @Put("models/ff-api-image")
  saveFfImageConnection(@Headers() headers: RequestHeaders, @Body() body: unknown, @Res({ passthrough: true }) response: AdminResponse) {
    return this.connection("ffApiImage", "save", headers, response, body);
  }

  @Post("models/ff-api/sync")
  syncFfApiModels(@Headers() headers: RequestHeaders, @Body() body: unknown, @Res({ passthrough: true }) response: AdminResponse) {
    return this.connection("ffApi", "sync", headers, response, body);
  }

  @Post("models/ff-api-image/sync")
  syncFfImageModels(@Headers() headers: RequestHeaders, @Body() body: unknown, @Res({ passthrough: true }) response: AdminResponse) {
    return this.connection("ffApiImage", "sync", headers, response, body);
  }

  @Post("models/ff-api/check")
  checkFfApiKey(@Headers() headers: RequestHeaders, @Body() body: unknown, @Res({ passthrough: true }) response: AdminResponse) {
    return this.connection("ffApi", "check", headers, response, body);
  }

  @Post("models/ff-api-image/check")
  checkFfImageKey(@Headers() headers: RequestHeaders, @Body() body: unknown, @Res({ passthrough: true }) response: AdminResponse) {
    return this.connection("ffApiImage", "check", headers, response, body);
  }

  private connection(
    channel: "ffApi" | "ffApiImage", action: "read" | "check" | "save" | "sync",
    headers: RequestHeaders, response: AdminResponse, body?: unknown,
  ) {
    return this.send(response, async () => {
      const { auth, backend } = this.configured();
      const session = this.requireOperator(headers, auth);
      const connection = backend[channel];
      if (action === "read") return connection.view();
      assertStaffPermission(session, action === "save" ? "maintain_model_keys" : "probe_models");
      if (action === "check") assertStaffPermission(session, "maintain_model_keys");
      authorizeJsonWrite(auth, headers);
      const audit = { actor: session.username, target: channel === "ffApi" ? "FF API" : "FF API · 图片",
        source: "管理后台 /admin/ai-models" };
      if (action === "save") {
        const input = ffApiConnectionSaveSchema.safeParse(body);
        if (!input.success) throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
        const maySync = sessionAllowsStaffPermission({ ...session, required: "probe_models" });
        const view = maySync ? await connection.save(input.data) : await connection.save(input.data, false);
        await noteOperation({ ...audit, action: input.data.secretAction === "replace" ? "保存渠道密钥" : "清除渠道密钥",
          result: "success" });
        return view;
      }
      let result;
      if (action === "check") {
        const input = ffApiCheckSchema.safeParse(body);
        if (!input.success) throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
        result = await connection.check(input.data);
      } else {
        const input = ffApiSyncSchema.safeParse(body);
        if (!input.success) throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
        result = input.data.ifStale
          ? await connection.ensureFresh(input.data.expectedRevision)
          : await connection.sync(input.data.expectedRevision);
        // A cache hit did not read the provider or change the catalog.
        if (input.data.ifStale && result.revision === input.data.expectedRevision) return result;
      }
      await noteOperation({ ...audit, action: action === "check" ? "检测候选密钥" : "同步模型目录",
        result: result.status === "listed" ? "success" : "failed", detail: result.message ?? undefined });
      return result;
    });
  }

  @Get("features")
  features(@Headers() headers: RequestHeaders, @Res({ passthrough: true }) response: AdminResponse) {
    return this.send(response, () => {
      const { auth, backend } = this.configured();
      this.requireOperator(headers, auth);
      return backend.view();
    });
  }

  @Get("features/storyboard/receipt")
  imageReceipt(
    @Headers() headers: RequestHeaders, @Query() query: unknown, @Res({ passthrough: true }) response: AdminResponse,
  ) {
    return this.send(response, () => {
      const { auth, backend } = this.configured();
      this.requireOperator(headers, auth, "probe_models");
      const parsed = imageReceiptQuerySchema.safeParse(query);
      if (!parsed.success) throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
      return backend.imageReceipt(parsed.data.vendor, parsed.data.draftId);
    });
  }

  @Put("features/storyboard/settings")
  setFrameSettings(
    @Headers() headers: RequestHeaders, @Body() body: unknown, @Res({ passthrough: true }) response: AdminResponse,
  ) {
    return this.send(response, async () => {
      const { auth, backend } = this.configured();
      const session = this.requireOperator(headers, auth);
      if (!session.isSuperAdmin) throw new FeatureConfigError(403, "FRAME_SETTINGS_FORBIDDEN", "仅平台管理员可修改生图设置。");
      authorizeJsonWrite(auth, headers);
      const parsed = frameSettingsSaveSchema.safeParse(body);
      if (!parsed.success) throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
      const view = await backend.setFrameSettings(parsed.data);
      const labels = { off: "关闭生图", test: "仅管理员试生成", live: "开放给创作者" };
      const { mode, maxSingleCny } = parsed.data;
      await noteOperation({
        actor: session.username, action: "修改生图设置", target: "FF API 分镜生图", result: "success",
        source: "管理后台 /admin/features",
        detail: labels[mode] + (maxSingleCny ? "，每张上限 " + maxSingleCny + " 元" : ""),
      });
      return view;
    });
  }

  @Get("skills")
  skills(@Headers() headers: RequestHeaders, @Res({ passthrough: true }) response: AdminResponse) {
    return this.send(response, async () => {
      const { auth, backend } = this.configured();
      const operator = this.requireOperator(headers, auth);
      return { ...await backend.skills(), ...skillPermissions(operator) };
    });
  }

  @Put("skills/:skill")
  setSkill(
    @Param("skill") skill: string, @Headers() headers: RequestHeaders, @Body() body: unknown,
    @Res({ passthrough: true }) response: AdminResponse,
  ) {
    return this.send(response, async () => {
      const { auth, backend } = this.configured();
      const operator = this.requireOperator(headers, auth, "enable_models");
      authorizeJsonWrite(auth, headers);
      const id = creatorSkillIdSchema.safeParse(skill);
      const update = skillToggleSchema.safeParse(body);
      if (!id.success || !update.success) throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
      const { enabled, expectedRevision } = update.data;
      const settings = await backend.setSkill(id.data, enabled, expectedRevision);
      await noteOperation({
        actor: operator.username, action: enabled ? "启用创作技能" : "停用创作技能",
        target: CREATOR_SKILL_RELEASES[id.data].label, result: "success", source: "管理后台 /admin/features",
      });
      return { ...settings, ...skillPermissions(operator) };
    });
  }

  @Get("skills/runs")
  skillRuns(@Headers() headers: RequestHeaders, @Res({ passthrough: true }) response: AdminResponse) {
    return this.send(response, async () => {
      const { auth, backend } = this.configured();
      this.requireOperator(headers, auth, "view_usage");
      return { runs: await backend.skillRuns() };
    });
  }

  @Put("features/:feature/draft")
  saveDraft(
    @Param("feature") feature: string,
    @Headers() headers: RequestHeaders,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: AdminResponse,
  ) {
    return this.send(response, async () => {
      const { auth, backend } = this.configured();
      const session = this.requireOperator(headers, auth);
      authorizeJsonWrite(auth, headers);
      const key = this.feature(feature);
      const input = featureDraftSaveSchema.safeParse(body);
      if (!input.success || !isActiveFeatureChannel(key, input.data.vendor)) throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
      if (input.data.reviewedPreviousImage && (key !== "storyboard" || input.data.secretAction !== "bind_vendor"))
        throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
      if (input.data.reviewedPreviousImage) assertStaffPermission(session, "probe_models");
      if (input.data.secretAction !== "keep") assertStaffPermission(session, "maintain_model_keys");
      const view = await backend.saveDraft(key, input.data);
      const label = `${FEATURE_LABELS[key]} · ${vendorLabel(input.data.vendor)}`;
      if (input.data.secretAction === "replace" && input.data.apiKey) {
        await noteCredentialChange({ action: "保存功能密钥", label, status: "已保存", secret: input.data.apiKey, source: "管理后台 /admin/features" });
      } else if (input.data.secretAction === "clear") {
        await noteCredentialChange({ action: "清除功能密钥", label, status: "已清除", source: "管理后台 /admin/features" });
      }
      return view;
    });
  }

  @Post("features/:feature/test")
  testDraft(
    @Param("feature") feature: string,
    @Headers() headers: RequestHeaders,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: AdminResponse,
  ) {
    const background = feature === "storyboard" && headers.prefer === "respond-async";
    return this.send(response, async () => {
      const { auth, backend } = this.configured();
      this.requireOperator(headers, auth, "probe_models");
      authorizeJsonWrite(auth, headers);
      const input = featureTestRequestSchema.safeParse(body);
      const key = this.feature(feature);
      if (!input.success || !isActiveFeatureChannel(key, input.data.vendor)
        || (key === "storyboard") !== (input.data.imagePriceCny !== undefined)
        || (key === "storyboard") !== (input.data.imagePriceVersion !== undefined)) {
        throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
      }
      const run = async (started?: (view: FeatureConfigView) => void) => {
        const result = started ? await backend.testDraft(key, input.data, started) : await backend.testDraft(key, input.data);
        await noteOperation({
          action: "测试功能配置",
          target: `${FEATURE_LABELS[key]} · ${vendorLabel(input.data.vendor)}`,
          result: result.probe?.ok === false ? "failed" : "success",
          source: "管理后台 /admin/features",
          detail: result.probe?.outcome === "unknown" ? "结果待核实，请核对供应商记录。" : "测试结果已记录。完整密钥未写入。",
        });
        return result;
      };
      if (!background) return run();
      // The original promise owns completion and auditing even if the requesting browser disconnects.
      // Only an atomically persisted 'testing' draft can resolve this response early.
      return new Promise((resolve, reject) => {
        void run(view => resolve({ view, probe: { ok: false, outcome: "accepted", message: "正在试生成。" } }))
          .then(resolve, reject);
      });
    }, background ? 202 : 200);
  }

  @Post("features/:feature/enable")
  enable(
    @Param("feature") feature: string,
    @Headers() headers: RequestHeaders,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: AdminResponse,
  ) {
    return this.send(response, async () => {
      const { auth, backend } = this.configured();
      this.requireOperator(headers, auth, "enable_models");
      authorizeJsonWrite(auth, headers);
      const input = featureEnableRequestSchema.safeParse(body);
      const key = this.feature(feature);
      if (!input.success || !isActiveFeatureChannel(key, input.data.vendor)) throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
      const view = await backend.enable(key, input.data);
      await noteOperation({
        action: "启用功能配置",
        target: `${FEATURE_LABELS[key]} · ${vendorLabel(input.data.vendor)}`,
        result: "success",
        source: "管理后台 /admin/features",
        detail: "已启用刚刚测试通过的草稿。完整密钥未写入。",
      });
      return view;
    });
  }

  @Post("features/:feature/rollback")
  rollback(
    @Param("feature") feature: string,
    @Headers() headers: RequestHeaders,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: AdminResponse,
  ) {
    return this.send(response, async () => {
      const { auth, backend } = this.configured();
      this.requireOperator(headers, auth, "enable_models");
      authorizeJsonWrite(auth, headers);
      const input = featureRollbackRequestSchema.safeParse(body);
      if (!input.success) throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
      const key = this.feature(feature);
      const view = await backend.rollback(key, input.data);
      await noteOperation({
        action: "回退功能配置",
        target: FEATURE_LABELS[key],
        result: "success",
        source: "管理后台 /admin/features",
        detail: "已恢复上一启用版本。进行中的任务锁未改写。完整密钥未写入。",
      });
      return view;
    });
  }

  @Get("usage")
  usage(
    @Headers() headers: RequestHeaders,
    @Query("projectId") projectId: string | undefined,
    @Query("episodeId") episodeId: string | undefined,
    @Query("feature") feature: string | undefined,
    @Query("vendor") vendor: string | undefined,
    @Query("model") model: string | undefined,
    @Res({ passthrough: true }) response: AdminResponse,
  ) {
    return this.send(response, () => {
      const { auth, backend } = this.configured();
      this.requireOperator(headers, auth, "view_usage");
      return backend.operatorUsage(projectId || null, episodeId || null, {
        feature: feature || null,
        vendor: vendor || null,
        model: model || null,
      });
    });
  }

  @Get("usage/:recordId")
  usageDetail(
    @Param("recordId") recordId: string,
    @Headers() headers: RequestHeaders,
    @Res({ passthrough: true }) response: AdminResponse,
  ) {
    return this.send(response, () => {
      const { auth, backend } = this.configured();
      this.requireOperator(headers, auth, "view_usage");
      return backend.operatorUsageDetail(recordId);
    });
  }

  private feature(value: string): FeatureKey {
    if (value === "writing" || value === "storyboard") return value;
    throw new AdminHttpError(400, "ADMIN_CONFIG_INVALID");
  }

  private configured(): { auth: SiteAuth; backend: FeatureConfigService } {
    if (!this.backend || this.site?.kind !== "enabled") throw new AdminHttpError(503, "ADMIN_NOT_CONFIGURED");
    return { auth: this.site.auth, backend: this.backend };
  }

  private requireOperator(headers: RequestHeaders, auth: SiteAuth, permission?: StaffPermission) {
    const session = auth.session(headers);
    if (session.role !== "operator") throw new SiteAuthError(401, "AUTH_REQUIRED");
    if (permission) assertStaffPermission(session, permission);
    return session;
  }

  private async send(response: AdminResponse, work: () => unknown | Promise<unknown>, okStatus = 200): Promise<unknown> {
    setAdminResponseHeaders(response);
    try {
      const body = await work();
      response.status(okStatus);
      return body;
    } catch (cause) {
      if (cause instanceof SiteAuthError || cause instanceof StaffAccessError) {
        response.status(cause.status);
        return { error: { code: cause.code, message: cause.message } };
      }
      if (cause instanceof FeatureConfigError) {
        response.status(cause.status);
        return { error: { code: cause.code, message: cause.message } };
      }
      const error = safeAdminError(cause);
      response.status(error.status);
      return { error: { code: error.code, message: error.message } };
    }
  }
}

function vendorLabel(vendor: FeatureVendor): string {
  return FEATURE_VENDOR_LABELS[vendor];
}

function authorizeJsonWrite(auth: SiteAuth, headers: RequestHeaders): void {
  auth.authorizeWrite(headers);
  const contentType = headers["content-type"];
  if (typeof contentType !== "string" || contentType.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    throw new SiteAuthError(415, "AUTH_CONTENT_TYPE_REJECTED");
  }
}


function skillPermissions(session: SiteSessionView) {
  return {
    canManage: sessionAllowsStaffPermission({ ...session, required: "enable_models" }),
    canViewRuns: sessionAllowsStaffPermission({ ...session, required: "view_usage" }),
  };
}
