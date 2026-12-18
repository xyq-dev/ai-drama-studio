// One disposable local directory per run. No API routes, remote downloads or live adapters.
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DashScopeMediaAdapter } from "../../packages/providers/dist/real-media-adapters.js";
import { filmSha256, filmValidateVideo } from "../../packages/providers/dist/film-media-io.js";
import { renderFixture, shots } from "./fixtures.mjs";

const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const write = (file, value) =>
  writeFileSync(file, JSON.stringify(value), { flag: "wx", mode: 0o600 });
const reply = (output) => ({
  status: 200,
  headers: {},
  bytes: Buffer.from(JSON.stringify({ output })),
});
const resultUrl = (task) =>
  "https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/offline/" + task + ".mp4";

function requestFor(shot, image) {
  const index = shots.findIndex((s) => s.id === shot.id);
  assert(index >= 0 && Number.isInteger(shot.seconds) && shot.seconds >= 2 && shot.seconds <= 15);
  assert(shot.prompt.trim() && shot.prompt.length <= 800);
  const configuration = {
    id: id(10 + index),
    version: "offline-v1",
    providerKey: "dashscope-media",
    capability: "video.generate",
    model: "wan2.6-i2v-flash",
    credentialRef: "test:offline",
    credentialVersion: "v1",
    region: "beijing",
    enabled: true,
    queryAllowed: true,
    priceVersion: "fixture",
    unitType: "second",
    currency: "CNY",
    unitPrice: "0",
    parameters: { duration: shot.seconds },
  };
  const checksumSha256 = filmSha256(image);
  const shotRevisionId = id(20 + index);
  const inputSnapshot = {
    schema: "real-media.v1",
    configuration,
    capability: configuration.capability,
    shotRevisionId,
    sourceImage: { assetId: id(30 + index), checksumSha256 },
    sourceText: shot.prompt,
    sourceHash: filmSha256(shot.prompt),
    budget: {
      authorizationId: id(1),
      quoteId: id(40 + index),
      priceVersion: "fixture",
      currency: "CNY",
      estimatedAmount: "0",
      maximumAmount: "0",
      authorizedBy: "offline-only",
      authorizedAt: "2026-01-01T00:00:00Z",
      expiresAt: "2027-01-01T00:00:00Z",
    },
  };
  const inputHash = filmSha256(JSON.stringify(inputSnapshot));
  return {
    workspaceId: id(2),
    projectId: id(3),
    shotRevisionId,
    generationJobId: id(50 + index),
    jobAttemptId: id(60 + index),
    providerConfigurationId: configuration.id,
    clientRequestKey: inputHash,
    inputHash,
    traceId: shot.id,
    inputSnapshot,
    capability: configuration.capability,
    resolvedSourceImage: { bytes: image, mimeType: "image/png", checksumSha256 },
  };
}

function offlineTransport(dir, input, events) {
  const task = "local_" + input.inputHash.slice(0, 24);
  const pending = join(dir, task + ".pending");
  return async (request) => {
    if (request.method === "POST") {
      events("POST");
      const { model, parameters, input: body } = JSON.parse(request.body);
      assert.equal(request.headers["X-DashScope-Async"], "enable");
      assert.equal(model, input.inputSnapshot.configuration.model);
      assert.equal(parameters.duration, input.inputSnapshot.configuration.parameters.duration);
      assert.equal(parameters.audio, false);
      assert.equal(body.prompt, input.inputSnapshot.sourceText);
      assert.equal(
        body.img_url,
        "data:image/png;base64," + input.resolvedSourceImage.bytes.toString("base64"),
      );
      return reply({ task_id: task, task_status: "PENDING" });
    }
    assert.equal(request.method, "GET");
    assert.equal(request.url, "https://dashscope.aliyuncs.com/api/v1/tasks/" + task);
    if (!existsSync(pending)) {
      write(pending, true);
      events("ACTIVE");
      return reply({ task_id: task, task_status: "RUNNING" });
    }
    events("SUCCEEDED");
    return reply({ task_id: task, task_status: "SUCCEEDED", video_url: resultUrl(task) });
  };
}

export async function advance(dir, shot, transportFor = offlineTransport) {
  assert(shots.some((item) => item.id === shot.id));
  const base = join(dir, shot.id);
  const image = readFileSync(base + ".png");
  const request = requestFor(shot, image);
  const { inputHash } = request;
  const events = (state) =>
    appendFileSync(join(dir, "events.ndjson"), JSON.stringify({ shot: shot.id, state }) + "\n");
  const transport = transportFor(dir, request, events);
  assert.equal(typeof transport, "function"); // Never fall back to the default HTTP transport.
  const adapter = new DashScopeMediaAdapter(
    request.inputSnapshot.configuration,
    "offline-placeholder",
    transport,
  );
  const intent = base + ".intent",
    receipt = base + ".receipt",
    done = base + ".verified";
  if (!existsSync(intent)) {
    // Exclusive reservation before POST. A crash in the ambiguity window cannot cause another send.
    assert(
      !existsSync(receipt) && !existsSync(done) && !existsSync(base + ".mp4"),
      "ORPHANED_RESULT",
    );
    write(intent, { inputHash });
    const submission = await adapter.submit(request);
    assert.equal(submission.kind, "waiting");
    write(receipt, { inputHash, task: submission.providerRequestId });
  }
  assert.equal(json(intent).inputHash, inputHash, "SHOT_VERSION_CHANGED");
  assert(existsSync(receipt), "SUBMISSION_UNKNOWN");
  const { task, inputHash: hash } = json(receipt);
  assert.equal(hash, inputHash, "RECEIPT_VERSION_CHANGED");
  assert.equal(task, "local_" + inputHash.slice(0, 24), "RECEIPT_MISMATCH");
  const file = base + ".mp4";
  const expected = {
    contentType: "video/mp4",
    aspectRatio: "9:16",
    durationMs: shot.seconds * 1000,
  };
  if (existsSync(done)) {
    const saved = json(done);
    assert.equal(saved.inputHash, inputHash);
    assert.equal(saved.task, task);
    const probe = await filmValidateVideo(file, { workDir: dir }, expected);
    assert.deepEqual(probe, saved.probe, "VIDEO_CHANGED");
    events("REUSED");
    return saved;
  }
  const status = await adapter.inspect(task);
  if (status.state === "ACTIVE") return null;
  assert.equal(status.state, "SUCCEEDED", "POLL_" + status.state);
  assert.equal(status.outputs.length, 1);
  const [output] = status.outputs;
  assert.equal(output.kind, "VIDEO");
  assert.equal((await adapter.resolveOutput(output)).uri, resultUrl(task));
  // The mock URI is only an identity check. No URL is fetched, even on failure.
  const work = mkdtempSync(join(dir, "materialize-"));
  try {
    const temporary = join(work, "clip.mp4");
    await renderFixture(image, shot, temporary);
    const probe = await filmValidateVideo(temporary, { workDir: dir }, expected);
    assert(!probe.hasAudio && probe.width === 720 && probe.height === 1280);
    const verified = { inputHash, task, probe };
    renameSync(temporary, file);
    write(done, verified);
    events("VERIFIED");
    return verified;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
