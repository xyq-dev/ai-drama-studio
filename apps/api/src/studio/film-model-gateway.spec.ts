import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { FilmNotSentError, filmProductionStartSchema, type FilmExecutionRequest } from "@ai-drama/contracts";
import { filmLockConfiguration, filmMakeArtifact, filmNewCall, newFilmRun } from "@ai-drama/domain";
import type { FeatureConfigService } from "../admin/feature-config.service";
import { FilmModelGateway } from "./film-model-gateway";

const SECRET = "sk-fake-film-fixture-key-never-production-0123456789";
function harness() {
  const run = newFilmRun({ workspaceId: randomUUID(), projectId: randomUUID(), actorId: "fixture", ownerAccountId: null,
    input: filmProductionStartSchema.parse({ idea: "test", policy: { allowUnpricedCalls: true } }) });
  let enabled = true, version = "v1";
  const locks = new Map<string, { apiKey: string; vendor: string; model: string; versionId: string; credentialRef: string }>();
  const config = {
    readBinding: vi.fn(async () => ({ source: "enabled", vendor: "openai", model: version === "v1" ? "verified-model" : "new-model", configVersion: version, credentialRef: `credential-${version}`, secret: SECRET })),
    skillEnabled: vi.fn(async () => true),
    rememberLock: vi.fn(async (v: { taskId: string; vendor: string; model: string; versionId: string; credentialRef: string }) => { if (!locks.has(v.taskId)) locks.set(v.taskId, { ...v, apiKey: SECRET }); }),
    credentialForTask: vi.fn(async (_f: string, _ws: string, id: string) => locks.get(id) ?? null), recordExecution: vi.fn(async () => undefined),
  };
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ id: "resp-fixture", model: "verified-model", status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text: "{\"text\":\"observed\"}" }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }));
  const authorize = vi.fn(async () => undefined);
  const gateway = new FilmModelGateway({ workspaceId: run.workspaceId, config: config as unknown as FeatureConfigService, enabled: () => enabled,
    visionModels: ["openai:verified-model"], authorizeOperation: authorize, fetchImpl });
  const freeze = async () => {
    const snapshot = await gateway.freeze(run);
    const artifact = filmMakeArtifact(run, "synopsis", { key: "configuration", kind: "configuration",
      content: { models: snapshot, media: {}, skillVersion: run.skillVersion, videoMode: "external-upload" }, dependencies: [],
      validation: { status: "passed", checks: [{ code: "FROZEN", passed: true, message: "server versions frozen" }] } }, new Date().toISOString());
    run.artifacts.push(artifact); filmLockConfiguration(run, artifact.id, new Date().toISOString()); return snapshot;
  };
  const context = (): FilmExecutionRequest => {
    const operation = { operationKey: "vision:shot-1", kind: "vision" as const }, call = filmNewCall(run, "cinedance", operation, new Date().toISOString());
    return { run, stage: "cinedance", artifacts: run.artifacts, instruction: null, operation, call };
  };
  return { gateway, run, config, freeze, context, fetchImpl, authorize, disable: () => { enabled = false; }, rotate: () => { version = "v2"; } };
}
const input = { system: "Inspect actual image and return json", user: "Describe the frame", schemaName: "image_audit", jsonSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false }, maxOutputTokens: 1000,
  images: [{ mimeType: "image/png" as const, base64: Buffer.from("verified fixture bytes").toString("base64") }] };
describe("film server model gateway", () => {
  it.each(["qwen-plus", "qwen4-max", "qwen3.6-flash"])("accepts %s for text without granting visual capability", async (model) => {
    const h = harness();
    const binding = { source: "enabled", vendor: "bailian", model, configVersion: "v1", credentialRef: "credential-v1", secret: SECRET };
    h.config.readBinding.mockResolvedValue(binding);
    expect(await h.gateway.ready()).toMatchObject({ ready: false, blockers: [{ code: "FILM_VISION_UNVERIFIED" }] });
    await expect(h.freeze()).rejects.toBeInstanceOf(FilmNotSentError);
    for (const patch of [{ model: "qwen4-max-preview" }, { secret: "sk-sp-plan-key" }]) {
      h.config.readBinding.mockResolvedValue({ ...binding, ...patch });
      expect((await h.gateway.ready()).blockers).toContainEqual(expect.objectContaining({ code: "FILM_TEXT_MODEL_UNAVAILABLE" }));
    }
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it("freezes non-secret versions and retains them across administrator rotation", async () => {
    const h = harness(), snapshot = await h.freeze(); expect(JSON.stringify(snapshot)).not.toContain(SECRET); h.rotate();
    expect((await h.gateway.send(h.context(), input, "vision")).outcome).toBe("answered");
    const body = JSON.parse(String(h.fetchImpl.mock.calls[0]![1]!.body)); expect(body.model).toBe("verified-model");
    expect(body.input[0].content[1].image_url).toBe(`data:image/png;base64,${input.images[0]!.base64}`);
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
