import assert from "node:assert/strict";

export function assertLifetimeOpenDenied(open, pid, ProcSafeError) {
  let unexpected;
  try {
    assert.throws(() => { unexpected = open(pid, "lifetime-owner"); }, error =>
      error instanceof ProcSafeError && error.code === "access-denied" &&
      error.message === "access-denied: OpenProcess failed (Win32 5)");
  } finally {
    unexpected?.process.close();
  }
}
