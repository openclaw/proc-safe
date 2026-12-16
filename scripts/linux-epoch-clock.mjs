import assert from "node:assert/strict";
import { readFileSync, readlinkSync } from "node:fs";
import { basename } from "node:path";

export function boottimeOffsetNs() {
  let current;
  try {
    current = readlinkSync("/proc/thread-self/ns/time");
  } catch (error) {
    if (error.code === "ENOENT") return 0n;
    throw error;
  }
  assert.equal(readlinkSync("/proc/thread-self/ns/time_for_children"), current);
  const tid = basename(readlinkSync("/proc/thread-self"));
  const record = readFileSync(`/proc/${tid}/timens_offsets`, "utf8");
  const rows = record.split("\n").filter(line => /^boottime\s/.test(line));
  assert.equal(rows.length, 1);
  const fields = rows[0].trim().split(/\s+/);
  assert.equal(fields.length, 3);
  const ns = BigInt(fields[2]);
  assert.ok(ns >= 0n && ns < 1_000_000_000n);
  return BigInt(fields[1]) * 1_000_000_000n + ns;
}

// The probe is born between two namespace-boottime readings. Older kernels
// report host ticks directly. Newer ones quantize the namespace clock first.
export function freshHostTick(raw, hz, offset, beforeMicros, afterMicros) {
  if (offset === 0n) return raw;
  const frequency = BigInt(hz);
  assert.ok(frequency > 0n && 1_000_000_000n % frequency === 0n);
  const tick = 1_000_000_000n / frequency;
  assert.ok(Number.isSafeInteger(beforeMicros) && Number.isSafeInteger(afterMicros));
  const begin = BigInt(beforeMicros) * 1000n;
  const end = BigInt(afterMicros) * 1000n + 999n;
  // A newly born task lies inside these bounds in both clock views.
  assert.ok(0n <= begin && begin <= end && end < 2n ** 64n);
  assert.ok(0n <= begin - offset && end - offset < 2n ** 64n);
  const possible = new Set();
  for (const delta of [0n, offset]) {
    const low = raw * tick - delta;
    const high = low + tick - 1n;
    const first = low > begin - offset ? low : begin - offset;
    const last = high < end - offset ? high : end - offset;
    if (first <= last) {
      possible.add(first / tick);
      possible.add(last / tick);
    }
  }
  assert.equal(possible.size, 1, "clock observations do not identify a unique host birth tick");
  return possible.values().next().value;
}
