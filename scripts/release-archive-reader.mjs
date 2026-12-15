import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";

const { path, cache, integrity, npmCli } = workerData;
// npm publish uses its bundled pacote to prepare a tarball's manifest.
const pacote = createRequire(npmCli)("pacote");
const { name, version } = await pacote.manifest(path, {
  cache, integrity, fullMetadata: true, fullReadJson: true, ignoreScripts: true, offline: true,
});
parentPort.postMessage({ name, version });
