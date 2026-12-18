import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { FF_API_BASE_URL, FilmNotSentError, filmProductionStartSchema, type FilmExecutionRequest } from "@ai-drama/contracts";
import { filmLockConfiguration, filmMakeArtifact, filmNewCall, newFilmRun } from "@ai-drama/domain";
import { filmSha256 } from "@ai-drama/providers";
import type { FeatureConfigService } from "../admin/feature-config.service";
import { FilmModelGateway } from "./film-model-gateway";

const SECRET = "sk-fake-film-fixture-key-never-production-0123456789";
function harness(auto = false, prices?: { text: string; vision: string }, visionModels = ["ff-api:verified-model"]) {
  const run = newFilmRun({ workspaceId: randomUUID(), projectId: randomUUID(), actorId: "fixture", ownerAccountId: null,
    input: filmProductionStartSchema.parse({ idea: "test", policy: auto
      ? { autoVideo: true, autoConfigVersion: "offline", maximumAmount: "30" } : { allowUnpricedCalls: true } }) });
  let enabled = true, version = "v1";
  const locks = new Map<string, { apiKey: string; vendor: string; model: string; versionId: string; credentialRef: string }>();
  const config = {
    readBinding: vi.fn(async () => ({ source: "enabled", vendor: "ff-api", model: version === "v1" ? "verified-model" : "new-model", configVersion: version, credentialRef: `credential-${version}`, secret: SECRET })),
    skillEnabled: vi.fn(async () => true),
    rememberLock: vi.fn(async (v: { taskId: string; vendor: string; model: string; versionId: string; credentialRef: string }) => { if (!locks.has(v.taskId)) locks.set(v.taskId, { ...v, apiKey: SECRET }); }),
    credentialForTask: vi.fn(async (_f: string, _ws: string, id: string) => locks.get(id) ?? null),
    recordExecution: vi.fn<FeatureConfigService["recordExecution"]>(async () => undefined),
  };
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ id: "resp-fixture", model: "verified-model", status: "completed",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: '{"text":"observed"}' } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  const authorize = vi.fn(async () => undefined);
  const gateway = new FilmModelGateway({ workspaceId: run.workspaceId, config: config as unknown as FeatureConfigService, enabled: () => enabled,
    prices, visionModels, authorizeOperation: authorize, fetchImpl });
  const freeze = async () => {
    const snapshot = await gateway.freeze(run);
    const artifact = filmMakeArtifact(run, "synopsis", { key: "configuration", kind: "configuration",
      content: { models: snapshot, media: {}, skillVersion: run.skillVersion, videoMode: auto ? "automatic" : "external-upload" }, dependencies: [],
      validation: { status: "passed", checks: [{ code: "FROZEN", passed: true, message: "server versions frozen" }] } }, new Date().toISOString());
    run.artifacts.push(artifact); filmLockConfiguration(run, artifact.id, new Date().toISOString()); return snapshot;
  };
  const context = (): FilmExecutionRequest => {
    const operation = { operationKey: "vision:shot-1", kind: "vision" as const }, call = filmNewCall(run, "cinedance", operation, new Date().toISOString());
    return { run, stage: "cinedance", artifacts: run.artifacts, instruction: null, operation, call };
  };
  const reserved = async (kind: "text" | "vision"): Promise<FilmExecutionRequest> => {
    const stage = kind === "vision" ? "cinedance" : "synopsis";
    const sources = [run.artifacts.find(a => a.key === "configuration")!];
    if (kind === "vision") {
      const bytes = Buffer.from(input.images[0]!.base64, "base64");
      const frame = filmMakeArtifact(run, "cinedance", { key: "frame:shot-1", kind: "frame", content: { shotId: "shot-1",
        object: { mimeType: "image/png", objectKey: "fixture", byteSize: bytes.length, checksumSha256: filmSha256(bytes) } },
        validation: { status: "passed", checks: [{ code: "FRAME", passed: true, message: "fixture" }] } }, run.createdAt);
      frame.current = true; frame.acceptance = "policy_accepted"; run.artifacts.push(frame); sources.push(frame);
    }
    const operation = { ...await gateway.quote(run, kind), kind, operationKey: kind === "vision" ? "vision:shot-1" : "synopsis",
      metadata: kind === "vision" ? { shotId: "shot-1" } : {}, dependencies: sources.map(a => ({ artifactId: a.id, contentHash: a.contentHash })) };
    const call = filmNewCall(run, stage, operation, run.createdAt);
    call.state = "submitted"; run.calls.push(call);
    return { run, stage, artifacts: run.artifacts, instruction: null, operation, call };
  };
  return { gateway, run, config, freeze, context, reserved, fetchImpl, authorize, disable: () => { enabled = false; }, rotate: () => { version = "v2"; } };
}
const input = { system: "Inspect actual image and return json", user: "Describe the frame", schemaName: "image_audit", jsonSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false }, maxOutputTokens: 1000,
  images: [{ mimeType: "image/png" as const, base64: Buffer.from("verified fixture bytes").toString("base64") }] };
describe("film server model gateway", () => {
  it.each(["openai","anthropic","bailian"])("refuses removed %s bindings before authorization", async (vendor) => {
    const h = harness();
    h.config.readBinding.mockResolvedValue({ source: "enabled", vendor, model: "verified-model", configVersion: "v1", credentialRef: "old", secret: SECRET });
    expect((await h.gateway.ready()).blockers).toContainEqual(expect.objectContaining({ code: "FILM_TEXT_MODEL_UNAVAILABLE" }));
    await expect(h.freeze()).rejects.toBeInstanceOf(FilmNotSentError);
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it("freezes non-secret versions and retains them across administrator rotation", async () => {
    const h = harness(), snapshot = await h.freeze(); expect(JSON.stringify(snapshot)).not.toContain(SECRET); h.rotate();
    expect((await h.gateway.send(h.context(), input, "vision")).outcome).toBe("answered");
    const body = JSON.parse(String(h.fetchImpl.mock.calls[0]![1]!.body)); expect(body.model).toBe("verified-model");
    expect(body.messages[1].content[1].image_url.url).toBe(`data:image/png;base64,${input.images[0]!.base64}`);
    expect(h.authorize).toHaveBeenCalledOnce(); expect(h.config.recordExecution.mock.calls[0]?.[0]).not.toEqual(expect.objectContaining({ apiKey: SECRET }));
  });
  it("classifies disabled permissions and missing image input as certainly unsent", async () => {
    const h = harness(); await h.freeze();
    await expect(h.gateway.send(h.context(), { ...input, images: [] }, "vision")).rejects.toBeInstanceOf(FilmNotSentError);
    h.disable(); await expect(h.gateway.send(h.context(), input, "vision")).rejects.toBeInstanceOf(FilmNotSentError);
    expect(h.fetchImpl).not.toHaveBeenCalled(); expect(h.authorize).not.toHaveBeenCalled();
  });
  it("keeps a network interruption unknown without resending and records unknown cost", async () => {
    const h = harness(); await h.freeze(); h.fetchImpl.mockRejectedValueOnce(new Error("connection lost"));
    const result = await h.gateway.send(h.context(), input, "vision");
    expect(result.outcome).toBe("unknown"); expect(h.fetchImpl).toHaveBeenCalledOnce();
    expect(h.config.recordExecution).toHaveBeenCalledWith(expect.objectContaining({ result: "unknown", cost: { status: "unknown" } }));
  });
});

describe("automatic episode model reservations", () => {
  const prices = { text: "0.11", vision: "0.31002001" };
  it("leaves the legacy workflow unpriced even when automatic generation has a fee schedule", async () => {
    const h = harness(false, prices);
    const snapshot = await h.freeze();
    expect(snapshot).not.toHaveProperty("prices");
    await expect(h.gateway.quote(h.run, "text")).resolves.toEqual({});
  });
  it("requires positive CNY ceilings for both calls before taking any lock", async () => {
    for (const invalid of [undefined, { ...prices, text: "0.00000000" }, { ...prices, text: "-4" },
      { ...prices, vision: "1e10" }, { ...prices, vision: "1.000000001" }]) {
      const h = harness(true, invalid);
      expect((await h.gateway.ready(true)).ready).toBe(false);
      await expect(h.freeze()).rejects.toMatchObject({ code: "FILM_PRICE_UNAVAILABLE" });
      expect(h.config.rememberLock).not.toHaveBeenCalled();
      expect(h.fetchImpl).not.toHaveBeenCalled();
    }
  });
  it("locks independent FF API model IDs and precise per-call ceilings without claiming actual cost", async () => {
    const h = harness(true, prices, ["ff-api:vision-model"]);
    const snapshot = await h.freeze();
    expect(snapshot).toMatchObject({ text: { model: "verified-model" }, vision: { model: "vision-model" },
      prices: { text: "0.11000000", vision: "0.31002001" } });
    expect(JSON.stringify(snapshot)).not.toContain(SECRET);
    const text = await h.reserved("text");
    expect(text.operation).toMatchObject({ maximumAmount: "0.11000000", currency: "CNY" });
    expect((await h.gateway.send(text, { ...input, images: undefined }, "text")).outcome).toBe("answered");
    const vision = await h.reserved("vision");
    expect(vision.operation).toMatchObject({ maximumAmount: "0.31002001", currency: "CNY" });
    h.fetchImpl.mockResolvedValueOnce(Response.json({ id: "response-2", model: "vision-model",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "{}" } }] }));
    expect((await h.gateway.send(vision, input, "vision")).outcome).toBe("answered");
    expect(h.fetchImpl.mock.calls.map(([url]) => url)).toEqual(Array(2).fill(FF_API_BASE_URL + "/chat/completions"));
    const payloads = h.fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(payloads[0]).toMatchObject({ model: "verified-model", response_format: { type: "json_object" }, stream: false });
    expect(payloads[0].messages[1].content).toBe(input.user);
    expect(payloads[1].model).toBe("vision-model");
    expect(payloads[1].messages[1].content[1].image_url.url).toBe("data:image/png;base64," + input.images[0]!.base64);
    expect(h.config.recordExecution.mock.calls.map(([entry]) => entry.cost?.status)).toEqual(["unknown", "unknown"]);
  });
  it("rejects changed prices, corrupted reservations and canceled tasks before authorization or dispatch", async () => {
    const mutable = { ...prices }, h = harness(true, mutable);
    await h.freeze();
    const context = await h.reserved("text"), text = { ...input, images: undefined };
    mutable.text = "1.50";
    await expect(h.gateway.quote(h.run, "text")).rejects.toMatchObject({ code: "FILM_MODEL_PRICE_CHANGED" });
    await expect(h.gateway.send(context, text, "text")).rejects.toMatchObject({ code: "FILM_MODEL_PRICE_CHANGED" });
    mutable.text = prices.text;
    await expect(h.gateway.send({ ...context, signal: AbortSignal.abort() }, text, "text")).rejects.toMatchObject({ code: "FILM_CANCELED_BEFORE_SEND" });
    context.call.maximumAmount = "0.01";
    await expect(h.gateway.send(context, text, "text")).rejects.toMatchObject({ code: "FILM_MODEL_QUOTE_MISMATCH" });
    expect(h.authorize).not.toHaveBeenCalled();
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });
  it("rejects unverified models and substituted image bytes before charging", async () => {
    const invalid = harness(true, prices, ["ff-api:invalid model"]);
    await expect(invalid.freeze()).rejects.toBeInstanceOf(FilmNotSentError);
    const h = harness(true, prices);
    await h.freeze();
    const context = await h.reserved("vision");
    const altered = { ...input, images: [{ mimeType: "image/png" as const, base64: Buffer.from("verified fixture other").toString("base64") }] };
    await expect(h.gateway.send(context, altered, "vision")).rejects.toMatchObject({ code: "FILM_VISION_UNVERIFIED" });
    await expect(h.gateway.send(context, input, "text")).rejects.toBeInstanceOf(FilmNotSentError);
    expect(h.authorize).not.toHaveBeenCalled();
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });
});
