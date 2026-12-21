import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";

export async function verifyInWorker(url, workerData) {
  const worker = new Worker(new URL(url), { workerData });
  assert.equal(await readWorkerResult(worker), "verified");
}

// These Workers report once and then exit without a reply from the parent.
export async function readWorkerResult(worker) {
  let received = false;
  let result;
  const onMessage = message => {
    received = true;
    result = message;
  };
  let failure;
  const onError = error => { failure ??= { error }; };
  worker.once("message", onMessage);
  worker.on("error", onError);
  // The caller still owns its fixture until the Worker has actually exited.
  const code = await new Promise(resolve => worker.once("exit", resolve));
  worker.off("message", onMessage);
  worker.off("error", onError);
  if (failure) throw failure.error;
  assert.equal(code, 0, `proof Worker exited with code ${code}`);
  assert.ok(received, "proof Worker exited without reporting a result");
  return result;
}
