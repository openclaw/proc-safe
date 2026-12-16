import assert from "node:assert/strict";

import { finished } from "node:stream/promises";

async function releaseInput(input) {
  const flushed = finished(input, { readable: false, cleanup: true });
  try {
    input.end("release\n");
    await flushed;
  } catch (error) {
    input.destroy();
    await flushed.catch(() => {});
    throw error;
  }
}

export async function releaseRetainedFixture(pin, input, closed) {
  const errors = [];
  try { pin?.close(); } catch (error) { errors.push(error); }
  const results = await Promise.allSettled([releaseInput(input), closed.then(status => assert.deepEqual(status, [0, null]))]);
  for (const result of results) if (result.status === "rejected") errors.push(result.reason);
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
