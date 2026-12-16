import assert from "node:assert/strict";
import { once } from "node:events";

// These Workers report once and then exit without a reply from the parent.
export async function readWorkerResult(worker) {
  let received = false;
  let result;
  worker.once("message", message => {
    received = true;
    result = message;
  });
  const [code] = await once(worker, "exit");
  assert.equal(code, 0, `proof Worker exited with code ${code}`);
  assert.ok(received, "proof Worker exited without reporting a result");
  return result;
}
