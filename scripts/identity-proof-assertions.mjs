import assert from "node:assert/strict";
import { ProcSafeError } from "../dist/errors.js";

// Outside the supported POSIX PID ranges. Windows does not allocate this odd PID.
export const unallocatedPid = 0x7fffffff;

export function assertLinuxTickBirth(identity, ticks, hz) {
  assert.ok(Number.isSafeInteger(identity.startTimeSinceBootMicros));
  assert.equal(BigInt(identity.startTimeSinceBootMicros), ticks * 1_000_000n / BigInt(hz));
  assert.equal(identity.startTimeResolutionMicros, 1_000_000 / hz);
}

export function assertUnallocatedPid(read) {
  if (process.env.PROC_SAFE_TEST_RESTRICTED === "1") {
    assert.throws(() => read(unallocatedPid), error => error instanceof ProcSafeError
      && error.code === "access-denied" && error.details?.reason === "visibility-policy");
  } else {
    assert.equal(read(unallocatedPid), null);
  }
}

export function assertSameIdentity(actual, expected) {
  if (process.platform !== "linux") return assert.deepEqual(actual, expected);
  const { startTimeMicros: actualEpoch, ...actualStable } = actual;
  const { startTimeMicros: expectedEpoch, ...expectedStable } = expected;
  assert.deepEqual(actualStable, expectedStable);
  // Epoch is sampled at read time; the boot-relative birth remains exact.
  assert.ok(Math.abs(actualEpoch - expectedEpoch) <= 2 * actual.startTimeResolutionMicros + 1);
}
