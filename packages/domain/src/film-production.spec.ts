import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { filmProductionStartSchema, type FilmArtifactDraft, type FilmProductionRun, type FilmSettings } from "@ai-drama/contracts";
import { filmAdoptArtifact, filmCompleteStage, filmCurrentArtifacts, filmHash, filmInheritArtifacts, filmLockConfiguration, filmMakeArtifact, filmNewCall, filmRecoverExpired, newFilmRun } from "./film-production";

const now = "2026-12-07T00:00:00.000Z";
const passed = { status: "passed" as const, checks: [{ code: "STRUCTURE", passed: true, message: "passed" }] };
function run(policy: Record<string, unknown> = {}) { return newFilmRun({ workspaceId: randomUUID(), projectId: randomUUID(), actorId: "creator", ownerAccountId: null,
  input: filmProductionStartSchema.parse({ idea: "雨夜便利店", policy: { allowUnpricedCalls: true, ...policy } }), now }); }
function add(r: FilmProductionRun, key: string, dependencies: FilmArtifactDraft["dependencies"] = [], accept = true, content = { body: key }) {
  const artifact = filmMakeArtifact(r, "cinedance", { key, kind: key.startsWith("frame") ? "frame" : "video_prompt", content, dependencies, validation: passed }, now);
  r.artifacts.push(artifact);
  if (accept) filmAdoptArtifact(r, artifact.id, r.artifacts.find((a) => a.key === key && a.current)?.id ?? null, "policy_accepted");
  return artifact;
}
const ref = (a: { id: string; contentHash: string }) => ({ artifactId: a.id, contentHash: a.contentHash });

describe("film production exact versions and authority", () => {
  it("keeps a new frame candidate from invalidating current prompt; adoption affects only actual dependencies", () => {
    const r = run(), image = add(r, "frame:a"), prompt = add(r, "prompt:a", [ref(image)]), independent = add(r, "frame:b");
    const candidate = add(r, "frame:a", [], false, { body: "new image" });
    expect(prompt.stale).toBe(false); expect(image.current).toBe(true);
    expect(filmAdoptArtifact(r, candidate.id, image.id, "policy_accepted")).toContain(prompt.id);
    expect(prompt.stale).toBe(true); expect(independent.current).toBe(true);
    expect(filmCurrentArtifacts(r).map((a) => a.id)).toEqual(expect.arrayContaining([candidate.id, independent.id]));
  });
  it("requires exact current hashes, validation evidence and adoption CAS", () => {
    const r = run(), image = add(r, "frame:a");
    expect(() => add(r, "prompt", [{ artifactId: image.id, contentHash: "0".repeat(64) }])).toThrow(/来源/);
    const candidate = add(r, "frame:a", [], false);
    expect(() => filmAdoptArtifact(r, candidate.id, null, "policy_accepted")).toThrow(/改变/);
    candidate.validation = { status: "passed", checks: [] };
    expect(() => filmAdoptArtifact(r, candidate.id, image.id, "policy_accepted")).toThrow(/检查/);
  });
  it("preserves an author's original bytes and does not claim human approval", () => {
    const original = "第一场\r\n  林：回来。\n\n";
    const r = newFilmRun({ workspaceId: randomUUID(), projectId: randomUUID(), actorId: "writer", ownerAccountId: null,
      input: filmProductionStartSchema.parse({ entry: "script", authorScript: original }), now });
    expect(r.artifacts[0]?.content.body).toBe(original); expect(r.artifacts[0]?.acceptance).toBe("policy_accepted");
    expect(r.artifacts[0]?.adoption?.mode).toBe("author-input");
    expect(() => filmMakeArtifact(r, "screenplay", { key: "screenplay:1", kind: "screenplay", content: { body: original.trim() }, validation: passed }, now)).toThrow(/原稿/);
    expect(r.stages.find((s) => s.key === "screenplay")?.state).toBe("pending");
  });
  it("allows an explicit revision of a generated screenplay after rework ends while protecting original and automatic paths", () => {
    const original = "第一场\r\n  林：回来。\n\n";
    const r = newFilmRun({ workspaceId: randomUUID(), projectId: randomUUID(), actorId: "writer", ownerAccountId: null,
      input: filmProductionStartSchema.parse({ entry: "script", authorScript: original }), now });
    const author = structuredClone(r.artifacts[0]!);
    r.rework = { expectedVersion: 1, stage: "screenplay", instruction: "改写对白", scope: { episodeNos: [1], sceneIds: [], shotIds: [] } };
    const first = filmMakeArtifact(r, "screenplay", { key: "screenplay:1", kind: "screenplay", source: "generated",
      content: { body: "林：请回来。" }, scope: r.rework.scope, dependencies: [ref(author)], validation: passed }, now);
    r.artifacts.push(first); filmAdoptArtifact(r, first.id, null, "policy_accepted"); r.rework = null;
    const draft: FilmArtifactDraft = { key: first.key, kind: first.kind, source: "generated", content: { body: "林：明天回来。" },
      scope: first.scope, dependencies: first.dependencies, validation: passed };
    expect(() => filmMakeArtifact(r, "screenplay", draft, now)).toThrow(/原稿/);
    const edited = filmMakeArtifact(r, "screenplay", draft, now, { manualRevisionOf: first.id });
    r.artifacts.push(edited); filmAdoptArtifact(r, edited.id, first.id, "human_approved");
    expect(edited.current).toBe(true); expect(r.artifacts.find(a => a.id === author.id)).toEqual(author);
    expect(() => filmMakeArtifact(r, "screenplay", draft, now, { manualRevisionOf: author.id })).toThrow(/原稿/);
    expect(() => filmMakeArtifact(r, "screenplay", { ...draft, source: "author" }, now, { manualRevisionOf: first.id })).toThrow(/原稿/);
    r.rework = { expectedVersion: 1, stage: "screenplay", instruction: "明确修订", scope: { episodeNos: [], sceneIds: [], shotIds: [] } };
    expect(() => filmMakeArtifact(r, "screenplay", { key: "author-script", kind: "author_script", content: { body: "changed" }, validation: passed }, now)).toThrow(/原稿/);
  });
  it("protects human adoption from an unrequested automatic overwrite and records actual human review separately", () => {
    const r = run(), old = add(r, "frame:a");
    filmAdoptArtifact(r, old.id, old.id, "human_approved", old.contentHash, "actual-reviewer", now);
    expect(old.humanApproval?.actorId).toBe("actual-reviewer"); expect(old.adoption?.mode).toBe("policy");
    const candidate = add(r, "frame:a", [], false, { body: "replacement" });
    expect(() => filmAdoptArtifact(r, candidate.id, old.id, "policy_accepted")).toThrow(/人工/);
  });
  it("inherits the exact dependency closure but not a partially selected stage as completed", () => {
    const old = run();
    function item(key: string, kind: string, dependencies: FilmArtifactDraft["dependencies"] = []) {
      const content = kind === "configuration" ? { models: {}, media: {}, skillVersion: old.skillVersion, videoMode: "external-upload" } : { body: key };
      const a = filmMakeArtifact(old, "screenplay", { key, kind, content, dependencies, validation: passed }, now);
      old.artifacts.push(a); if (kind === "configuration") filmLockConfiguration(old, a.id, now); else filmAdoptArtifact(old, a.id, null, "policy_accepted"); return a;
    }
    const config = item("configuration", "configuration"), frame = item("treatment:1", "treatment", [ref(config)]), prompt = item("screenplay:1", "screenplay", [ref(frame)]), other = item("screenplay:2", "screenplay");
    old.stages.find((s) => s.key === "screenplay")!.state = "complete";
    old.stages.find((s) => s.key === "screenplay")!.artifactIds = [config.id, frame.id, prompt.id, other.id];
    const successor = () => newFilmRun({ workspaceId: old.workspaceId, projectId: old.projectId, actorId: old.actorId, ownerAccountId: null, input: old.input, now });
    const next = successor(); filmInheritArtifacts(next, old, [ref(prompt)], now);
    expect(next.artifacts).toHaveLength(2); expect(next.artifacts.find((a) => a.key === prompt.key)?.contentHash).toBe(prompt.contentHash);
    expect(next.stages.find((s) => s.key === "screenplay")?.state).toBe("pending");
    expect(next.artifacts.find((a) => a.key === prompt.key)?.dependencies[0]?.artifactId).toBe(next.artifacts.find((a) => a.key === frame.key)?.id);
    expect(next.artifacts.some((a) => a.kind === "configuration")).toBe(false);
    expect(next.artifacts.find((a) => a.key === frame.key)?.dependencies).toEqual([]);
    expect(() => filmInheritArtifacts(successor(), old, [ref(config)], now)).toThrow(/配置/);
    const media = add(old, "frame:unsafe");
    expect(() => filmInheritArtifacts(successor(), old, [ref(media)], now)).toThrow(/媒体/);
  });
  it.each([[1, 2], [2, 1]])("refuses inherited coverage from %i to %i episodes before copying artifacts or completing stages", (sourceCount, successorCount) => {
    const base = run(), old = newFilmRun({ workspaceId: base.workspaceId, projectId: base.projectId, actorId: base.actorId, ownerAccountId: null,
      input: { ...base.input, settings: { ...base.input.settings, episodeCount: sourceCount } }, now });
    for (const stage of ["treatment", "screenplay", "assets", "acting"] as const) {
      const artifact = filmMakeArtifact(old, stage, { key: stage, kind: stage === "assets" ? "asset_catalog" : stage,
        content: { sourceEpisodeCount: sourceCount }, validation: passed }, now);
      old.artifacts.push(artifact); filmAdoptArtifact(old, artifact.id, null, "policy_accepted");
      const progress = old.stages.find(s => s.key === stage)!; progress.state = "complete"; progress.artifactIds = [artifact.id];
    }
    const next = newFilmRun({ workspaceId: old.workspaceId, projectId: old.projectId, actorId: old.actorId, ownerAccountId: null,
      input: { ...old.input, settings: { ...old.input.settings, episodeCount: successorCount } }, now });
    const before = structuredClone(next), sourceBefore = structuredClone(old);
    expect(() => filmInheritArtifacts(next, old, old.artifacts.map(ref), now)).toThrow(expect.objectContaining({ code: "FILM_SOURCE_SETTINGS_MISMATCH" }));
    expect(next).toEqual(before); expect(old).toEqual(sourceBefore);
  });
  it.each([
    ["episodeSeconds", 30], ["style", "水彩动画"], ["aspectRatio", "16:9"], ["language", "en-US"],
    ["maxCharacters", 9], ["maxScenes", 25], ["maxShots", 101], ["imageProvider", "different-image"],
    ["visionModel", "different-vision"], ["textModel", "different-text"],
  ] as const)("refuses changed inherited %s before copying even a partial source", (field, value) => {
    const old = run(), source = filmMakeArtifact(old, "synopsis", { key: "synopsis", kind: "synopsis", content: { body: "原概念" }, validation: passed }, now);
    old.artifacts.push(source); filmAdoptArtifact(old, source.id, null, "policy_accepted");
    const next = newFilmRun({ workspaceId: old.workspaceId, projectId: old.projectId, actorId: old.actorId, ownerAccountId: null,
      input: { ...old.input, settings: { ...old.input.settings, [field]: value } }, now });
    const before = structuredClone(next), sourceBefore = structuredClone(old);
    expect(() => filmInheritArtifacts(next, old, [ref(source)], now)).toThrow(expect.objectContaining({ code: "FILM_SOURCE_SETTINGS_MISMATCH" }));
    expect(next).toEqual(before); expect(old).toEqual(sourceBefore);
  });
  it.each([true, false])("refuses changing the source worldbuilding scope from %s", includeWorldbuilding => {
    const old = run({ includeWorldbuilding }), next = newFilmRun({ workspaceId: old.workspaceId, projectId: old.projectId, actorId: old.actorId, ownerAccountId: null,
      input: { ...old.input, policy: { ...old.input.policy, includeWorldbuilding: !includeWorldbuilding } }, now });
    const before = structuredClone(next);
    expect(() => filmInheritArtifacts(next, old, [], now)).toThrow(expect.objectContaining({ code: "FILM_SOURCE_SETTINGS_MISMATCH" }));
    expect(next).toEqual(before);
  });
  it("normalizes creative settings without rewriting source history and allows independent execution policies", () => {
    const old = run(), source = filmMakeArtifact(old, "synopsis", { key: "synopsis", kind: "synopsis", content: { body: "原概念" }, validation: passed }, now);
    old.artifacts.push(source); filmAdoptArtifact(old, source.id, null, "human_approved");
    const next = newFilmRun({ workspaceId: old.workspaceId, projectId: old.projectId, actorId: old.actorId, ownerAccountId: null,
      input: { ...old.input, policy: { ...old.input.policy, maxCalls: 20, maximumAmount: "1.50", currency: "USD", allowUnpricedCalls: false,
        maxRevisionRounds: 1, autoAccept: false, autoPostprocess: false, audioPolicy: "preserve-original", knowledgeEnabled: true, expertMethods: ["new-method"] } }, now });
    // A historical settings record with omitted defaults is equivalent to the normalized new input.
    old.input.settings = {} as FilmSettings;
    const sourceBefore = structuredClone(old), policy = structuredClone(next.input.policy);
    filmInheritArtifacts(next, old, [ref(source)], now);
    expect(next.artifacts[0]).toMatchObject({ contentHash: source.contentHash, source: "inherited", current: true, adoption: { mode: "inheritance" } });
    expect(next.input.policy).toEqual(policy); expect(next.input.settings.episodeSeconds).toBe(60); expect(old).toEqual(sourceBefore);
  });
  it("inherits immutable frame/asset images only within the owned project and with matching object checksum identity", () => {
    const old = run(), checksum = filmHash("immutable bytes");
    const successor = () => newFilmRun({ workspaceId: old.workspaceId, projectId: old.projectId, actorId: old.actorId, ownerAccountId: null, input: old.input, now });
    const object = { objectKey: `film-media/${old.workspaceId}/${old.projectId}/${old.id}/${randomUUID()}/${checksum}.png`, checksumSha256: checksum, byteSize: 100, mimeType: "image/png" };
    const addImage = (key: string, kind: "frame" | "asset_image", image = object) => {
      const a = filmMakeArtifact(old, "cinedance", { key, kind, content: { [kind === "frame" ? "shotId" : "assetId"]: key, object: image }, validation: passed }, now);
      old.artifacts.push(a); filmAdoptArtifact(old, a.id, null, "policy_accepted"); return a;
    };
    const frame = addImage("frame:shot1", "frame"), asset = addImage("asset_image:lin", "asset_image");
    const next = successor(); filmInheritArtifacts(next, old, [ref(frame), ref(asset)], now);
    expect(next.artifacts.map((a) => a.contentHash)).toEqual([frame.contentHash, asset.contentHash]);
    expect(next.artifacts[0]?.content.object).toEqual(object); expect(next.artifacts[0]?.runId).toBe(next.id);
    const crossProject = addImage("frame:foreign", "frame", { ...object, objectKey: object.objectKey.replace(old.projectId, randomUUID()) });
    expect(() => filmInheritArtifacts(successor(), old, [ref(crossProject)], now)).toThrow(/范围/);
    const checksumMismatch = addImage("frame:bad-hash", "frame", { ...object, checksumSha256: "0".repeat(64) });
    expect(() => filmInheritArtifacts(successor(), old, [ref(checksumMismatch)], now)).toThrow(/SHA-256/);
    expect(() => filmInheritArtifacts(run(), old, [ref(frame)], now)).toThrow(/当前作品/);
  });
  it("refuses global replacement while a shot scope is frozen", () => {
    const r = run(); r.rework = { expectedVersion: 1, stage: "cinedance", instruction: "改这一镜", scope: { episodeNos: [], sceneIds: [], shotIds: ["shot1"] } };
    expect(() => filmMakeArtifact(r, "cinedance", { key: "frame:a", kind: "frame", content: {}, scope: { episodeNos: [], sceneIds: [], shotIds: ["shot2"] }, validation: passed }, now)).toThrow(/范围/);
  });
  it("locks configuration as a run fact even in manual mode, without creative policy or human approval", () => {
    const r = run({ autoAccept: false });
    const a = filmMakeArtifact(r, "synopsis", { key: "configuration", kind: "configuration",
      content: { models: { text: "frozen" }, media: { image: "frozen" }, skillVersion: r.skillVersion, videoMode: "external-upload" }, validation: passed }, now);
    r.artifacts.push(a); filmLockConfiguration(r, a.id, now);
    expect(a.current).toBe(true); expect(a.acceptance).toBe("validated"); expect(a.adoption?.mode).toBe("configuration-lock");
    expect(filmCurrentArtifacts(r)).toContain(a); expect(a.humanApproval).toBeUndefined();
    expect(() => filmAdoptArtifact(r, a.id, a.id, "human_approved")).toThrow(/运行配置/);
    const forged = filmMakeArtifact(r, "synopsis", { key: "another", kind: "configuration", content: a.content, validation: passed }, now);
    r.artifacts.push(forged); expect(() => filmLockConfiguration(r, forged.id, now)).toThrow(/锁定/);
  });
  it("permits wider derived packaging only with exact dependencies; manual/primary changes remain confined", () => {
    const r = run(), source = add(r, "frame:a");
    r.rework = { expectedVersion: 1, stage: "cinedance", instruction: "改这一镜", scope: { episodeNos: [], sceneIds: [], shotIds: ["shot1"] } };
    const draft: FilmArtifactDraft = { key: "package:scene", kind: "video_package", content: {}, dependencies: [ref(source)], scope: { episodeNos: [1], sceneIds: ["scene1"], shotIds: ["shot1", "shot2"] }, validation: passed };
    expect(() => filmMakeArtifact(r, "cinedance", draft, now)).toThrow(/范围/);
    expect(filmMakeArtifact(r, "cinedance", draft, now, { derived: true }).scope.shotIds).toEqual(["shot1", "shot2"]);
    expect(() => filmMakeArtifact(r, "cinedance", { ...draft, dependencies: [] }, now, { derived: true })).toThrow(/来源/);
    expect(() => filmMakeArtifact(r, "cinedance", { ...draft, dependencies: [{ ...ref(source), contentHash: "0".repeat(64) }] }, now, { derived: true })).toThrow(/来源/);
  });
});
describe("film provider budget and recovery", () => {
  it("never treats unpriced calls as zero or lets unknown-price permission override a monetary cap", () => {
    const r = run({ maximumAmount: "1", allowUnpricedCalls: true });
    expect(() => filmNewCall(r, "synopsis", { operationKey: "write", kind: "text" }, now)).toThrow(/费用/);
    const call = filmNewCall(r, "synopsis", { operationKey: "write", kind: "text", maximumAmount: "0.7", currency: "CNY" }, now);
    r.calls.push(call);
    expect(() => filmNewCall(r, "characters", { operationKey: "next", kind: "text", maximumAmount: "0.4", currency: "CNY" }, now)).toThrow(/预算/);
    expect(() => filmNewCall(r, "characters", { operationKey: "next", kind: "text", maximumAmount: "0.1", currency: "USD" }, now)).toThrow(/币种/);
    const unpriced = filmNewCall(run(), "synopsis", { operationKey: "unpriced", kind: "text" }, now);
    expect(unpriced.maximumAmount).toBeNull(); expect(unpriced.currency).toBeNull();
  });
  it("reserves no supplier call for local packaging and local compose", () => {
    const r = run({ maxCalls: 1 }); r.callsUsed = 1;
    expect(filmNewCall(r, "cinedance", { operationKey: "package", kind: "local" }, now).kind).toBe("local");
    expect(filmNewCall(r, "postprocess", { operationKey: "render", kind: "compose" }, now).kind).toBe("compose");
    expect(() => filmNewCall(r, "cinedance", { operationKey: "image", kind: "image" }, now)).toThrow(/调用次数/);
  });
  it("fences expired sent requests as unknown instead of re-sending them", () => {
    const r = run(); r.state = "RUNNING"; r.leaseOwner = "old"; r.leaseUntil = "2026-12-06T23:59:00.000Z";
    const call = filmNewCall(r, "synopsis", { operationKey: "write", kind: "text" }, now); call.state = "submitted"; r.calls.push(call);
    expect(filmRecoverExpired(r, now)).toBe(true); expect(call.state).toBe("unknown"); expect(r.state).toBe("NEEDS_ATTENTION");
  });
  it("does not mark a delivery complete without an actual media object", () => {
    const r = run(); expect(() => filmCompleteStage(r, "postprocess")).toThrow(/成片/);
  });
  it("does not report a ready external-video package while an episode aggregate is missing", () => {
    const r = run(); for (const stage of r.stages) if (stage.state !== "skipped") stage.state = "complete";
    expect(() => filmCompleteStage(r, "cinedance")).toThrow(/集数/);
    expect(r.state).not.toBe("WAITING_EXTERNAL_VIDEO");
  });
  it("hashes persisted JSON the same way when optional fields are undefined", () => {
    expect(filmHash({ body: "a", optional: undefined })).toBe(filmHash({ body: "a" }));
  });
});
