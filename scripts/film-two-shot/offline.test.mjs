import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shots } from "./fixtures.mjs";
import { advance } from "./queue.mjs";
import { checkRaw, correlate } from "./sound.mjs";

const [shot] = shots;
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "film-negative-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "station.png"), "bytes for transport-only tests");
  return dir;
}

test("uncertain submission remains blocked after lost receipt", async (t) => {
  const dir = sandbox(t);
  let calls = 0;
  const timeout = () => async () => {
    calls++;
    throw new Error("offline timeout");
  };
  await assert.rejects(advance(dir, shot, timeout), { code: "MEDIA_SUBMISSION_UNKNOWN" });
  await assert.rejects(advance(dir, shot, timeout), /SUBMISSION_UNKNOWN/);
  assert.equal(calls, 1);
});

test("query timeout does not allow another POST", async (t) => {
  const dir = sandbox(t);
  assert.equal(await advance(dir, shot), null);
  const calls = [];
  const fail = () => async (req) => {
    calls.push(req.method);
    throw new Error("timeout");
  };
  for (let i = 0; i < 2; i++) await assert.rejects(advance(dir, shot, fail), /POLL_UNKNOWN/);
  assert.deepEqual(calls, ["GET", "GET"]);
});

test("changed frame or prompt cannot consume a pending video", async (t) => {
  const dir = sandbox(t);
  await advance(dir, shot);
  await assert.rejects(advance(dir, { ...shot, prompt: "new version" }), /SHOT_VERSION_CHANGED/);
  writeFileSync(join(dir, "station.png"), "other frame");
  await assert.rejects(advance(dir, shot), /SHOT_VERSION_CHANGED/);
  assert.equal(readFileSync(join(dir, "events.ndjson"), "utf8").trim().split("\n").length, 2);
});

test("receipt from another shot is rejected before polling", async (t) => {
  const dir = sandbox(t);
  await advance(dir, shot);
  const path = join(dir, "station.receipt");
  const receipt = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...receipt, task: "other" }));
  await assert.rejects(advance(dir, shot), /RECEIPT_MISMATCH/);
});

test("invalid shot bounds and prompts never reach the provider", async (t) => {
  const dir = sandbox(t);
  let calls = 0;
  const spy = () => async () => {
    calls++;
  };
  for (const invalid of [
    { seconds: 1 },
    { seconds: 2.5 },
    { seconds: 16 },
    { prompt: " " },
    { prompt: "雨".repeat(801) },
  ]) {
    await assert.rejects(advance(dir, { ...shot, ...invalid }, spy), assert.AssertionError);
  }
  assert.equal(calls, 0);
});

test("simultaneous starts cannot both submit", async (t) => {
  const dir = sandbox(t);
  const two = await Promise.allSettled([advance(dir, shot), advance(dir, shot)]);
  assert.equal(two.filter((s) => s.status === "fulfilled").length, 1);
  assert.match(two.find((s) => s.status === "rejected").reason.message, /SUBMISSION_UNKNOWN/);
  assert.equal(readFileSync(join(dir, "events.ndjson"), "utf8").match(/POST/g)?.length, 1);
});

test("only the planned silent lead-in may be reviewed", () => {
  const cue = { startMs: 3021 };
  const silence = { code: "SILENCE", startMs: 0, endMs: 3083 };
  const report = { status: "FAIL", findings: [silence] };
  checkRaw(report, cue);
  for (const extra of [{ code: "BLACK" }, { endMs: 5140 }, { startMs: 1440 }]) {
    assert.throws(() => checkRaw({ ...report, findings: [{ ...silence, ...extra }] }, cue));
  }
  assert.throws(() => checkRaw({ ...report, status: "UNKNOWN" }, cue));
  assert.throws(() => checkRaw({ ...report, findings: [silence, silence] }, cue));
});

test("room noise, silent speech and late dialogue cannot pass the voice check", () => {
  const speech = Int16Array.from({ length: 4000 }, (_, i) => Math.sin(i * i * 0.031) * 9000);
  const track = new Int16Array(8000);
  assert.throws(() => correlate(speech, track, 100), /MISSING_OR_MISALIGNED/);
  track.fill(6000);
  assert.throws(() => correlate(speech, track, 100), /MISSING_OR_MISALIGNED/);
  track.set(speech, 1600);
  assert.throws(() => correlate(speech, track, 100), /MISSING_OR_MISALIGNED/);
  assert.equal(correlate(speech, track, 180).offsetMs, 20);
});
