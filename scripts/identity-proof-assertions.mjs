import assert from "node:assert/strict";
// Outside the supported POSIX PID ranges. Windows does not allocate this odd PID.
export const unallocatedPid = 0x7fffffff;

export function assertSameIdentity(actual, expected) {
  if (process.platform !== "linux") return assert.deepEqual(actual, expected);
  const { startTimeMicros: actualEpoch, ...actualStable } = actual;
  const { startTimeMicros: expectedEpoch, ...expectedStable } = expected;
  assert.deepEqual(actualStable, expectedStable);
  // Epoch is sampled at read time; the boot-relative birth remains exact.
  assert.ok(Math.abs(actualEpoch - expectedEpoch) <= 2 * actual.startTimeResolutionMicros + 1);
}
