import { describe, expect, it } from "vitest";
import { adminProviderKeySchema, adminVendorKeySchema } from "./admin-models";
import {
  featureCapability, featureChoiceBlock, featureDraftSaveSchema, featureModelLabel, featureWritingAdapter,
  storyboardProviderForVendor, writingProviderForVendor,
} from "./feature-config";
import {
  FF_API_WRITING_ADAPTER, FF_API_BASE_URL, FF_API_WRITING_PROVIDER_KEY as vendor,
  ffApiConnectionSaveSchema, ffApiSyncSchema,
} from "./ff-api";
import { sdkWritingKind, storedTitleWritingProviderLabel, titleWritingStartSchema } from "./title-writing";
import { WRITING_MODEL_CHANNELS, writingModelOptions } from "./writing-model-catalog";

describe("FF API channel", () => {
  const newCredential = { expectedRevision: 1, secretAction: "replace", apiKey: "sample-only" } as const;

  it("keeps the service URL fixed and accepts a credential only on the dedicated channel", () => {
    expect(WRITING_MODEL_CHANNELS[vendor].endpoint).toBe(FF_API_BASE_URL);
    expect(FF_API_BASE_URL).toBe("https://api.playhubs.cn/v1");
    expect(ffApiConnectionSaveSchema.safeParse(newCredential).success).toBe(true);
    expect(ffApiConnectionSaveSchema.safeParse({ expectedRevision: 1, secretAction: "clear" }).success).toBe(true);
    for (const input of [
      { ...newCredential, baseUrl: "https://example.org/v1" },
      { ...newCredential, apiKey: "no spaces" },
      { ...newCredential, apiKey: "sample\nonly" },
      { ...newCredential, apiKey: "a".repeat(513) },
      { ...newCredential, expectedRevision: undefined },
      { ...newCredential, secretAction: "clear" },
      { expectedRevision: 1, secretAction: "replace" },
    ]) expect(ffApiConnectionSaveSchema.safeParse(input).success).toBe(false);
    expect(ffApiSyncSchema.safeParse({ expectedRevision: 0 }).success).toBe(true);
    expect(ffApiSyncSchema.safeParse({ expectedRevision: 0, apiKey: newCredential.apiKey }).success).toBe(false);
    expect(ffApiSyncSchema.safeParse({ expectedRevision: 0, models: ["injected"] }).success).toBe(false);
    expect(featureDraftSaveSchema.safeParse({ ...newCredential, vendor, model: "text-model" }).success).toBe(false);
    expect(featureDraftSaveSchema.safeParse({ expectedRevision: 1, secretAction: "bind_vendor", vendor, model: "text-model" }).success).toBe(true);
    expect(adminProviderKeySchema.safeParse(vendor).success).toBe(false);
    expect(adminVendorKeySchema.safeParse(vendor).success).toBe(false);
  });

  it("preserves namespaced gateway model IDs without changing the direct-channel contract", () => {
    const model = "namespace/text-model";
    const draft = { expectedRevision: 1, secretAction: "bind_vendor", model };
    const start = { title: "雨夜", model };
    expect(featureDraftSaveSchema.safeParse({ ...draft, vendor }).success).toBe(true);
    expect(featureDraftSaveSchema.safeParse({ ...draft, vendor: "openai" }).success).toBe(false);
    expect(titleWritingStartSchema.safeParse({ ...start, providerKey: vendor }).success).toBe(true);
    expect(titleWritingStartSchema.safeParse({ ...start, providerKey: "openai" }).success).toBe(false);
    expect(titleWritingStartSchema.safeParse({ ...start, providerKey: vendor, providerAdapter: FF_API_WRITING_ADAPTER }).success).toBe(false);
  });

  it("offers exact IDs only from the latest FF API directory and never assumes the upstream model version", () => {
    const model = "deepseek-flash";
    const ids = [model, "text-model", "text-model", "a".repeat(129), " bad ", "bad\nmodel"];
    expect(featureCapability("writing", vendor)?.models).toEqual([]);
    expect(writingModelOptions(vendor, vendor, ids)).toEqual([
      { id: model, label: model }, { id: "text-model", label: "text-model" },
    ]);
    expect(writingModelOptions(vendor, "deepseek-direct", ids)).toEqual([]);
    expect(writingModelOptions(vendor, vendor)).toEqual([]);
    expect(writingModelOptions("deepseek", vendor, ids)).toEqual([]);
    expect(featureModelLabel(model, vendor)).toBe(model);
    expect(featureModelLabel(model, "deepseek")).not.toBe(model);
    const input = { feature: "writing", vendor, model } as const;
    expect(featureChoiceBlock(input).ok).toBe(false);
    for (const writingAllowlist of [null, [], ["text-model"]]) {
      expect(featureChoiceBlock({ ...input, writingAllowlist })).toMatchObject({ code: "FEATURE_MODEL_NOT_APPROVED" });
    }
    expect(featureChoiceBlock({ ...input, writingAllowlist: ids }).ok).toBe(true);
    expect(featureChoiceBlock({ ...input, writingAllowlist: ids, writingCallsRemaining: 0 })).toMatchObject({ code: "FEATURE_BUDGET_BLOCKED" });
  });

  it("supplies its own writing adapter and stays isolated from SDK and media channels", () => {
    expect(featureCapability("voice", vendor)).toBeNull();
    expect(featureChoiceBlock({ feature: "voice", vendor, model: "demo", writingAllowlist: ["demo"] })).toMatchObject({ code: "FEATURE_VENDOR_UNCONNECTED" });
    for (const channel of ["ff-api-image", "ff-api"]) {
      const input = { feature: "storyboard", vendor: channel, model: "demo", writingAllowlist: ["demo"] } as const;
      expect(featureCapability("storyboard", channel)?.models).toEqual([]);
      expect(featureChoiceBlock(input)).toMatchObject({ code: "FEATURE_MODEL_NOT_APPROVED" });
      expect(featureChoiceBlock({ ...input, imageAllowlist: ["demo"] })).toEqual({ ok: true });
      expect(featureDraftSaveSchema.safeParse({ expectedRevision: 0, vendor: channel, model: "demo", secretAction: "replace", apiKey: "example-key" }).success).toBe(false);
    }
    expect(featureCapability("writing", "ff-api-image")).toBeNull();
    expect(storyboardProviderForVendor(vendor)).toBeNull();
    expect(writingProviderForVendor(vendor)).toBe(vendor);
    expect(storedTitleWritingProviderLabel(vendor)).toBe("FF API");
    expect(featureWritingAdapter(vendor)).toBe(FF_API_WRITING_ADAPTER);
    expect(sdkWritingKind(vendor, FF_API_WRITING_ADAPTER)).toBeNull();
    for (const other of ["deepseek", "bailian", "openai", "qwen"]) {
      expect(sdkWritingKind(other, FF_API_WRITING_ADAPTER)).toBeNull();
      expect(sdkWritingKind(vendor, featureWritingAdapter(other))).toBeNull();
    }
  });
});
