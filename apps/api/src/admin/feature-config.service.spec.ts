import { mkdtemp, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FF_API_BASE_URL, FF_API_WRITING_ADAPTER, type FeatureConfigView, type FeatureKey, type FeatureVendor } from "@ai-drama/contracts";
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
  writing: "synthetic-writing-key-aaa",
  writingDeepseek: "synthetic-writing-deepseek-key-bbb",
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
    policy: { ffApiWritingStorageReady: async () => true, ...options.policy },
    directoryFetch: async () => Response.json({ data: [{ id: "team/Writer-v2" }] }),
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
  if (vendor === "ff-api") {
    const saved = await service.ffApi.save({ expectedRevision: 0, secretAction: "replace", apiKey });
    await service.ffApi.sync(saved.revision);
    view = await service.saveDraft(feature, { expectedRevision: (await service.view()).revision, vendor, model, secretAction: "bind_vendor" });
  } else {
    view = await service.saveDraft(feature, { expectedRevision: view.revision, vendor, model, secretAction: "replace", apiKey });
  }
  const tested = await service.testDraft(feature, { expectedRevision: view.revision, vendor, confirmCost: true });
  const token = slot(tested.view, feature, vendor).testToken;
  if (!token) throw new Error("missing test token");
  return service.enable(feature, { expectedRevision: tested.view.revision, vendor, testToken: token });
}

describe("feature configuration", () => {

  it.each([
    ["writing", "bailian", "qwen4-max"], ["writing", "openai", "gpt-6-astra"],
    ["storyboard", "bailian", "qwen-image-3.0"], ["storyboard", "openai", "gpt-image-2.5-sunburst"],
    ["storyboard", "google", "legacy-image"], ["voice", "minimax", "speech-2.8-hd"], ["voice", "bailian", "qwen3-tts-flash"],
  ] as const)("keeps old %s / %s keys encrypted but never serves, tests or resumes them", async (feature, vendor, model) => {
    const legacy: LegacyFeatureSource = {
      live: async () => ({
        writing: { vendor: "deepseek", model: "deepseek-flash", vendorLabel: "DeepSeek", modelLabel: "DeepSeek" },
        storyboard: null, voice: null,
      }),
      secret: async () => KEYS.legacyWriting,
    };
    const { service, vault, usage, seen } = await open({ legacy });
    const credentialRef = "fc_historical";
    const versionId = "ver_historical";
    const fingerprint = "a".repeat(64);
    const testToken = "historic_test_token";
    const stored = await vault.update(doc => {
      doc.credentials[credentialRef] = KEYS.writing;
      const record = doc.features[feature];
      record.live = record.previousLive = { vendor, model, credentialRef, versionId, fingerprint };
      record.slots[vendor] = { model, credentialRef, testToken, draftStatus: "passed",
        testedFingerprint: fingerprint, failureMessage: null, updatedAt: null };
    }, 0);
    const lock = { workspaceId: WS_A, taskId: "test-task", feature, vendor, model, credentialRef, versionId,
      projectId: "project-1", episodeId: "episode-1" };
    await usage.update(doc => { doc.locks.push(lock); });
    const updated = await service.view();
    expect(updated.features.map(row => row.feature)).toEqual(["writing", "storyboard"]);
    expect(card(updated, "writing").slots.map(row => row.vendor).sort()).toEqual(["deepseek", "ff-api"]);
    expect(card(updated, "writing").canRollback).toBe(false);
    expect(JSON.stringify(updated)).not.toContain(testToken);
    expect(JSON.stringify(updated)).not.toContain(model);
    if (feature === "writing") {
      expect(card(updated, "writing")).toMatchObject({ live: null, firstTime: true });
      expect(await service.readBinding(feature)).toMatchObject({ source: "enabled", modelUnavailable: true, secret: "" });
    } else {
      expect(await service.readBinding(feature)).toBeNull();
    }
    const body = { vendor, expectedRevision: updated.revision };
    const refused = { code: "FEATURE_VENDOR_UNCONNECTED" };
    await expect(service.saveDraft(feature, { ...body, model, secretAction: "bind_vendor" })).rejects.toMatchObject(refused);
    await expect(service.testDraft(feature, { ...body, confirmCost: true })).rejects.toMatchObject(refused);
    await expect(service.enable(feature, { ...body, testToken })).rejects.toMatchObject(refused);
    await expect(service.rollback(feature, { expectedRevision: updated.revision }))
      .rejects.toMatchObject({ code: "FEATURE_ROLLBACK_UNAVAILABLE" });
    expect(await service.credentialForTask(feature, WS_A, lock.taskId)).toBeNull();
    for (const taskId of [lock.taskId, "new-task"]) {
      await expect(service.submitProduction({
        ...lock, taskId, actorId: "test-actor", projectLabel: "作品", episodeLabel: "第1集", vendorRequestId: "test-request-id",
      })).rejects.toMatchObject({ status: 409 });
    }
    expect(seen).toEqual([]);
    expect(await vault.read()).toEqual(stored);
    expect((await usage.read()).records).toEqual([]);
    const switched = await enable(service, "writing", "deepseek", "deepseek-flash", KEYS.writingDeepseek);
    expect(card(switched, "writing")).toMatchObject({ live: { vendor: "deepseek" }, canRollback: false });
    expect((await vault.read()).credentials[credentialRef]).toBe(KEYS.writing);
    await expect(service.rollback("writing", { expectedRevision: switched.revision }))
      .rejects.toMatchObject({ code: "FEATURE_ROLLBACK_UNAVAILABLE" });
    expect(seen.map(input => input.vendor)).toEqual(["deepseek"]);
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
    let secret = KEYS.legacyWriting;
    const { service, seen } = await open({ legacy: {
      live: async () => ({ writing: null, storyboard: null, voice: null }),
      secret: async () => null,
      vendorSecret: async (_feature, vendor) => vendor === "deepseek" ? secret : null,
    } });
    const shared = { vendor: "deepseek", secretAction: "bind_vendor" } as const;
    const draft = await service.saveDraft("writing", { ...shared, model: "deepseek-v4-pro", expectedRevision: 0 });
    expect(seen).toHaveLength(0);
    const test = { vendor: "deepseek", confirmCost: true } as const;
    const first = await service.testDraft("writing", { ...test, expectedRevision: draft.revision });
    const live = await service.enable("writing", { vendor: "deepseek", expectedRevision: first.view.revision, testToken: slot(first.view, "writing", "deepseek").testToken! });
    const second = await service.testDraft("writing", { ...test, expectedRevision: live.revision });
    const receipt = slot(second.view, "writing", "deepseek").testToken!;
    expect(seen.map(({ apiKey }) => apiKey)).toEqual([secret, secret]);
    secret = KEYS.writing;
    const changed = await service.view();
    expect(slot(changed, "writing", "deepseek")).toMatchObject({ vendorKeyChanged: true, testToken: null });
    await expect(service.enable("writing", { vendor: "deepseek", expectedRevision: changed.revision, testToken: receipt }))
      .rejects.toMatchObject({ code: "FEATURE_VENDOR_KEY_CHANGED" });
    await expect(service.testDraft("writing", { ...test, expectedRevision: changed.revision }))
      .rejects.toMatchObject({ code: "FEATURE_VENDOR_KEY_CHANGED" });
    expect(seen).toHaveLength(2);
    const rebound = await service.saveDraft("writing", { ...shared, model: "deepseek-v4-pro", expectedRevision: changed.revision });
    expect(slot(rebound, "writing", "deepseek")).toMatchObject({ vendorKeyChanged: false, testToken: null });
    expect(await service.readBinding("writing")).toMatchObject({ secret: KEYS.legacyWriting });
  });

  it("refuses a disconnected probe before claiming a draft or sending a request", async () => {
    const reason = "此渠道尚未开放草稿验证。";
    const { service, seen } = await open({ policy: { probeBlockReason: () => reason } });
    const view = await service.saveDraft("writing", { vendor: "deepseek", model: "deepseek-flash", expectedRevision: 0, secretAction: "replace", apiKey: KEYS.writingDeepseek });
    expect(slot(view, "writing", "deepseek").probeBlockReason).toBe(reason);
    await expect(service.testDraft("writing", { vendor: "deepseek", expectedRevision: view.revision, confirmCost: true }))
      .rejects.toMatchObject({ code: "FEATURE_PROBE_REFUSED" });
    expect((await service.view()).revision).toBe(view.revision);
    expect(seen).toHaveLength(0);
  });

  it("runs one mocked production path and keeps admin tests out of the episode total", async () => {
    const { service, seen } = await open();
    await enable(service, "writing", "deepseek", "deepseek-flash", KEYS.writingDeepseek);
    const callsBefore = seen.length;
    const submitted = await service.submitProduction({
      feature: "writing", workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1", taskId: "task-1",
      actorId: "creator-a", projectLabel: "雨夜来信", episodeLabel: "第 1 集", vendorRequestId: "vendor-req-1",
    });
    expect(submitted.ok).toBe(true);
    expect(seen.slice(callsBefore).map((call) => [call.kind, call.apiKey, call.model])).toEqual([["production", KEYS.writingDeepseek, "deepseek-flash"]]);
    const repeated = await service.submitProduction({
      feature: "writing", workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1", taskId: "task-1",
      actorId: "creator-a", projectLabel: "雨夜来信", episodeLabel: "第 1 集", vendorRequestId: "vendor-req-1",
    });
    expect(repeated.message).toContain("没有重复调用");
    expect(seen.slice(callsBefore)).toHaveLength(1);
    await service.submitProduction({
      feature: "writing", workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1", taskId: "task-1",
      actorId: "creator-a", projectLabel: "雨夜来信", episodeLabel: "第 1 集", vendorRequestId: "vendor-req-2",
    });
    const summary = await service.usageSummary({ workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1" });
    expect(summary.records).toHaveLength(2);
    expect(summary.records.every((item) => item.kind === "production")).toBe(true);
    expect(summary.totals.find((item) => item.feature === "writing")?.usageText).toBe("24 tokens");
    expect(summary.totals.find((item) => item.feature === "storyboard")?.usageText).toBe("未知");
    expect(JSON.stringify(summary)).not.toContain(KEYS.writingDeepseek);
    const other = await service.usageSummary({ workspaceId: WS_B, projectId: "work-1", episodeId: "ep-1" });
    expect(other.records).toEqual([]);
    expect(other.totals.every((item) => item.usageText === "未知" && item.costText === "未知")).toBe(true);
    expect(other.totals.some((item) => item.usageText === "0" || item.costText.includes("0"))).toBe(false);
  });

  it("locks the submitted version when the live config later changes, and a repeated callback does not add usage", async () => {
    const { service } = await open();
    await enable(service, "writing", "deepseek", "deepseek-flash", KEYS.writingDeepseek);
    const first = await service.submitProduction({
      feature: "writing", workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1", taskId: "writing-task",
      actorId: "creator-a", projectLabel: "雨夜来信", episodeLabel: "第 1 集", vendorRequestId: "writing-req-1",
    });
    await enable(service, "writing", "deepseek", "deepseek-v4-pro", "synthetic-writing-new-key-hhh");
    const retry = await service.submitProduction({
      feature: "writing", workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1", taskId: "writing-task",
      actorId: "creator-a", projectLabel: "雨夜来信", episodeLabel: "第 1 集", vendorRequestId: "writing-req-2",
    });
    expect(retry.configVersion).toBe(first.configVersion);
    expect(retry.vendor).toBe("deepseek");
    expect(retry.model).toBe("deepseek-flash");
    const summary = await service.usageSummary({ workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1" });
    const row = summary.records[0]!;
    expect(await service.recordCallback({
      vendorRequestId: "writing-req-1", workspaceId: WS_A,
      usage: { status: "present", amount: 999, unit: "token" },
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
    await expect(service.saveDraft("writing", { expectedRevision: view.revision, vendor: "deepseek", model: "not-a-model", secretAction: "replace", apiKey: KEYS.writing }))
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
    const { dir } = await open();
    const vault = await FeatureConfigVault.open({ path: join(dir, "fail.enc"), masterKey: randomBytes(32) });
    const usage = new FeatureUsageStore(join(dir, "fail-usage.json"));
    let mode: "fail" | "hang" = "fail";
    let probeCalls = 0;
    const flaky = await FeatureConfigService.open({
      vault, usage,
      probe: async (input) => {
        probeCalls += 1;
        if (mode === "fail") return { ok: false, message: `nope ${input.apiKey}`, usage: { status: "unknown" }, cost: { status: "pending" } };
        await new Promise((resolve) => setTimeout(resolve, 40));
        return { ok: true, usage: { status: "present", amount: 1, unit: "token" }, cost: { status: "unknown" } };
      },
    });
    let draft = await flaky.view();
    draft = await flaky.saveDraft("writing", { expectedRevision: draft.revision, vendor: "deepseek", model: "deepseek-v4-pro", secretAction: "replace", apiKey: KEYS.writing });
    const broken = await flaky.testDraft("writing", { expectedRevision: draft.revision, vendor: "deepseek", confirmCost: true });
    expect(broken.probe).toMatchObject({ ok: false, message: "测试没有通过，草稿已保留，可以重试。" });
    expect(JSON.stringify(broken)).not.toContain(KEYS.writing);
    expect(slot(broken.view, "writing", "deepseek").keyConfigured).toBe(true);
    await expect(flaky.enable("writing", { expectedRevision: broken.view.revision, vendor: "deepseek", testToken: "tt_not-a-real-token" }))
      .rejects.toMatchObject({ code: "FEATURE_TEST_REQUIRED" });
    mode = "hang";
    const passed = await flaky.testDraft("writing", { expectedRevision: broken.view.revision, vendor: "deepseek", confirmCost: true });
    const token = slot(passed.view, "writing", "deepseek").testToken!;
    const saved = await flaky.saveDraft("writing", { expectedRevision: passed.view.revision, vendor: "deepseek", model: "deepseek-v4-pro", secretAction: "replace", apiKey: "synthetic-writing-replaced-key-iii" });
    await expect(flaky.enable("writing", { expectedRevision: saved.revision, vendor: "deepseek", testToken: token }))
      .rejects.toMatchObject({ code: "FEATURE_TEST_REQUIRED" });
    const current = await flaky.view();
    const beforeParallel = probeCalls;
    const [left, right] = await Promise.all([
      flaky.testDraft("writing", { expectedRevision: current.revision, vendor: "deepseek", confirmCost: true }),
      flaky.testDraft("writing", { expectedRevision: current.revision, vendor: "deepseek", confirmCost: true }),
    ]);
    expect(left.probe?.ok).toBe(true);
    expect(right.probe?.ok).toBe(true);
    expect(probeCalls - beforeParallel).toBe(1);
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
    expect(card(view, "storyboard")).toMatchObject({ live: null, firstTime: true });
    expect(JSON.stringify(view)).not.toContain(KEYS.legacyWriting);
    // Presence checks during view() may ask every catalog vendor. readBinding still uses only the matching live slot.
    calls.length = 0;
    expect((await service.readBinding("writing"))?.secret).toBe(KEYS.legacyWriting);
    expect(await service.readBinding("storyboard")).toBeNull();
    expect(calls).toEqual(["writing:deepseek"]);
    expect(calls).not.toContain("writing:bailian");
  });

  it("refuses a real network probe when no mock is installed", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network"));
    const { service } = await open({ probe: networkRefusingFeatureProbe() });
    let view = await service.view();
    view = await service.saveDraft("writing", { expectedRevision: view.revision, vendor: "deepseek", model: "deepseek-flash", secretAction: "replace", apiKey: KEYS.writingDeepseek });
    const tested = await service.testDraft("writing", { expectedRevision: view.revision, vendor: "deepseek", confirmCost: true });
    expect(tested.probe?.ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(slot(tested.view, "writing", "deepseek").draftStatus).toBe("failed");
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
    view = await service.saveDraft("writing", { expectedRevision: view.revision, vendor: "deepseek", model: "deepseek-flash", secretAction: "replace", apiKey: KEYS.writingDeepseek });
    const failed = await service.testDraft("writing", { expectedRevision: view.revision, vendor: "deepseek", confirmCost: true });
    expect(slot(failed.view, "writing", "deepseek").draftStatus).toBe("failed");
    const again = await service.testDraft("writing", { expectedRevision: failed.view.revision, vendor: "deepseek", confirmCost: true });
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
      return { ok: true, message: "ok", usage: { status: "present", amount: 1, unit: "token" }, cost: { status: "unknown" } };
    } });
    await enable(service, "writing", "deepseek", "deepseek-v4-pro", KEYS.writing);
    const input = {
      feature: "writing" as const, workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1", taskId: "task-race",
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
    await enable(service, "writing", "deepseek", "deepseek-flash", KEYS.writingDeepseek);
    await service.submitProduction({
      feature: "writing", workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1", taskId: "locked-task",
      actorId: "creator", projectLabel: "作品", episodeLabel: "第 1 集", vendorRequestId: "vendor-request-lock-01",
    });
    const locked = await service.credentialForTask("writing", WS_A, "locked-task");
    expect(locked?.apiKey).toBe(KEYS.writingDeepseek);
    let view = await service.view();
    view = await service.saveDraft("writing", { expectedRevision: view.revision, vendor: "deepseek", model: "deepseek-v4-pro", secretAction: "replace", apiKey: KEYS.writing });
    const tested = await service.testDraft("writing", { expectedRevision: view.revision, vendor: "deepseek", confirmCost: true });
    const token = slot(tested.view, "writing", "deepseek").testToken;
    if (!token) throw new Error("missing token");
    await service.enable("writing", { expectedRevision: tested.view.revision, vendor: "deepseek", testToken: token });
    for (let index = 0; index < 45; index += 1) {
      const current = await service.view();
      await service.saveDraft("writing", {
        expectedRevision: current.revision, vendor: "deepseek", model: "deepseek-flash", secretAction: "replace",
        apiKey: `synthetic-rotated-writing-key-${String(index).padStart(2, "0")}-xxxx`,
      });
    }
    expect((await service.credentialForTask("writing", WS_A, "locked-task"))?.apiKey).toBe(KEYS.writingDeepseek);
  });

  it.each(["deepseek-v4-pro", "deepseek-flash"])("records and enables fresh DeepSeek %s probes after 100 legacy admin test receipts", async (model) => {
    const { service, seen, usage } = await open();
    const saved = await service.saveDraft("writing", {
      vendor: "deepseek", model, expectedRevision: 0, secretAction: "replace", apiKey: KEYS.writing,
    });
    const confirm = (expectedRevision: number) => service.testDraft("writing", { vendor: "deepseek", expectedRevision, confirmCost: true });
    const initial = await confirm(saved.revision);
    const [receipt] = (await usage.read()).records;
    const history = Array.from({ length: 100 }, (_, index) => ({
      ...receipt!, id: randomUUID(), vendorRequestId: `legacy-probe-${index}`,
      taskId: "admin-test:writing:bailian", attempt: index + 1,
    }));
    await usage.update((doc) => { doc.records = history; });

    const [next, duplicate] = await Promise.all([confirm(initial.view.revision), confirm(initial.view.revision)]);
    expect(duplicate).toEqual(next);
    expect(slot(next.view, "writing", "deepseek").draftStatus).toBe("passed");
    expect(seen).toHaveLength(2);
    const last = await confirm(next.view.revision);
    const testedSlot = slot(last.view, "writing", "deepseek");
    expect(testedSlot.draftStatus).toBe("passed");
    await service.enable("writing", { vendor: "deepseek", expectedRevision: last.view.revision, testToken: testedSlot.testToken! });
    expect(await service.readBinding("writing")).toMatchObject({ vendor: "deepseek", model });
    const binding = writingFeatureBinding(service, WS_A);
    const lock = (await binding.service.featureWritingLock!())!;
    expect(lock).toMatchObject({ providerKey: "deepseek", model, providerAdapter: "deepseek.ai-sdk.v1" });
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
    const draft = { vendor: "deepseek", model: "deepseek-v4-pro", secretAction: "replace" } as const;
    const saved = await service.saveDraft("writing", { ...draft, expectedRevision: 0, apiKey: KEYS.writing });
    const pending = service.testDraft("writing", { expectedRevision: saved.revision, vendor: "deepseek", confirmCost: true });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
    const edited = await service.saveDraft("writing", { ...draft, expectedRevision: (await service.view()).revision, apiKey: "sk-fake-new-payg" });
    finish({ ok: true });
    await expect(pending).rejects.toMatchObject({ code: "FEATURE_TEST_STALE" });
    expect(await service.view()).toEqual(edited);
    expect(slot(edited, "writing", "deepseek")).toMatchObject({ draftStatus: "saved", testToken: null });
    expect((await usage.read()).records).toMatchObject([{ kind: "admin_test", model: "deepseek-v4-pro", result: "succeeded" }]);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("rechecks writing storage before activation and rollback, preserving live version and test receipt on rejection", async () => {
    let ready = false;
    const { service, seen } = await open({ policy: { ffApiWritingStorageReady: async () => ready } });
    await enable(service, "writing", "deepseek", "deepseek-flash", KEYS.writingDeepseek);
    await service.ffApi.save({ expectedRevision: 0, apiKey: KEYS.writing, secretAction: "replace" });
    await service.ffApi.sync(1);
    const saved = await service.saveDraft("writing", {
      vendor: "ff-api", model: "team/Writer-v2", expectedRevision: (await service.view()).revision, secretAction: "bind_vendor",
    });
    const tested = await service.testDraft("writing", { vendor: "ff-api", expectedRevision: saved.revision, confirmCost: true });
    const draft = slot(tested.view, "writing", "ff-api");
    const blocked = { code: "FEATURE_WRITING_STORAGE_UNAVAILABLE", message: "编剧存储尚未就绪，请联系运维" };
    expect(draft).toMatchObject({ draftStatus: "passed", enableBlockReason: blocked.message });
    const enableFfApi = () => service.enable("writing", { vendor: "ff-api", expectedRevision: tested.view.revision, testToken: draft.testToken! });
    await expect(enableFfApi()).rejects.toMatchObject(blocked);
    expect(await service.view()).toEqual(tested.view);
    ready = true;
    expect(slot(await service.view(), "writing", "ff-api").enableBlockReason).toBeUndefined();
    await enableFfApi();
    expect(await service.readBinding("writing")).toMatchObject({ vendor: "ff-api", model: "team/Writer-v2" });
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
    await enable(service, "writing", "ff-api", "team/Writer-v2", KEYS.writing);
    const view = await service.view();
    expect(view.features.find((item) => item.feature === "writing")?.live).toMatchObject({ vendor: "ff-api", model: "team/Writer-v2" });
    expect(slot(view, "writing", "ff-api").draftStatus).toBe("passed");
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

  it("blocks retired direct providers even when allowed by older configuration", async () => {
    const { service } = await open({ policy: { writingAllowlist: async () => ["other-model"] } });
    const view = await service.view();
    await expect(service.saveDraft("writing", {
      expectedRevision: 0, vendor: "bailian", model: "qwen-plus", secretAction: "replace", apiKey: KEYS.writing,
    })).rejects.toMatchObject({ code: "FEATURE_VENDOR_UNCONNECTED" });
    await expect(service.saveDraft("writing", {
      expectedRevision: view.revision, vendor: "openai", model: "gpt-6-astra", secretAction: "replace", apiKey: KEYS.writing,
    })).rejects.toMatchObject({ code: "FEATURE_VENDOR_UNCONNECTED" });
    // Official DeepSeek catalog models stay selectable even if the older allowlist is stale.
    const deepseek = await service.saveDraft("writing", {
      expectedRevision: view.revision, vendor: "deepseek", model: "deepseek-flash", secretAction: "replace", apiKey: KEYS.writingDeepseek,
    });
    expect(slot(deepseek, "writing", "deepseek").model).toBe("deepseek-flash");
  });

  it("keeps a missing FF secret unavailable instead of returning a null writing lock", async () => {
    const { service, vault } = await open();
    await enable(service, "writing", "ff-api", "team/Writer-v2", KEYS.writing);
    const doc = await vault.read();
    delete doc.credentials[doc.features.writing.live!.credentialRef];
    vi.spyOn(vault, "read").mockResolvedValueOnce(doc);
    expect(await writingFeatureBinding(service, WS_A).service.featureWritingLock!()).toMatchObject({
      providerKey: "ff-api", modelUnavailable: true, apiKey: "",
    });
  });

  it("rolls the live version back without changing a locked credential", async () => {
    const { service } = await open();
    await enable(service, "writing", "deepseek", "deepseek-flash", KEYS.writingDeepseek);
    await service.submitProduction({
      feature: "writing", workspaceId: WS_A, projectId: "work-1", episodeId: "ep-1", taskId: "writing-lock",
      actorId: "creator", projectLabel: "作品", episodeLabel: "第 1 集", vendorRequestId: "vendor-request-write-01",
    });
    const enabled = await enable(service, "writing", "ff-api", "team/Writer-v2", KEYS.writing);
    expect(card(enabled, "writing").canRollback).toBe(true);
    expect((await service.readBinding("writing"))?.model).toBe("team/Writer-v2");
    expect((await service.credentialForTask("writing", WS_A, "writing-lock"))?.apiKey).toBe(KEYS.writingDeepseek);
    const binding = writingFeatureBinding(service, WS_A);
    const lock = (await binding.service.featureWritingLock!())!;
    expect(lock).toMatchObject({ providerKey: "ff-api", providerAdapter: FF_API_WRITING_ADAPTER, model: "team/Writer-v2" });
    const run = { id: randomUUID(), providerKey: lock.providerKey, model: lock.model };
    await binding.service.featureWritingCommit!({
      runId: run.id, projectId: "work-1", model: lock.model,
      providerKey: lock.providerKey, configVersion: lock.configVersion, credentialRef: lock.credentialRef!,
    });
    const rolled = await service.rollback("writing", { expectedRevision: enabled.revision });
    expect((await service.readBinding("writing"))?.model).toBe("deepseek-flash");
    expect((await service.readBinding("writing"))?.secret).toBe(KEYS.writingDeepseek);
    expect(card(rolled, "writing").canRollback).toBe(false);
    expect((await binding.service.featureWritingLock!())?.providerKey).toBe("deepseek");
    expect(await binding.engine.featureCredential!(run)).toEqual({
      apiKey: KEYS.writing, models: ["team/Writer-v2"], url: FF_API_BASE_URL + "/chat/completions",
    });
    expect(await binding.engine.featureCredential!({ ...run, providerKey: "deepseek" })).toBeNull();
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
    expect(card(view, "writing").live).toBeNull();
    expect(JSON.stringify(view)).not.toContain(KEYS.legacyWriting);
    view = await service.saveDraft("writing", {
      expectedRevision: view.revision, vendor: "deepseek", model: "deepseek-v4-pro", secretAction: "bind_vendor",
    });
    expect(slot(view, "writing", "deepseek")).toMatchObject({
      keyConfigured: true, model: "deepseek-v4-pro", draftStatus: "saved", vendorKeyConfigured: true,
    });
    expect(card(view, "writing").live).toBeNull();
    expect(await service.readBinding("writing")).toBeNull();
    const tested = await service.testDraft("writing", { expectedRevision: view.revision, vendor: "deepseek", confirmCost: true });
    expect(tested.probe?.ok).toBe(true);
    expect(card(tested.view, "writing").live).toBeNull();
    const enabled = await service.enable("writing", {
      expectedRevision: tested.view.revision, vendor: "deepseek", testToken: slot(tested.view, "writing", "deepseek").testToken!,
    });
    const binding = await service.readBinding("writing");
    expect(binding).toMatchObject({ vendor: "deepseek", model: "deepseek-v4-pro", secret: KEYS.legacyWriting, source: "enabled" });
    expect(JSON.stringify(enabled)).not.toContain(KEYS.legacyWriting);
    await expect(service.saveDraft("writing", {
      expectedRevision: enabled.revision, vendor: "openai", model: "gpt-6-astra", secretAction: "bind_vendor",
    })).rejects.toMatchObject({ code: "FEATURE_VENDOR_UNCONNECTED" });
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
