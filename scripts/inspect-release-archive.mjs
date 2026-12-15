import { Worker } from "node:worker_threads";
import { resolveNpmCli } from "./npm-cli.mjs";

export function inspectReleaseArchive(path, cache, integrity, timeoutMs = 120_000) {
  const npmCli = resolveNpmCli();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./release-archive-reader.mjs", import.meta.url), {
      workerData: { path, cache, integrity, npmCli },
    });
    let identity;
    let failure;
    const timer = setTimeout(() => {
      failure = Object.assign(new Error("offline release archive inspection timed out"), { code: "ETIMEDOUT" });
      void worker.terminate().catch(reject);
    }, timeoutMs);
    worker.once("message", result => { identity = result; });
    worker.once("error", error => { failure ??= error; });
    worker.once("exit", code => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (code === 0 && identity) resolve(identity);
      else reject(new Error(`archive reader exited ${code} without a completed inspection`));
    });
  });
}
