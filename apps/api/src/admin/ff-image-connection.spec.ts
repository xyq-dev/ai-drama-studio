import { randomBytes } from "node:crypto";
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
  const prices: Record<string, string> = { [image.id]: "0.15000009" };
  const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ data: directory }));
  const probe = vi.fn<FeatureProbe>(async () => ({ ok: true }));
  const usage = new FeatureUsageStore(join(dir, "usage.json"));
  const reopen = async () => FeatureConfigService.open({
    vault: await FeatureConfigVault.open({ path, masterKey }), usage, directoryFetch: fetchMock, probe,
    policy: { ffImagePricesCny: prices },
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
  const test = (view: FeatureConfigView, vendor: FfImageChannel = privateChannel) =>
    service.testDraft("storyboard", { vendor, expectedRevision: view.revision, confirmCost: true });
  const enable = (view: FeatureConfigView, vendor: FfImageChannel = privateChannel) =>
    service.enable("storyboard", { vendor, expectedRevision: view.revision, testToken: slot(view, vendor).testToken! });
  return { service, probe, fetchMock, usage, prices, path, saveImage, draft, test, enable, reopen };
}

describe("FF API image feature configuration", () => {
  it("binds a read-only connection check to the exact key, revision and channel for at most five minutes", async () => {
    const { service, fetchMock, probe, path } = await setup();
    const channel = service.ffApiImage;
    await expect(channel.save(input())).rejects.toMatchObject({ status: 409 });
    const checked = await channel.check(input());
    expect(checked).toMatchObject({ status: "listed", models: [
      { id: image.id, capability: "image", imagePriceCny: "0.15000009" }, { id: "no-price", capability: "image" },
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

  it("revokes a withdrawn same-key model and a changed price without touching other keys or resubmitting", async () => {
    const { service, prices, fetchMock, probe, saveImage, draft, test, enable } = await setup();
    await saveImage();
    const tested = await test(await draft());
    prices[image.id] = "0.25";
    await expect(enable(tested.view)).rejects.toMatchObject({ code: "FEATURE_TEST_STALE" });
    expect(slot(await service.view()).testToken).toBeNull();
    const fresh = await test(await draft());
    await enable(fresh.view);
    prices[image.id] = "0.30";
    expect(await service.readBinding("storyboard")).toMatchObject({ secret: "", modelUnavailable: true });
    prices[image.id] = "0.25";
    const pinned = await service.readBinding("storyboard");
    expect(pinned).toMatchObject({ secret: imageKey });
    fetchMock.mockImplementationOnce(async () => Response.json({ data: [] }));
    await service.ffApiImage.sync(1);
    expect(slot(await service.view()).testToken).toBeNull();
    expect(await service.readBinding("storyboard")).toMatchObject({ secret: "", modelUnavailable: true });
    await service.ffApiImage.sync(2);
    expect(await service.readBinding("storyboard")).toEqual(pinned);
    await saveImage(nextKey, 3);
    expect(await service.readBinding("storyboard")).toEqual(pinned);
    expect(slot(await service.view())).toMatchObject({ keyConfigured: false, vendorKeyChanged: true, testToken: null });
    expect(probe).toHaveBeenCalledTimes(2);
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
