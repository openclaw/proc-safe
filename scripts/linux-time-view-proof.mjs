import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import { readProcessIdentity } from "../dist/identity.js";

const entry = new URL(import.meta.url);
function birthTicks(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`);
  return BigInt(stat.subarray(stat.lastIndexOf(41) + 1).toString().trim().split(/\s+/)[19]);
}

if (isMainThread && process.argv[2] === "--ticks") {
  console.log(birthTicks(process.argv[3]).toString());
} else if (isMainThread && process.argv[3] === undefined) {
  const helper = process.argv[2];
  const parentTicks = birthTicks(process.pid);
  const shiftedTicks = execFileSync(helper, ["boottime 3600 0", process.execPath,
    fileURLToPath(entry), "--ticks", String(process.pid)], { encoding: "utf8" });
  const shifted = BigInt(shiftedTicks.trim()) !== parentTicks;
  const before = readProcessIdentity(process.pid);
  assert.ok(before);
  // Put the virtual origin two ticks after this still-living process's birth.
  // Waiting three ticks keeps the namespace's current boottime nonnegative.
  const originNs = BigInt(Math.ceil(before.startTimeSinceBootMicros + 2 * before.startTimeResolutionMicros)) * 1000n;
  const seconds = (originNs + 999_999_999n) / 1_000_000_000n;
  const wrapped = `-${seconds} ${seconds * 1_000_000_000n - originNs}`;
  await delay(Math.ceil(3 * before.startTimeResolutionMicros / 1000));
  for (const [offset, result] of [["3600 0", "exact"], ["-1 0", "exact"],
    ["0 5000000", shifted ? "ambiguous" : "optional"], [wrapped, shifted ? "ambiguous" : "exact"]]) {
    execFileSync(helper, ["boottime " + offset, process.execPath, fileURLToPath(entry), result,
      JSON.stringify(before)], { stdio: "inherit" });
  }
  console.log(JSON.stringify({ proof: "linux-time-view", contexts: 2, offsets: 4, shifted, passed: true }));
} else {
  const [result, before] = isMainThread ? [process.argv[2], JSON.parse(process.argv[3])] : workerData;
  if (result === "ambiguous") {
    assert.throws(() => readProcessIdentity(before.pid), e => e.code === "incomplete");
  } else {
    let actual;
    try { actual = readProcessIdentity(before.pid); } catch (error) {
      if (result !== "optional" || error.code !== "incomplete") throw error;
    }
    if (actual !== undefined) checkExact(actual, before);
  }
  if (isMainThread) {
    const worker = new Worker(entry, { workerData: [result, before] });
    assert.deepEqual(await once(worker, "exit"), [0]);
  }
}

function checkExact(actual, before) {
  assert.equal(actual?.startTimeSinceBootMicros, before.startTimeSinceBootMicros);
  assert.equal(actual.startTimeResolutionMicros, before.startTimeResolutionMicros);
  assert.equal(actual.parentPid, before.parentPid);
  assert.ok(Math.abs(actual.startTimeMicros - before.startTimeMicros) <= 2 * actual.startTimeResolutionMicros + 1);
}
