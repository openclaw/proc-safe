import assert from "node:assert/strict";

export async function releaseRetainedFixture(pin, input, closed) {
  const errors = [];
  try { pin?.close(); } catch (error) { errors.push(error); }
  try { input.end("release\n"); } catch (error) { errors.push(error); }
  try { assert.deepEqual(await closed, [0, null]); } catch (error) { errors.push(error); }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "failed to release retained process fixture");
}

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
