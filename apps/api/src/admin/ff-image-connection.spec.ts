import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FeatureConfigView, FfImageChannel } from "@ai-drama/contracts";
import { FeatureConfigVault } from "./feature-config-vault";
import { FeatureConfigService, type FeatureProbe } from "./feature-config.service";
import { FeatureUsageStore } from "./feature-usage-store";

const imageKey = "synthetic-private-image-only";
const nextKey = "synthetic-replacement-image";
const sharedKey = "synthetic-general-purpose";
const privateChannel = "ff-api-image";
const shared = "ff-api";
const image = {
  id: "team/image-v2", api_type: "image", endpoint: "/v1/images/generations", billing_unit: "image",
  size: "1024x1536", quality: "max", output_format: "png",
};
const directory = [{ id: "writer" }, image, { ...image, id: "wrong-size", size: "1024x1024" },
  { ...image, id: "wrong-format", output_format: "jpeg" }, { ...image, id: "audio", api_type: "audio" },
  { ...image, id: "bad-unit", billing_unit: "second" }, { ...image, id: "no-price" },
  { ...image, id: "bad-endpoint", endpoint: "https://other.test/image" }];
const input = (apiKey = imageKey, expectedRevision = 0) => ({ secretAction: "replace" as const, apiKey, expectedRevision });
const slot = (view: FeatureConfigView, vendor: FfImageChannel = privateChannel) =>
  view.features.find((row) => row.feature === "storyboard")!.slots.find((s) => s.vendor === vendor)!;
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "ff-image-channel-"));
  dirs.push(dir);
  await chmod(dir, 0o700);
  const path = join(dir, "feature-config.enc"), masterKey = randomBytes(32);
  const pricing = { currency: "CNY", unit: "image", unit_price: "1.5", version: 4 };
  const fetchMock = vi.fn<typeof fetch>(async () => Response.json({
    data: directory.map((row) => row.id === image.id ? { ...row, pricing } : row),
  }));
  const probe = vi.fn<FeatureProbe>(async () => ({ ok: true }));
  const usage = new FeatureUsageStore(join(dir, "usage.json"));
  const reopen = async () => FeatureConfigService.open({
    vault: await FeatureConfigVault.open({ path, masterKey }), usage, directoryFetch: fetchMock, probe,
  });
  const service = await reopen();
  const saveImage = async (secret = imageKey, revision = 0) => {
    const body = input(secret, revision);
    await service.ffApiImage.check(body);
    return service.ffApiImage.save({ ...body, requireCheck: true });
  };
  const draft = async (vendor: FfImageChannel = privateChannel, model = image.id) => service.saveDraft("storyboard", {
    vendor, model, expectedRevision: (await service.view()).revision, secretAction: "bind_vendor",
  });
  const test = (view: FeatureConfigView, vendor: FfImageChannel = privateChannel) => {
    const saved = slot(view, vendor);
    const quote = saved.models.find((entry) => entry.id === saved.model)?.pricing;
    return service.testDraft("storyboard", {
      vendor, expectedRevision: view.revision, confirmCost: true,
      ...(quote?.unit === "image" && { imagePriceCny: quote.unit_price, imagePriceVersion: quote.version }),
    });
  };
  const enable = (view: FeatureConfigView, vendor: FfImageChannel = privateChannel) =>
    service.enable("storyboard", { vendor, expectedRevision: view.revision, testToken: slot(view, vendor).testToken! });
  return { service, probe, fetchMock, usage, pricing, path, saveImage, draft, test, enable, reopen,
    vault: await FeatureConfigVault.open({ path, masterKey }) };
}

describe("FF API image feature configuration", () => {
  it("binds a read-only connection check to the exact key, revision and channel for at most five minutes", async () => {
    const { service, fetchMock, probe, path } = await setup();
    const channel = service.ffApiImage;
    await expect(channel.save(input())).rejects.toMatchObject({ status: 409 });
    const checked = await channel.check(input());
    expect(checked).toMatchObject({ status: "listed", models: [
      { id: image.id, capability: "image", imagePriceCny: "1.5" }, { id: "no-price", capability: "image" },
    ] });
    expect(await channel.view()).toMatchObject({ keyConfigured: false, status: "not_synced" });
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(channel.save(input(nextKey))).rejects.toMatchObject({ status: 409 });
    await expect(service.ffApi.save({ ...input(), requireCheck: true })).rejects.toMatchObject({ status: 409 });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 301_000);
    await expect(channel.save(input())).rejects.toMatchObject({ status: 409 });
    clock.mockRestore();
    expect(probe).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("https://api.playhubs.cn/v1/models", expect.objectContaining({
      method: "GET", redirect: "error", headers: expect.objectContaining({ authorization: "Bearer " + imageKey }),
    }));
    expect(JSON.stringify(checked)).not.toContain(imageKey);
  });

  it("discards a failed check, rejected candidate, or ambiguous catalog without displacing the configured key", async () => {
    const { service, fetchMock, saveImage } = await setup();
    const saved = await saveImage();
    const channel = service.ffApiImage;
    await channel.check(input(nextKey, 1));
    fetchMock.mockImplementationOnce(async () => Response.json({ error: nextKey }, { status: 403 }));
    expect(await channel.check(input(nextKey, 1))).toMatchObject({ status: "failed", models: [] });
    await expect(channel.save(input(nextKey, 1))).rejects.toMatchObject({ status: 409 });
    fetchMock.mockImplementationOnce(async () => Response.json({ data: [image, { id: image.id }] }));
    expect(await channel.check(input(nextKey, 1))).toMatchObject({ status: "failed", models: [] });
    expect(await channel.view()).toEqual(saved);
    await expect(channel.check(input(nextKey))).rejects.toMatchObject({ status: 409 });
  });

  it("never mixes chat, unsupported formats or credentials; explicitly switches to the shared channel after testing", async () => {
    const { service, probe, path, usage, saveImage, draft, test, enable, reopen } = await setup();
    await saveImage();
    await service.ffApi.check(input(sharedKey));
    await service.ffApi.save({ ...input(sharedKey), requireCheck: true });
    const view = await service.view();
    expect(view.features[0]!.slots.find((s) => s.vendor === shared)?.models).toEqual([{ id: "writer", label: "writer" }]);
    for (const vendor of [shared, privateChannel] as const) {
      expect(slot(view, vendor).models.map((m) => m.id)).toEqual([image.id, "no-price"]);
      await expect(draft(vendor, "writer")).rejects.toMatchObject({ code: "FEATURE_MODEL_NOT_APPROVED" });
      await expect(draft(vendor, "wrong-format")).rejects.toMatchObject({ code: "FEATURE_MODEL_NOT_APPROVED" });
      await expect(test(await draft(vendor, "no-price"), vendor)).rejects.toMatchObject({ code: "FEATURE_PROBE_REFUSED" });
    }
    expect(probe).not.toHaveBeenCalled();
    const saved = await draft();
    await expect(service.testDraft("storyboard", { expectedRevision: saved.revision, vendor: privateChannel, confirmCost: false as never }))
      .rejects.toMatchObject({ code: "FEATURE_TEST_UNCONFIRMED" });
    const [tested, duplicate] = await Promise.all([test(saved), test(saved)]);
    expect(duplicate).toEqual(tested);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(await service.readBinding("storyboard")).toBeNull();
    await enable(tested.view);
    expect(await service.readBinding("storyboard")).toMatchObject({ vendor: privateChannel, secret: imageKey, model: image.id });
    const second = await test(await draft(shared), shared);
    expect(await service.readBinding("storyboard")).toMatchObject({ vendor: privateChannel, secret: imageKey });
    await enable(second.view, shared);
    expect(probe.mock.calls.map(([item]) => item.apiKey)).toEqual([imageKey, sharedKey]);
    const after = await reopen();
    expect(await after.readBinding("storyboard")).toMatchObject({ vendor: shared, secret: sharedKey, model: image.id });
    expect(await after.readBinding("writing")).toBeNull();
    const output = JSON.stringify([await after.view(), await usage.read(), (await readFile(path)).toString()]);
    expect(output).not.toContain(sharedKey);
    expect(output).not.toContain(imageKey);
  });

  it("refuses stale, changed or missing probe quotes before writing a test receipt or sending a paid request", async () => {
    const { service, pricing, fetchMock, probe, saveImage, draft, test, usage } = await setup();
    await saveImage();
    const saved = await draft();
    expect(slot(saved)).toMatchObject({ ffRevision: 1, ffStatus: "listed", ffSyncedAt: expect.any(String) });
    const body = { vendor: privateChannel, expectedRevision: saved.revision, confirmCost: true as const };
    for (const mismatch of [{}, { imagePriceCny: "0.2", imagePriceVersion: 4 }, { imagePriceCny: "1.5", imagePriceVersion: 3 }]) {
      await expect(service.testDraft("storyboard", { ...body, ...mismatch })).rejects.toMatchObject({ code: "FEATURE_IMAGE_PRICE_CHANGED" });
    }
    pricing.version++;
    await expect(test(saved)).rejects.toMatchObject({ code: "FEATURE_IMAGE_PRICE_CHANGED" });
    pricing.version--;
    pricing.unit_price = "2";
    await expect(test(saved)).rejects.toMatchObject({ code: "FEATURE_IMAGE_PRICE_CHANGED" });
    fetchMock.mockResolvedValueOnce(Response.json({ data: [image] }));
    await expect(test(saved)).rejects.toMatchObject({ code: "FEATURE_PROBE_REFUSED" });
    fetchMock.mockRejectedValueOnce(new Error("timeout"));
    await expect(test(saved)).rejects.toMatchObject({ code: "FEATURE_PROBE_REFUSED" });
    expect(await service.view()).toEqual(saved);
    expect((await usage.read()).records).toHaveLength(0);
    expect(probe).not.toHaveBeenCalled();
    await service.ffApiImage.sync(1);
    await test(await service.view());
    expect(probe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ imagePriceCny: "2", model: image.id }));
  });

  it("revalidates before enable and keeps an enabled model through repricing without a new paid probe", async () => {
    const { service, pricing, fetchMock, probe, saveImage, draft, test, enable } = await setup();
    await saveImage();
    const tested = await test(await draft());
    pricing.unit_price = "0.25";
    await expect(enable(tested.view)).rejects.toMatchObject({ code: "FEATURE_IMAGE_PRICE_CHANGED" });
    expect(await service.readBinding("storyboard")).toBeNull();
    await service.ffApiImage.sync(1);
    await enable(await service.view());
    pricing.version++;
    pricing.unit_price = "0.3";
    await service.ffApiImage.sync(2);
    expect(slot(await service.view())).toMatchObject({ isLive: true, draftStatus: "passed" });
    const pinned = await service.readBinding("storyboard");
    expect(pinned).toMatchObject({ secret: imageKey });
    fetchMock.mockImplementationOnce(async () => Response.json({ data: [] }));
    await service.ffApiImage.sync(3);
    expect(slot(await service.view()).testToken).toBeNull();
    expect(await service.readBinding("storyboard")).toMatchObject({ secret: "", modelUnavailable: true });
    await service.ffApiImage.sync(4);
    expect(await service.readBinding("storyboard")).toEqual(pinned);
    await saveImage(nextKey, 5);
    expect(await service.readBinding("storyboard")).toMatchObject({ secret: "", modelUnavailable: true });
    expect(slot(await service.view())).toMatchObject({ keyConfigured: false, vendorKeyChanged: true, testToken: null });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("checks the previous channel's current price before rollback without sending another paid probe", async () => {
    const { service, pricing, probe, saveImage, draft, test, enable } = await setup();
    await saveImage();
    await enable((await test(await draft())).view);
    await service.ffApi.save(input(sharedKey));
    const active = await enable((await test(await draft(shared), shared)).view, shared);
    pricing.version++;
    await expect(service.rollback("storyboard", { expectedRevision: active.revision }))
      .rejects.toMatchObject({ code: "FEATURE_IMAGE_PRICE_CHANGED" });
    expect(await service.readBinding("storyboard")).toMatchObject({ vendor: shared, secret: sharedKey });
    await service.ffApiImage.sync(1);
    await service.rollback("storyboard", { expectedRevision: (await service.view()).revision });
    expect(await service.readBinding("storyboard")).toMatchObject({ vendor: privateChannel, secret: imageKey });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("keeps an existing encrypted binding but discards the price implicit in its pre-sync fingerprint", async () => {
    const { saveImage, draft, test, enable, reopen, vault, pricing, probe } = await setup();
    await saveImage();
    const active = await enable((await test(await draft())).view);
    await vault.update(doc => {
      const live = doc.features.storyboard.live!;
      const old = createHash("sha256").update(["storyboard", live.vendor, live.model, live.credentialRef, "0.01"].join("\n")).digest("hex");
      live.fingerprint = old;
      doc.features.storyboard.slots[privateChannel]!.testedFingerprint = old;
      delete doc.ffApiImage!.pricing;
    }, active.revision);
    const restored = await reopen();
    expect(slot(await restored.view()).models[0]).not.toHaveProperty("imagePriceCny");
    expect(await restored.readBinding("storyboard")).toMatchObject({ model: image.id, secret: imageKey });
    expect(await restored.currentImageQuote(privateChannel, imageKey, image.id)).toEqual({
      unitPrice: pricing.unit_price, version: pricing.version,
    });
    await restored.ffApiImage.ensureFresh(1);
    expect(slot(await restored.view())).toMatchObject({ isLive: true, draftStatus: "passed", ffRevision: 2 });
    expect(probe).toHaveBeenCalledOnce();
  });

  it("exposes one pending draft, rejects concurrent rebinding and restores the identified result after a lost POST", async () => {
    const { service, saveImage, draft, probe, reopen, usage, test } = await setup();
    await saveImage();
    const saved = await draft();
    const id = slot(saved).imageDraftId;
    expect(id).toMatch(/^[a-f0-9]{32}$/);
    let finish!: () => void;
    const release = new Promise<void>(resolve => { finish = resolve; });
    const receipt = "8cdaaa35-318b-5056-939d-12c707d923ef";
    probe.mockImplementationOnce(async () => { await release; return { ok: true, providerRequestId: receipt }; });
    const started = vi.fn();
    const request = { expectedRevision: saved.revision, confirmCost: true as const, vendor: privateChannel,
      imagePriceCny: "1.5", imagePriceVersion: 4 };
    const running = service.testDraft("storyboard", request, started);
    await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));
    const pending = await (await reopen()).view();
    expect(slot(pending)).toMatchObject({ draftStatus: "testing", testToken: null, imageDraftId: id });
    expect(slot(started.mock.calls[0]![0])).toEqual(slot(pending));
    expect(JSON.stringify(pending)).not.toMatch(/probe_|fc_/);
    await expect(draft()).rejects.toMatchObject({ code: "FEATURE_IMAGE_RUNNING" });
    finish();
    await running;
    const restored = await (await reopen()).view();
    expect(slot(restored)).toMatchObject({ draftStatus: "passed", imageDraftId: id, testToken: expect.any(String) });
    await expect(test(restored)).rejects.toMatchObject({ code: "FEATURE_TEST_STALE" });
    expect((await usage.read()).records).toMatchObject([{ vendorRequestId: receipt, taskId: expect.stringMatching(/^probe_/) }]);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(slot(await draft()).imageDraftId).not.toEqual(id);
  });

  it("requires explicit review after an unknown result, including restart, draft saves and direct replays", async () => {
    const { service, saveImage, draft, test, probe, reopen } = await setup();
    await saveImage();
    const receipt = "8cdaaa35-318b-5056-939d-12c707d923ef";
    probe.mockResolvedValueOnce({ ok: false, outcome: "unknown", message: "费用待核实。", providerRequestId: receipt });
    await test(await draft());
    const view = await (await reopen()).view();
    expect(slot(view)).toMatchObject({ draftStatus: "unknown", failureMessage: expect.stringContaining(receipt), testToken: null });
    await expect(draft()).rejects.toMatchObject({ code: "FEATURE_IMAGE_REVIEW_REQUIRED" });
    await expect(test(view)).rejects.toMatchObject({ code: "FEATURE_IMAGE_REVIEW_REQUIRED" });
    const reviewed = await service.saveDraft("storyboard", { vendor: privateChannel, expectedRevision: view.revision,
      model: image.id, secretAction: "bind_vendor", reviewedPreviousImage: true });
    expect(slot(reviewed)).toMatchObject({ draftStatus: "saved", testToken: null });
    expect(slot(reviewed).imageDraftId).not.toEqual(slot(view).imageDraftId);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("keeps interrupted work gated after a restart and a receipt-store failure", async () => {
    const { service, saveImage, draft, vault, reopen, probe, usage, test } = await setup();
    await saveImage();
    const view = await draft();
    await vault.update(doc => {
      const saved = doc.features.storyboard.slots[privateChannel]!;
      saved.draftStatus = "testing";
      saved.updatedAt = new Date(Date.now() - 11 * 60_000).toISOString();
    }, view.revision);
    const after = await (await reopen()).view();
    expect(slot(after)).toMatchObject({ draftStatus: "unknown", testToken: null });
    await expect(draft()).rejects.toMatchObject({ code: "FEATURE_IMAGE_REVIEW_REQUIRED" });
    expect(probe).not.toHaveBeenCalled();
    const fresh = await service.saveDraft("storyboard", { vendor: privateChannel, expectedRevision: after.revision,
      model: image.id, secretAction: "bind_vendor", reviewedPreviousImage: true });
    vi.spyOn(usage, "update").mockRejectedValueOnce(new Error(imageKey));
    const lost = await test(fresh);
    expect(slot(lost.view)).toMatchObject({ draftStatus: "unknown", testToken: null, failureMessage: expect.stringContaining("保存失败") });
    expect(JSON.stringify(lost)).not.toContain(imageKey);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("rejects a late image receipt when its key is rotated during a paid probe", async () => {
    const { service, saveImage, draft, test, probe } = await setup();
    await saveImage();
    let start!: () => void, finish!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const done = new Promise<void>((resolve) => { finish = resolve; });
    probe.mockImplementationOnce(async () => { start(); await done; return { ok: true }; });
    const running = test(await draft());
    await started;
    await saveImage(nextKey, 1);
    finish();
    await expect(running).rejects.toMatchObject({ code: "FEATURE_TEST_STALE" });
    expect(slot(await service.view()).testToken).toBeNull();
    expect(await service.readBinding("storyboard")).toBeNull();
  });
});
