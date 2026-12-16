import { mkdtemp, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FeatureConfigView, FeatureKey, FeatureVendor } from "@ai-drama/contracts";
import { writingFeatureBinding } from "../studio/feature-writing-binding";
import { FeatureConfigVault } from "./feature-config-vault";
import { FeatureUsageStore } from "./feature-usage-store";
import {
  FeatureConfigService,
  networkRefusingFeatureProbe,
  type FeaturePolicy,
  type FeatureProbe,
  type FeatureProbeInput,
  type LegacyFeatureSource,
} from "./feature-config.service";

const WS_A = "workspace-a";
const WS_B = "workspace-b";
const KEYS = {
  writing: "synthetic-writing-openai-key-aaa",
  writingDeepseek: "synthetic-writing-deepseek-key-bbb",
  image: "synthetic-image-openai-key-ccc",
  imageBailian: "synthetic-image-bailian-key-ddd",
  voice: "synthetic-voice-minimax-key-eee",
  legacyWriting: "synthetic-legacy-writing-key-fff",
  legacyImage: "synthetic-legacy-image-key-ggg",
};

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(options: { probe?: FeatureProbe; legacy?: LegacyFeatureSource | null; homeWorkspaceId?: string; policy?: FeaturePolicy } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "feature-config-"));
  dirs.push(dir);
  await chmod(dir, 0o700);
  const vault = await FeatureConfigVault.open({ path: join(dir, "feature-config.enc"), masterKey: randomBytes(32) });
  const usage = new FeatureUsageStore(join(dir, "feature-usage.json"));
  const seen: FeatureProbeInput[] = [];
  const probe = options.probe ?? (async (input) => {
    seen.push(input);
    return {
      ok: true,
      message: "模拟供应商已完成",
      usage: { status: "present" as const, amount: input.feature === "writing" ? 12 : input.feature === "storyboard" ? 1 : 8, unit: input.feature === "writing" ? "token" as const : input.feature === "storyboard" ? "image" as const : "character" as const },
      cost: { status: "present" as const, amount: "0.10", currency: "CNY" as const, source: "mock-vendor" },
    };
  });
  const service = await FeatureConfigService.open({
    vault, usage, probe, legacy: options.legacy ?? null, homeWorkspaceId: options.homeWorkspaceId ?? WS_A,
    policy: { bailianWritingStorageReady: async () => true, ...options.policy },
  });
  return { service, seen, dir, vault, usage };
}

function card(view: FeatureConfigView, feature: FeatureKey) {
  const found = view.features.find((item) => item.feature === feature);
  if (!found) throw new Error("missing feature");
  return found;
}

function slot(view: FeatureConfigView, feature: FeatureKey, vendor: FeatureVendor) {
  const found = card(view, feature).slots.find((item) => item.vendor === vendor);
  if (!found) throw new Error("missing slot");
  return found;
}

async function enable(service: FeatureConfigService, feature: FeatureKey, vendor: FeatureVendor, model: string, apiKey: string) {
  let view = await service.view();
  view = await service.saveDraft(feature, { expectedRevision: view.revision, vendor, model, secretAction: "replace", apiKey });
  const tested = await service.testDraft(feature, { expectedRevision: view.revision, vendor, confirmCost: true });
  const token = slot(tested.view, feature, vendor).testToken;
  if (!token) throw new Error("missing test token");
  return service.enable(feature, { expectedRevision: tested.view.revision, vendor, testToken: token });
}

describe("feature configuration", () => {
  it("binds separate Bailian image and speech profiles and invalidates only the changed receipt", async () => {
    const profiles = {
      storyboard: { apiKey: KEYS.imageBailian, workspaceId: "llm-picture", speechSelected: false },
      voice: { apiKey: "synthetic-bailian-speech-key", workspaceId: "llm-speech", speechSelected: false },
    };
    const { service, seen } = await open({
      legacy: {
        live: async () => ({ writing: null, storyboard: null, voice: null }),
        secret: async () => KEYS.legacyWriting,
        vendorSecret: async (feature, vendor) => vendor !== "bailian" ? null
          : feature === "writing" ? KEYS.writing : profiles[feature].apiKey,
      },
      policy: { bailianMedia: async (feature) => profiles[feature] },
    });
    const draft = { vendor: "bailian", secretAction: "bind_vendor" } as const;
    const check = { vendor: "bailian", confirmCost: true } as const;
    const image = await service.saveDraft("storyboard", { ...draft, expectedRevision: 0, model: "qwen-image-3.0" });
    const first = await service.testDraft("storyboard", { ...check, expectedRevision: image.revision });
    const speech = await service.saveDraft("voice", { ...draft, expectedRevision: first.view.revision, model: "qwen3-tts-flash" });
    const second = await service.testDraft("voice", { ...check, expectedRevision: speech.revision });
    expect(seen.map(({ apiKey, mediaWorkspace }) => [apiKey, mediaWorkspace])).toEqual([
      [KEYS.imageBailian, "llm-picture"], [profiles.voice.apiKey, "llm-speech"],
    ]);
    const enableDraft = (feature: "storyboard" | "voice") => service.enable(feature, {
      vendor: "bailian", expectedRevision: second.view.revision, testToken: slot(second.view, feature, "bailian").testToken!,
    });
    expect(slot(second.view, "voice", "bailian").enableBlockReason).toContain("逐句配音");
    await expect(enableDraft("voice")).rejects.toMatchObject({ code: "FEATURE_BAILIAN_SPEECH_DISABLED" });
    profiles.voice.speechSelected = true;
    profiles.storyboard.workspaceId = "llm-replaced";
    const scoped = await service.view();
    expect(slot(scoped, "storyboard", "bailian")).toMatchObject({ draftStatus: "saved", testToken: null });
    expect(slot(scoped, "voice", "bailian").testToken).toBeTruthy();
    await expect(enableDraft("storyboard")).rejects.toMatchObject({ code: "FEATURE_TEST_STALE" });
    profiles.voice.apiKey = "synthetic-bailian-rotated";
    expect(slot(await service.view(), "voice", "bailian")).toMatchObject({ vendorKeyChanged: true, testToken: null });
    await expect(enableDraft("voice")).rejects.toMatchObject({ code: "FEATURE_BAILIAN_MEDIA_CONFIG" });
    await expect(service.testDraft("voice", { ...check, expectedRevision: scoped.revision }))
      .rejects.toMatchObject({ code: "FEATURE_VENDOR_KEY_CHANGED" });
    expect(seen).toHaveLength(2);
    expect(await service.readBinding("voice")).toBeNull();
    const rebound = await service.saveDraft("voice", { ...draft, expectedRevision: scoped.revision, model: "qwen3-tts-flash" });
    const tested = await service.testDraft("voice", { ...check, expectedRevision: rebound.revision });
    await service.enable("voice", { vendor: "bailian", expectedRevision: tested.view.revision,
      testToken: slot(tested.view, "voice", "bailian").testToken! });
    expect(await service.readBinding("voice")).toMatchObject({ secret: profiles.voice.apiKey });
  });

  it("never probes a Bailian writing key as media or a speech key without its workspace", async () => {
    const { service, seen } = await open({
      policy: { bailianMedia: async () => ({ apiKey: KEYS.imageBailian, workspaceId: null, speechSelected: true }) },
    });
    const save = { vendor: "bailian", secretAction: "replace" } as const;
    const check = { vendor: "bailian", confirmCost: true } as const;
    const image = await service.saveDraft("storyboard", { ...save, expectedRevision: 0, model: "qwen-image-3.0", apiKey: KEYS.writing });
    await expect(service.testDraft("storyboard", { ...check, expectedRevision: image.revision }))
      .rejects.toMatchObject({ code: "FEATURE_BAILIAN_MEDIA_CONFIG" });
    const voice = await service.saveDraft("voice", { ...save, expectedRevision: image.revision, model: "qwen3-tts-flash", apiKey: KEYS.imageBailian });
    await expect(service.testDraft("voice", { ...check, expectedRevision: voice.revision }))
      .rejects.toMatchObject({ code: "FEATURE_BAILIAN_MEDIA_CONFIG" });
    expect(seen).toHaveLength(0);
  });

  it("records the probe usage but drops its receipt if the speech workspace changes during testing", async () => {
    const profile = { apiKey: "synthetic-bailian-speech-key", workspaceId: "llm-original", speechSelected: true };
    const { service, usage } = await open({
      policy: { bailianMedia: async () => profile },
      probe: async () => {
        profile.workspaceId = "llm-replaced";
        return { ok: true, message: "模拟检测成功" };
      },
    });
    const saved = await service.saveDraft("voice", {
      vendor: "bailian", secretAction: "replace", expectedRevision: 0, model: "qwen3-tts-flash", apiKey: profile.apiKey,
    });
    await expect(service.testDraft("voice", { vendor: "bailian", expectedRevision: saved.revision, confirmCost: true }))
      .rejects.toMatchObject({ code: "FEATURE_TEST_STALE" });
    expect((await usage.read()).records).toHaveLength(1);
    expect(slot(await service.view(), "voice", "bailian")).toMatchObject({ draftStatus: "saved", testToken: null });
  });

  it("does not publish a media key when enable is rejected for a stale revision", async () => {
    const published: string[] = [];
    const { service } = await open({
      policy: {
        publishEnabledMediaKey: async ({ secret }) => {
          published.push(secret);
          return "applied";
        },
      },
    });
    let view = await service.view();
    view = await service.saveDraft("storyboard", {
      expectedRevision: view.revision, vendor: "openai", model: "gpt-image-2.5-sunburst", secretAction: "replace", apiKey: KEYS.image,
    });
    const tested = await service.testDraft("storyboard", { expectedRevision: view.revision, vendor: "openai", confirmCost: true });
    const token = slot(tested.view, "storyboard", "openai").testToken;
    expect(token).toBeTruthy();
    await expect(service.enable("storyboard", { expectedRevision: tested.view.revision + 9, vendor: "openai", testToken: token! }))
      .rejects.toMatchObject({ code: "ADMIN_CONFIG_CONFLICT" });
    expect(published).toEqual([]);
    const live = await service.enable("storyboard", { expectedRevision: tested.view.revision, vendor: "openai", testToken: token! });
    expect(published).toEqual([KEYS.image]);
    expect(card(live, "storyboard").live?.model).toBe("gpt-image-2.5-sunburst");
  });

  it("loads legacy defaults and refuses a stale operator switch", async () => {
    const { service, vault, usage } = await open();
    const current = await service.skills();
    expect(current.skills).toHaveLength(3);
    expect(current.skills.every(row => row.enabled)).toBe(true);
    const off = await service.setSkill("short-drama-write", false, current.revision);
    expect(off.skills.find(row => row.id === "short-drama-write")?.enabled).toBe(false);
    const restarted = await FeatureConfigService.open({ vault, usage });
    expect(await restarted.skillEnabled("short-drama-write")).toBe(false);
    expect(await restarted.skillEnabled("qc-skill")).toBe(true);
    await expect(restarted.setSkill("qc-skill", false, current.revision)).rejects.toMatchObject({ code: "ADMIN_CONFIG_CONFLICT" });
    await restarted.setSkill("short-drama-write", true, off.revision);
    expect(await service.skillEnabled("short-drama-write")).toBe(true);
  });

  it("rotating a shared direct key invalidates bound drafts without moving a live feature", async () => {
    let secret = KEYS.legacyImage;
    const { service, seen } = await open({ legacy: {
      live: async () => ({ writing: null, storyboard: null, voice: null }),
      secret: async () => null,
      vendorSecret: async (_feature, vendor) => vendor === "openai" ? secret : null,
    } });
    const shared = { vendor: "openai", secretAction: "bind_vendor" } as const;
    const title = await service.saveDraft("writing", { ...shared, model: "gpt-6-astra", expectedRevision: 0 });
    const image = await service.saveDraft("storyboard", { ...shared, model: "gpt-image-2.5-sunburst", expectedRevision: title.revision });
    expect(seen).toHaveLength(0);
    const test = { vendor: "openai", confirmCost: true } as const;
    const first = await service.testDraft("writing", { ...test, expectedRevision: image.revision });
    const live = await service.enable("writing", { vendor: "openai", expectedRevision: first.view.revision, testToken: slot(first.view, "writing", "openai").testToken! });
    const second = await service.testDraft("storyboard", { ...test, expectedRevision: live.revision });
    const receipt = slot(second.view, "storyboard", "openai").testToken!;
    expect(seen.map(({ apiKey }) => apiKey)).toEqual([secret, secret]);
    secret = KEYS.image;
    const changed = await service.view();
    expect(slot(changed, "storyboard", "openai")).toMatchObject({ vendorKeyChanged: true, testToken: null });
    await expect(service.enable("storyboard", { vendor: "openai", expectedRevision: changed.revision, testToken: receipt }))
      .rejects.toMatchObject({ code: "FEATURE_VENDOR_KEY_CHANGED" });
    await expect(service.testDraft("storyboard", { ...test, expectedRevision: changed.revision }))
      .rejects.toMatchObject({ code: "FEATURE_VENDOR_KEY_CHANGED" });
    expect(seen).toHaveLength(2);
    const rebound = await service.saveDraft("storyboard", { ...shared, model: "gpt-image-2.5-sunburst", expectedRevision: changed.revision });
    expect(slot(rebound, "storyboard", "openai")).toMatchObject({ vendorKeyChanged: false, testToken: null });
    expect(await service.readBinding("writing")).toMatchObject({ secret: KEYS.legacyImage });
  });

  it("refuses a disconnected probe before claiming a draft or sending a request", async () => {
    const reason = "此渠道尚未开放草稿验证。";
    const { service, seen } = await open({ policy: { probeBlockReason: () => reason } });
    const view = await service.saveDraft("voice", { vendor: "minimax", model: "speech-2.8-hd", expectedRevision: 0, secretAction: "replace", apiKey: KEYS.voice });
    expect(slot(view, "voice", "minimax").probeBlockReason).toBe(reason);
    await expect(service.testDraft("voice", { vendor: "minimax", expectedRevision: view.revision, confirmCost: true }))
      .rejects.toMatchObject({ code: "FEATURE_PROBE_REFUSED" });
    expect((await service.view()).revision).toBe(view.revision);
    expect(seen).toHaveLength(0);
  });

  it("keeps three features on their own credentials and does not move a draft key across vendors", async () => {
    const { service, seen } = await open();
    await enable(service, "writing", "openai", "gpt-6-astra", KEYS.writing);
    await enable(service, "storyboard", "openai", "gpt-image-2.5-sunburst", KEYS.image);
    await enable(service, "voice", "minimax", "speech-2.8-hd", KEYS.voice);
    const before = await Promise.all(["writing", "storyboard", "voice"].map((feature) => service.readBinding(feature as FeatureKey)));
    expect(before.map((item) => item?.secret)).toEqual([KEYS.writing, KEYS.image, KEYS.voice]);
    await enable(service, "storyboard", "bailian", "qwen-image-3.0", KEYS.imageBailian);
    const after = await Promise.all(["writing", "storyboard", "voice"].map((feature) => service.readBinding(feature as FeatureKey)));
    expect(after.map((item) => [item?.vendor, item?.secret])).toEqual([
      ["openai", KEYS.writing],
      ["bailian", KEYS.imageBailian],
      ["minimax", KEYS.voice],
    ]);
    let view = await service.view();
    view = await service.saveDraft("writing", { expectedRevision: view.revision, vendor: "deepseek", model: "deepseek-flash", secretAction: "replace", apiKey: KEYS.writingDeepseek });
    expect((await service.readBinding("writing"))?.secret).toBe(KEYS.writing);
    const tested = await service.testDraft("writing", { expectedRevision: view.revision, vendor: "deepseek", confirmCost: true });
    await service.enable("writing", { expectedRevision: tested.view.revision, vendor: "deepseek", testToken: slot(tested.view, "writing", "deepseek").testToken! });
    expect((await service.readBinding("writing"))?.secret).toBe(KEYS.writingDeepseek);
    view = await service.view();
    view = await service.saveDraft("writing", { expectedRevision: view.revision, vendor: "openai", model: "gpt-6-astra", secretAction: "keep" });
    const again = await service.testDraft("writing", { expectedRevision: view.revision, vendor: "openai", confirmCost: true });
    await service.enable("writing", { expectedRevision: again.view.revision, vendor: "openai", testToken: slot(again.view, "writing", "openai").testToken! });
    expect((await service.readBinding("writing"))?.secret).toBe(KEYS.writing);
    expect(JSON.stringify(await service.view())).not.toContain(KEYS.writing);
    expect(seen.every((call) => call.apiKey === KEYS.writing || call.apiKey === KEYS.image || call.apiKey === KEYS.imageBailian || call.apiKey === KEYS.voice || call.apiKey === KEYS.writingDeepseek)).toBe(true);
  });

  it("runs one mocked production path and keeps admin tests out of the episode total", async () => {
    const { service, seen } = await open();
    await enable(service, "storyboard", "bailian", "qwen-image-3.0", KEYS.imageBailian);
    const callsBefore = seen.length;
    const submitted = await service.submitProduction({
      feature: "storyboard", workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1", taskId: "task-1",
      actorId: "creator-a", projectLabel: "雨夜来信", episodeLabel: "第 1 集", vendorRequestId: "vendor-req-1",
    });
    expect(submitted.ok).toBe(true);
    expect(seen.slice(callsBefore).map((call) => [call.kind, call.apiKey, call.model])).toEqual([["production", KEYS.imageBailian, "qwen-image-3.0"]]);
    const repeated = await service.submitProduction({
      feature: "storyboard", workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1", taskId: "task-1",
      actorId: "creator-a", projectLabel: "雨夜来信", episodeLabel: "第 1 集", vendorRequestId: "vendor-req-1",
    });
    expect(repeated.message).toContain("没有重复调用");
    expect(seen.slice(callsBefore)).toHaveLength(1);
    await service.submitProduction({
      feature: "storyboard", workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1", taskId: "task-1",
      actorId: "creator-a", projectLabel: "雨夜来信", episodeLabel: "第 1 集", vendorRequestId: "vendor-req-2",
    });
    const summary = await service.usageSummary({ workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1" });
    expect(summary.records).toHaveLength(2);
    expect(summary.records.every((item) => item.kind === "production")).toBe(true);
    expect(summary.totals.find((item) => item.feature === "storyboard")?.usageText).toBe("2 张");
    expect(summary.totals.find((item) => item.feature === "writing")?.usageText).toBe("未知");
    expect(JSON.stringify(summary)).not.toContain(KEYS.imageBailian);
    const other = await service.usageSummary({ workspaceId: WS_B, projectId: "work-1", episodeId: "ep-1" });
    expect(other.records).toEqual([]);
    expect(other.totals.every((item) => item.usageText === "未知" && item.costText === "未知")).toBe(true);
    expect(other.totals.some((item) => item.usageText === "0" || item.costText.includes("0"))).toBe(false);
  });

  it("locks the submitted version when the live config later changes, and a repeated callback does not add usage", async () => {
    const { service } = await open();
    await enable(service, "voice", "minimax", "speech-2.8-hd", KEYS.voice);
    const first = await service.submitProduction({
      feature: "voice", workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1", taskId: "voice-task",
      actorId: "creator-a", projectLabel: "雨夜来信", episodeLabel: "第 1 集", vendorRequestId: "voice-req-1",
    });
    await enable(service, "voice", "bailian", "qwen3-tts-flash", "synthetic-voice-bailian-key-hhh");
    const retry = await service.submitProduction({
      feature: "voice", workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1", taskId: "voice-task",
      actorId: "creator-a", projectLabel: "雨夜来信", episodeLabel: "第 1 集", vendorRequestId: "voice-req-2",
    });
    expect(retry.configVersion).toBe(first.configVersion);
    expect(retry.vendor).toBe("minimax");
    expect(retry.model).toBe("speech-2.8-hd");
    const summary = await service.usageSummary({ workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1" });
    const row = summary.records[0]!;
    expect(await service.recordCallback({
      vendorRequestId: "voice-req-1", workspaceId: WS_A,
      usage: { status: "present", amount: 999, unit: "character" },
      cost: { status: "present", amount: "9.99", currency: "CNY", source: "late" },
    })).toBe("duplicate");
    const again = await service.usageSummary({ workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1" });
    expect(again.records.find((item) => item.id === row.id)?.usageText).toBe(row.usageText);
    await expect(service.usageDetail(WS_B, row.id)).rejects.toMatchObject({ code: "FEATURE_USAGE_NOT_FOUND" });
  });

  it("does not call a vendor when the choice is unconnected, unapproved, or over the writing budget", async () => {
    const { service, seen } = await open({
      probe: async () => { throw new Error("probe must not run"); },
    });
    const view = await service.view();
    await expect(service.saveDraft("voice", { expectedRevision: view.revision, vendor: "openai", model: "speech-2.8-hd", secretAction: "replace", apiKey: KEYS.voice }))
      .rejects.toMatchObject({ code: "FEATURE_VENDOR_UNCONNECTED" });
    await expect(service.saveDraft("writing", { expectedRevision: view.revision, vendor: "openai", model: "not-a-model", secretAction: "replace", apiKey: KEYS.writing }))
      .rejects.toMatchObject({ code: "FEATURE_MODEL_NOT_APPROVED" });
    const blocked = await FeatureConfigService.open({
      vault: await FeatureConfigVault.open({ path: join((await open()).dir, "other.enc"), masterKey: randomBytes(32) }),
      usage: new FeatureUsageStore(join(dirs[0]!, "usage-b.json")),
      policy: { writingCallsRemaining: async () => 0 },
    });
    const blank = await blocked.view();
    await expect(blocked.saveDraft("writing", { expectedRevision: blank.revision, vendor: "deepseek", model: "deepseek-flash", secretAction: "replace", apiKey: KEYS.writingDeepseek }))
      .rejects.toMatchObject({ code: "FEATURE_BUDGET_BLOCKED" });
    expect(seen).toEqual([]);
  });

  it("keeps a failed draft, refuses a stale enable, and runs one probe for a double click", async () => {
    let calls = 0;
    const { service } = await open({
      probe: async (input) => {
        calls += 1;
        if (input.vendorRequestId.endsWith("skip")) return { ok: false, message: `failed ${input.apiKey}`, usage: { status: "unknown" }, cost: { status: "pending" } };
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { ok: true, usage: { status: "unknown" }, cost: { status: "unknown" } };
      },
    });
    let view = await service.view();
    view = await service.saveDraft("storyboard", { expectedRevision: view.revision, vendor: "openai", model: "gpt-image-2.5-sunburst", secretAction: "replace", apiKey: KEYS.image });
    const failing = await FeatureConfigService.open({
      vault: await FeatureConfigVault.open({ path: join(dirs[0]!, "feature-config.enc"), masterKey: randomBytes(32) }),
      usage: new FeatureUsageStore(join(dirs[0]!, "feature-usage.json")),
    });
    void failing;
    const failed = await service.testDraft("storyboard", { expectedRevision: view.revision, vendor: "openai", confirmCost: true });
    expect(failed.probe?.ok).toBe(true);
    // The shared mock above returns ok. Force a failure through a dedicated service.
    const dir = dirs[0]!;
    const master = randomBytes(32);
    const vault = await FeatureConfigVault.open({ path: join(dir, "fail.enc"), masterKey: master });
    const usage = new FeatureUsageStore(join(dir, "fail-usage.json"));
    let mode: "fail" | "hang" = "fail";
    let probeCalls = 0;
    const flaky = await FeatureConfigService.open({
      vault, usage,
      probe: async (input) => {
        probeCalls += 1;
        if (mode === "fail") return { ok: false, message: `nope ${input.apiKey}`, usage: { status: "unknown" }, cost: { status: "pending" } };
        await new Promise((resolve) => setTimeout(resolve, 40));
        return { ok: true, usage: { status: "present", amount: 1, unit: "image" }, cost: { status: "unknown" } };
      },
    });
    let draft = await flaky.view();
    draft = await flaky.saveDraft("storyboard", { expectedRevision: draft.revision, vendor: "openai", model: "gpt-image-2.5-sunburst", secretAction: "replace", apiKey: KEYS.image });
    const broken = await flaky.testDraft("storyboard", { expectedRevision: draft.revision, vendor: "openai", confirmCost: true });
    expect(broken.probe).toMatchObject({ ok: false, message: "测试没有通过，草稿已保留，可以重试。" });
    expect(JSON.stringify(broken)).not.toContain(KEYS.image);
    expect(slot(broken.view, "storyboard", "openai").keyConfigured).toBe(true);
    await expect(flaky.enable("storyboard", { expectedRevision: broken.view.revision, vendor: "openai", testToken: "tt_not-a-real-token" }))
      .rejects.toMatchObject({ code: "FEATURE_TEST_REQUIRED" });
    mode = "hang";
    const passed = await flaky.testDraft("storyboard", { expectedRevision: broken.view.revision, vendor: "openai", confirmCost: true });
    const token = slot(passed.view, "storyboard", "openai").testToken!;
    const saved = await flaky.saveDraft("storyboard", { expectedRevision: passed.view.revision, vendor: "openai", model: "gpt-image-2.5-sunburst", secretAction: "replace", apiKey: "synthetic-image-replaced-key-iii" });
    await expect(flaky.enable("storyboard", { expectedRevision: saved.revision, vendor: "openai", testToken: token }))
      .rejects.toMatchObject({ code: "FEATURE_TEST_REQUIRED" });
    const current = await flaky.view();
    const beforeParallel = probeCalls;
    const [left, right] = await Promise.all([
      flaky.testDraft("storyboard", { expectedRevision: current.revision, vendor: "openai", confirmCost: true }),
      flaky.testDraft("storyboard", { expectedRevision: current.revision, vendor: "openai", confirmCost: true }),
    ]);
    expect(left.probe?.ok).toBe(true);
    expect(right.probe?.ok).toBe(true);
    expect(probeCalls - beforeParallel).toBe(1);
    void calls;
  });

  it("reads only the matching legacy slot and still shows that live vendor", async () => {
    const calls: string[] = [];
    const legacy: LegacyFeatureSource = {
      live: async () => ({
        writing: { vendor: "deepseek", model: "deepseek-flash", vendorLabel: "DeepSeek", modelLabel: "DeepSeek Flash" },
        storyboard: { vendor: "bailian", model: "qwen-image-3.0", vendorLabel: "阿里云", modelLabel: "Qwen Image" },
        voice: { vendor: "minimax", model: "speech-2.8-hd", vendorLabel: "MiniMax", modelLabel: "speech-2.8-hd" },
      }),
      secret: async (feature, vendor) => {
        calls.push(`${feature}:${vendor}`);
        if (feature === "writing" && vendor === "deepseek") return KEYS.legacyWriting;
        if (feature === "storyboard" && vendor === "bailian") return KEYS.legacyImage;
        if (feature === "voice" && vendor === "minimax") return KEYS.voice;
        return null;
      },
    };
    const { service } = await open({ legacy });
    const view = await service.view();
    expect(card(view, "writing").firstTime).toBe(false);
    expect(card(view, "writing").live).toMatchObject({ source: "legacy", vendor: "deepseek", model: "deepseek-flash" });
    expect(slot(view, "writing", "deepseek").vendorKeyConfigured).toBe(true);
    expect(slot(view, "writing", "openai").vendorKeyConfigured).toBe(false);
    expect(JSON.stringify(view)).not.toContain(KEYS.legacyWriting);
    // Presence checks during view() may ask every catalog vendor. readBinding still uses only the matching live slot.
    calls.length = 0;
    expect((await service.readBinding("writing"))?.secret).toBe(KEYS.legacyWriting);
    expect((await service.readBinding("storyboard"))?.secret).toBe(KEYS.legacyImage);
    expect(calls).toEqual(["writing:deepseek", "storyboard:bailian"]);
    expect(calls).not.toContain("writing:bailian");
  });

  it("refuses a real network probe when no mock is installed", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network"));
    const { service } = await open({ probe: networkRefusingFeatureProbe() });
    let view = await service.view();
    view = await service.saveDraft("voice", { expectedRevision: view.revision, vendor: "minimax", model: "speech-2.8-hd", secretAction: "replace", apiKey: KEYS.voice });
    const tested = await service.testDraft("voice", { expectedRevision: view.revision, vendor: "minimax", confirmCost: true });
    expect(tested.probe?.ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(slot(tested.view, "voice", "minimax").draftStatus).toBe("failed");
  });

  it("lets a failed draft be tested again without replacing the key", async () => {
    let calls = 0;
    const { service } = await open({ probe: async () => {
      calls += 1;
      return calls === 1
        ? { ok: false, message: "transient" }
        : { ok: true, message: "ok", usage: { status: "unknown" }, cost: { status: "unknown" } };
    } });
    let view = await service.view();
    view = await service.saveDraft("voice", { expectedRevision: view.revision, vendor: "minimax", model: "speech-2.8-hd", secretAction: "replace", apiKey: KEYS.voice });
    const failed = await service.testDraft("voice", { expectedRevision: view.revision, vendor: "minimax", confirmCost: true });
    expect(slot(failed.view, "voice", "minimax").draftStatus).toBe("failed");
    const again = await service.testDraft("voice", { expectedRevision: failed.view.revision, vendor: "minimax", confirmCost: true });
    expect(again.probe?.ok).toBe(true);
    expect(calls).toBe(2);
  });

  it("calls the probe once when two submissions share a vendor request id", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const { service } = await open({ probe: async (input) => {
      if (input.kind === "production") {
        calls += 1;
        await gate;
      }
      return { ok: true, message: "ok", usage: { status: "present", amount: 1, unit: "image" }, cost: { status: "unknown" } };
    } });
    await enable(service, "storyboard", "openai", "gpt-image-2.5-sunburst", KEYS.image);
    const input = {
      feature: "storyboard" as const, workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1", taskId: "task-race",
      actorId: "creator", projectLabel: "作品", episodeLabel: "第 1 集", vendorRequestId: "vendor-request-same-01",
    };
    const first = service.submitProduction(input);
    const second = service.submitProduction(input);
    release();
    const [left, right] = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(left.ok).toBe(true);
    expect(right).toEqual(left);
  });

  it("keeps a locked credential after later keys push the vault past the prune limit", async () => {
    const { service } = await open();
    await enable(service, "storyboard", "bailian", "qwen-image-3.0", KEYS.imageBailian);
    await service.submitProduction({
      feature: "storyboard", workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1", taskId: "locked-task",
      actorId: "creator", projectLabel: "作品", episodeLabel: "第 1 集", vendorRequestId: "vendor-request-lock-01",
    });
    const locked = await service.credentialForTask("storyboard", WS_A, "locked-task");
    expect(locked?.apiKey).toBe(KEYS.imageBailian);
    let view = await service.view();
    view = await service.saveDraft("storyboard", { expectedRevision: view.revision, vendor: "openai", model: "gpt-image-2.5-sunburst", secretAction: "replace", apiKey: KEYS.image });
    const tested = await service.testDraft("storyboard", { expectedRevision: view.revision, vendor: "openai", confirmCost: true });
    const token = slot(tested.view, "storyboard", "openai").testToken;
    if (!token) throw new Error("missing token");
    await service.enable("storyboard", { expectedRevision: tested.view.revision, vendor: "openai", testToken: token });
    for (let index = 0; index < 45; index += 1) {
      const current = await service.view();
      await service.saveDraft("voice", {
        expectedRevision: current.revision, vendor: "minimax", model: "speech-2.8-hd", secretAction: "replace",
        apiKey: `synthetic-rotated-voice-key-${String(index).padStart(2, "0")}-xxxx`,
      });
    }
    expect((await service.credentialForTask("storyboard", WS_A, "locked-task"))?.apiKey).toBe(KEYS.imageBailian);
  });

  it("keeps a bailian writing draft off the live binding and cannot enable a failed probe", async () => {
    const secret = "sentinel-bailian-writing-key-zzzz";
    const { service } = await open({ probe: async () => ({ ok: false, message: `vendor said ${secret}` }) });
    let view = await service.view();
    view = await service.saveDraft("writing", {
      expectedRevision: view.revision, vendor: "bailian", model: "qwen-plus", secretAction: "replace", apiKey: secret,
    });
    expect(await service.readBinding("writing")).toBeNull();
    expect(JSON.stringify(view)).not.toContain(secret);
    expect(slot(view, "writing", "bailian").label).toBe("阿里云百炼（北京 · 按量付费）");
    const tested = await service.testDraft("writing", { expectedRevision: view.revision, vendor: "bailian", confirmCost: true });
    expect(tested.probe?.ok).toBe(false);
    expect(tested.probe?.message).not.toContain(secret);
    expect(slot(tested.view, "writing", "bailian").draftStatus).toBe("failed");
    expect(JSON.stringify(tested)).not.toContain(secret);
    await expect(service.enable("writing", {
      expectedRevision: tested.view.revision, vendor: "bailian", testToken: "a".repeat(16),
    })).rejects.toMatchObject({ code: "FEATURE_TEST_REQUIRED" });
    expect(await service.readBinding("writing")).toBeNull();
  });

  it("blocks package keys on save, bind, historical probes, activation and rollback before any call", async () => {
    const plan = "sk-sp-synthetic-only";
    const { service, seen, vault } = await open({ legacy: {
      live: async () => ({ writing: null, storyboard: null, voice: null }),
      secret: async () => null,
      vendorSecret: async () => plan,
    } });
    const deepseek = await enable(service, "writing", "deepseek", "deepseek-flash", KEYS.writingDeepseek);
    const initial = { vendor: "bailian", model: "qwen-plus", expectedRevision: deepseek.revision } as const;
    const blocked = { code: "FEATURE_BAILIAN_PLAN_KEY", message: "这是套餐密钥，请使用百炼按量付费 API Key" };
    await expect(service.saveDraft("writing", { ...initial, secretAction: "replace", apiKey: plan })).rejects.toMatchObject(blocked);
    await expect(service.saveDraft("writing", { ...initial, secretAction: "bind_vendor" })).rejects.toMatchObject(blocked);
    expect((await service.view()).revision).toBe(deepseek.revision);
    const saved = await service.saveDraft("writing", { ...initial, secretAction: "replace", apiKey: KEYS.writing });
    const tested = await service.testDraft("writing", { expectedRevision: saved.revision, vendor: "bailian", confirmCost: true });
    const token = slot(tested.view, "writing", "bailian").testToken!;
    const before = await vault.update((doc) => {
      doc.credentials[doc.features.writing.slots.bailian!.credentialRef!] = plan;
    }, tested.view.revision);
    await expect(service.saveDraft("writing", { ...initial, expectedRevision: before.revision, secretAction: "keep" })).rejects.toMatchObject(blocked);
    await expect(service.testDraft("writing", { expectedRevision: before.revision, vendor: "bailian", confirmCost: true })).rejects.toMatchObject(blocked);
    await expect(service.enable("writing", { expectedRevision: before.revision, vendor: "bailian", testToken: token })).rejects.toMatchObject(blocked);
    expect(slot(await service.view(), "writing", "bailian").enableBlockReason).toBe(blocked.message);
    expect((await vault.read()).revision).toBe(before.revision);
    expect(await service.readBinding("writing")).toMatchObject({ vendor: "deepseek", secret: KEYS.writingDeepseek });
    const beforeRollback = await vault.update((doc) => {
      const live = doc.features.writing.live!;
      doc.features.writing.previousLive = { ...live, vendor: "bailian", model: "qwen-plus", credentialRef: doc.features.writing.slots.bailian!.credentialRef! };
    }, before.revision);
    await expect(service.rollback("writing", { expectedRevision: beforeRollback.revision })).rejects.toMatchObject(blocked);
    const retired = await vault.update((doc) => {
      doc.features.writing.previousLive!.model = "qwen-retired";
    }, beforeRollback.revision);
    await expect(service.rollback("writing", { expectedRevision: retired.revision })).rejects.toMatchObject({ code: "FEATURE_MODEL_NOT_APPROVED" });
    expect(seen).toHaveLength(2);
    expect(seen.some((call) => call.apiKey === plan)).toBe(false);
    expect(JSON.stringify(await service.view())).not.toContain(plan);
  });

  it.each(["qwen-plus", "qwen4-max", "qwen3.6-flash"])("records and enables fresh Bailian %s probes after 100 legacy admin test receipts", async (model) => {
    const { service, seen, usage } = await open();
    const saved = await service.saveDraft("writing", {
      vendor: "bailian", model, expectedRevision: 0, secretAction: "replace", apiKey: KEYS.writing,
    });
    const confirm = (expectedRevision: number) => service.testDraft("writing", { vendor: "bailian", expectedRevision, confirmCost: true });
    const initial = await confirm(saved.revision);
    const [receipt] = (await usage.read()).records;
    const history = Array.from({ length: 100 }, (_, index) => ({
      ...receipt!, id: randomUUID(), vendorRequestId: `legacy-probe-${index}`,
      taskId: "admin-test:writing:bailian", attempt: index + 1,
    }));
    await usage.update((doc) => { doc.records = history; });

    const [next, duplicate] = await Promise.all([confirm(initial.view.revision), confirm(initial.view.revision)]);
    expect(duplicate).toEqual(next);
    expect(slot(next.view, "writing", "bailian").draftStatus).toBe("passed");
    expect(seen).toHaveLength(2);
    const last = await confirm(next.view.revision);
    const testedSlot = slot(last.view, "writing", "bailian");
    expect(testedSlot.draftStatus).toBe("passed");
    await service.enable("writing", { vendor: "bailian", expectedRevision: last.view.revision, testToken: testedSlot.testToken! });
    expect(await service.readBinding("writing")).toMatchObject({ vendor: "bailian", model });
    const binding = writingFeatureBinding(service, WS_A);
    const lock = (await binding.service.featureWritingLock!())!;
    expect(lock).toMatchObject({ providerKey: "bailian", model, providerAdapter: "bailian.ai-sdk.v1" });
    const run = { id: randomUUID(), providerKey: lock.providerKey, model };
    await binding.service.featureWritingCommit!({ runId: run.id, projectId: "test-project", model,
      providerKey: lock.providerKey, configVersion: lock.configVersion, credentialRef: lock.credentialRef! });
    expect(await binding.engine.featureCredential!(run)).toMatchObject({ models: [model], apiKey: KEYS.writing });
    expect(await binding.engine.featureCredential!({ ...run, model: "other-model" })).toBeNull();
    expect(seen).toHaveLength(3);

    const { records } = await usage.read();
    expect(records.slice(0, 100)).toEqual(history);
    const freshReceipts = records.slice(100);
    expect(freshReceipts).toMatchObject(seen.slice(1).map(({ vendorRequestId }) => ({
      kind: "admin_test", vendorRequestId, model, result: "succeeded", attempt: 1,
      usage: { amount: 12, unit: "token" }, cost: { amount: "0.10", currency: "CNY" },
    })));
    expect(new Set(freshReceipts.map((row) => row.taskId)).size).toBe(2);
  });

  it("keeps the cost receipt for a late draft probe without verifying the replacement key", async () => {
    let finish!: (result: { ok: boolean }) => void;
    const reply = new Promise<{ ok: boolean }>((resolve) => { finish = resolve; });
    const probe = vi.fn(() => reply);
    const { service, usage } = await open({ probe });
    const draft = { vendor: "bailian", model: "qwen-plus", secretAction: "replace" } as const;
    const saved = await service.saveDraft("writing", { ...draft, expectedRevision: 0, apiKey: KEYS.writing });
    const pending = service.testDraft("writing", { expectedRevision: saved.revision, vendor: "bailian", confirmCost: true });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
    const edited = await service.saveDraft("writing", { ...draft, expectedRevision: (await service.view()).revision, apiKey: "sk-fake-new-payg" });
    finish({ ok: true });
    await expect(pending).rejects.toMatchObject({ code: "FEATURE_TEST_STALE" });
    expect(await service.view()).toEqual(edited);
    expect(slot(edited, "writing", "bailian")).toMatchObject({ draftStatus: "saved", testToken: null });
    expect((await usage.read()).records).toMatchObject([{ kind: "admin_test", model: "qwen-plus", result: "succeeded" }]);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("rechecks writing storage before activation and rollback, preserving live version and test receipt on rejection", async () => {
    let ready = false;
    const { service, seen } = await open({ policy: { bailianWritingStorageReady: async () => ready } });
    const live = await enable(service, "writing", "deepseek", "deepseek-flash", KEYS.writingDeepseek);
    const saved = await service.saveDraft("writing", {
      vendor: "bailian", model: "qwen-plus", expectedRevision: live.revision, secretAction: "replace", apiKey: KEYS.writing,
    });
    const tested = await service.testDraft("writing", { vendor: "bailian", expectedRevision: saved.revision, confirmCost: true });
    const draft = slot(tested.view, "writing", "bailian");
    const blocked = { code: "FEATURE_WRITING_STORAGE_UNAVAILABLE", message: "编剧存储尚未就绪，请联系运维" };
    expect(draft).toMatchObject({ draftStatus: "passed", enableBlockReason: blocked.message });
    const enableBailian = () => service.enable("writing", { vendor: "bailian", expectedRevision: tested.view.revision, testToken: draft.testToken! });
    await expect(enableBailian()).rejects.toMatchObject(blocked);
    expect(await service.view()).toEqual(tested.view);
    ready = true;
    expect(slot(await service.view(), "writing", "bailian").enableBlockReason).toBeUndefined();
    await enableBailian();
    expect(await service.readBinding("writing")).toMatchObject({ vendor: "bailian", model: "qwen-plus" });
    expect(seen).toHaveLength(2);
    const switched = await enable(service, "writing", "deepseek", "deepseek-flash", KEYS.writingDeepseek);
    ready = false;
    await expect(service.rollback("writing", { expectedRevision: switched.revision })).rejects.toMatchObject(blocked);
    expect((await service.readBinding("writing"))?.vendor).toBe("deepseek");
  });

  it("clears other vendors' passed test receipts when a new writing version is enabled", async () => {
    const { service } = await open();
    await enable(service, "writing", "deepseek", "deepseek-flash", KEYS.writingDeepseek);
    expect(slot(await service.view(), "writing", "deepseek").draftStatus).toBe("passed");
    await enable(service, "writing", "bailian", "qwen-plus", KEYS.writing);
    const view = await service.view();
    expect(view.features.find((item) => item.feature === "writing")?.live).toMatchObject({ vendor: "bailian", model: "qwen-plus" });
    expect(slot(view, "writing", "bailian").draftStatus).toBe("passed");
    expect(slot(view, "writing", "deepseek").draftStatus).toBe("blank");
    expect(slot(view, "writing", "deepseek").testToken).toBeNull();
  });

  it("marks only the exact enabled credential as live, so a rotated key on the same model can still be enabled", async () => {
    const { service } = await open();
    await enable(service, "writing", "deepseek", "deepseek-flash", KEYS.writingDeepseek);
    let view = await service.view();
    expect(slot(view, "writing", "deepseek").isLive).toBe(true);
    view = await service.saveDraft("writing", {
      expectedRevision: view.revision, vendor: "deepseek", model: "deepseek-flash", secretAction: "replace",
      apiKey: "synthetic-rotated-writing-deepseek-key-xxxx",
    });
    expect(slot(view, "writing", "deepseek").isLive).toBe(false);
    const tested = await service.testDraft("writing", { expectedRevision: view.revision, vendor: "deepseek", confirmCost: true });
    expect(slot(tested.view, "writing", "deepseek")).toMatchObject({ draftStatus: "passed", isLive: false });
    expect(JSON.stringify(tested.view)).not.toContain("synthetic-rotated-writing-deepseek-key-xxxx");
  });

  it("allows qwen-plus when the older writing allowlist does not name it", async () => {
    const { service } = await open({ policy: { writingAllowlist: async () => ["other-model"] } });
    const view = await service.saveDraft("writing", {
      expectedRevision: 0, vendor: "bailian", model: "qwen-plus", secretAction: "replace", apiKey: KEYS.writing,
    });
    expect(slot(view, "writing", "bailian").model).toBe("qwen-plus");
    await expect(service.saveDraft("writing", {
      expectedRevision: view.revision, vendor: "openai", model: "gpt-6-astra", secretAction: "replace", apiKey: KEYS.writing,
    })).rejects.toMatchObject({ code: "FEATURE_MODEL_NOT_APPROVED" });
    // Official DeepSeek catalog models stay selectable even if the older allowlist is stale.
    const deepseek = await service.saveDraft("writing", {
      expectedRevision: view.revision, vendor: "deepseek", model: "deepseek-flash", secretAction: "replace", apiKey: KEYS.writingDeepseek,
    });
    expect(slot(deepseek, "writing", "deepseek").model).toBe("deepseek-flash");
  });

  it("rolls the live version back without changing a locked credential", async () => {
    const { service } = await open();
    await enable(service, "writing", "deepseek", "deepseek-flash", KEYS.writingDeepseek);
    await service.submitProduction({
      feature: "writing", workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1", taskId: "writing-lock",
      actorId: "creator", projectLabel: "作品", episodeLabel: "第 1 集", vendorRequestId: "vendor-request-write-01",
    });
    const enabled = await enable(service, "writing", "bailian", "qwen-plus", KEYS.writing);
    expect(card(enabled, "writing").canRollback).toBe(true);
    expect((await service.readBinding("writing"))?.model).toBe("qwen-plus");
    expect((await service.credentialForTask("writing", WS_A, "writing-lock"))?.apiKey).toBe(KEYS.writingDeepseek);
    const rolled = await service.rollback("writing", { expectedRevision: enabled.revision });
    expect((await service.readBinding("writing"))?.model).toBe("deepseek-flash");
    expect((await service.readBinding("writing"))?.secret).toBe(KEYS.writingDeepseek);
    expect(card(rolled, "writing").canRollback).toBe(false);
    expect((await service.credentialForTask("writing", WS_A, "writing-lock"))?.apiKey).toBe(KEYS.writingDeepseek);
    expect(JSON.stringify(rolled)).not.toContain(KEYS.writing);
    expect(JSON.stringify(rolled)).not.toContain(KEYS.writingDeepseek);
  });

  it("filters usage records by feature, vendor, and model without changing episode totals", async () => {
    const { service } = await open();
    const base = {
      workspaceId: WS_A, projectId: "work-1", projectLabel: "作品", episodeId: "ep-1", episodeLabel: "第 1 集",
      actorId: "creator", configVersion: "ver_1", credentialRef: "fc_example_ref", result: "succeeded" as const,
      usage: { status: "unknown" as const }, cost: { status: "pending" as const },
    };
    await service.recordExecution({ ...base, feature: "writing", taskId: "w", vendor: "bailian", model: "qwen-plus", vendorRequestId: "vendor-request-w-01" });
    await service.recordExecution({ ...base, feature: "storyboard", taskId: "s", vendor: "openai", model: "gpt-image-2.5-sunburst", vendorRequestId: "vendor-request-s-01" });
    const filtered = await service.usageSummary({ workspaceId: WS_A, feature: "writing", vendor: "bailian", model: "qwen-plus" });
    expect(filtered.records.map((item) => item.taskId)).toEqual(["w"]);
    expect(filtered.records[0]).toMatchObject({ vendor: "bailian", model: "qwen-plus" });
    expect(filtered.totals).toHaveLength(3);
    expect(filtered.totals.find((item) => item.feature === "writing")?.costText).toBe("待回传费用");
    expect(JSON.stringify(filtered)).not.toContain(KEYS.writing);
  });

  it("binds a vendor-saved DeepSeek key without switching the live writing config or exposing the secret", async () => {
    const liveBefore = { vendor: "openai", model: "gpt-6-astra", vendorLabel: "OpenAI", modelLabel: "GPT-6 Astra" };
    const legacy: LegacyFeatureSource = {
      live: async () => ({ writing: liveBefore, storyboard: null, voice: null }),
      secret: async (feature, vendor) => feature === "writing" && vendor === "openai" ? KEYS.writing : null,
      vendorSecret: async (feature, vendor) => feature === "writing" && vendor === "deepseek" ? KEYS.legacyWriting : null,
    };
    const { service } = await open({ legacy });
    let view = await service.view();
    expect(slot(view, "writing", "deepseek").vendorKeyConfigured).toBe(true);
    expect(slot(view, "writing", "openai").vendorKeyConfigured).toBe(false);
    expect(JSON.stringify(view)).not.toContain(KEYS.legacyWriting);
    view = await service.saveDraft("writing", {
      expectedRevision: view.revision, vendor: "deepseek", model: "deepseek-v4-pro", secretAction: "bind_vendor",
    });
    expect(slot(view, "writing", "deepseek")).toMatchObject({
      keyConfigured: true, model: "deepseek-v4-pro", draftStatus: "saved", vendorKeyConfigured: true,
    });
    expect(card(view, "writing").live).toMatchObject(liveBefore);
    expect(await service.readBinding("writing")).toMatchObject({ vendor: "openai", secret: KEYS.writing });
    const tested = await service.testDraft("writing", { expectedRevision: view.revision, vendor: "deepseek", confirmCost: true });
    expect(tested.probe?.ok).toBe(true);
    expect(card(tested.view, "writing").live).toMatchObject(liveBefore);
    const enabled = await service.enable("writing", {
      expectedRevision: tested.view.revision, vendor: "deepseek", testToken: slot(tested.view, "writing", "deepseek").testToken!,
    });
    const binding = await service.readBinding("writing");
    expect(binding).toMatchObject({ vendor: "deepseek", model: "deepseek-v4-pro", secret: KEYS.legacyWriting, source: "enabled" });
    expect(JSON.stringify(enabled)).not.toContain(KEYS.legacyWriting);
    await expect(service.saveDraft("writing", {
      expectedRevision: enabled.revision, vendor: "openai", model: "gpt-6-astra", secretAction: "bind_vendor",
    })).rejects.toMatchObject({ code: "FEATURE_VENDOR_KEY_MISSING" });
  });

  it("filters choices by the same per-vendor allowlist used for probes while preserving a retired draft", async () => {
    let openai = ["gpt-6-astra"];
    const { service, seen } = await open({ policy: {
      writingAllowlist: async (vendor) => vendor === "openai" ? openai : [],
    } });
    const initial = await service.view();
    expect(slot(initial, "writing", "openai").models.map(({ id }) => id)).toEqual(openai);
    await service.saveDraft("writing", {
      expectedRevision: initial.revision, vendor: "openai", model: "gpt-6-astra", secretAction: "replace", apiKey: KEYS.writing,
    });
    openai = ["gpt-6-luna"];
    const fresh = await service.view();
    expect(slot(fresh, "writing", "openai").model).toBe("gpt-6-astra");
    expect(slot(fresh, "writing", "openai").models.map(({ id }) => id)).toEqual(openai);
    await expect(service.testDraft("writing", {
      expectedRevision: fresh.revision, vendor: "openai", confirmCost: true,
    })).rejects.toMatchObject({ code: "FEATURE_MODEL_NOT_APPROVED" });
    expect(seen).toHaveLength(0);
  });

  it("persists an unknown receipt after a single probe and issues no enable token", async () => {
    const probe = vi.fn(async () => ({ ok: false, outcome: "unknown" as const, message: "请求超时，请核对供应商调用记录。" }));
    const { service } = await open({ probe });
    const saved = await service.saveDraft("writing", {
      expectedRevision: 0, vendor: "deepseek", model: "deepseek-v4-pro", secretAction: "replace", apiKey: KEYS.writingDeepseek,
    });
    const tested = await service.testDraft("writing", { expectedRevision: saved.revision, vendor: "deepseek", confirmCost: true });
    expect(tested.probe).toMatchObject({ ok: false, outcome: "unknown" });
    expect(slot(await service.view(), "writing", "deepseek")).toMatchObject({ draftStatus: "unknown", testToken: null });
    expect(card(tested.view, "writing").live).toBeNull();
    const unchanged = await service.saveDraft("writing", {
      expectedRevision: tested.view.revision, vendor: "deepseek", model: "deepseek-v4-pro", secretAction: "keep",
    });
    expect(slot(unchanged, "writing", "deepseek")).toMatchObject({
      draftStatus: "unknown", failureMessage: "请求超时，请核对供应商调用记录。", testToken: null,
    });
    expect(probe).toHaveBeenCalledTimes(1);
  });

});
