import { Worker } from "node:worker_threads";
import { expect, test } from "vitest";
import { readWorkerResult } from "../scripts/worker-result.mjs";

function run(source: string) {
  return readWorkerResult(new Worker(source, { eval: true, execArgv: [] }));
}

test("accepts an explicit undefined result from a successful Worker", async () => {
  await expect(run("import('node:worker_threads').then(({ parentPort }) => parentPort.postMessage(undefined))"))
    .resolves.toBeUndefined();
});

test("rejects a clean Worker exit without a result", async () => {
  await expect(run("process.exit(0)")).rejects.toThrow("without reporting a result");
});

test("rejects a nonzero exit even after receiving a result", async () => {
  await expect(run("import('node:worker_threads').then(({ parentPort }) => { parentPort.postMessage(42); process.exitCode = 3; })"))
    .rejects.toThrow("exited with code 3");
});

test("propagates the original Worker error", async () => {
  await expect(run("throw new Error('worker fixture failed')")).rejects.toThrow("worker fixture failed");
});
