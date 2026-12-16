import { spawn, execFile } from "node:child_process";
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";

function errorCode(error) {
  try { return String(error?.code ?? "unknown"); }
  catch { return "unknown"; }
}

// Only the caller's tracked child is sampled or signalled. A timeout stays a failure.
export async function observeStartup(command, args, {
  cwd, env, sample, timeoutMs = 30000, sampleDelayMs = 10000, killGraceMs = 1000,
  spawnChild = spawn,
}) {
  const started = performance.now();
  const child = spawnChild(command, args, { cwd, env, stdio: "inherit" });
  let spawned = false;
  let exited = false;
  let timedOut = false;
  const processErrors = [];
  let killTimer;
  let observation = Promise.resolve({ status: "not-sampled" });
  const completion = new Promise(resolve => {
    child.once("spawn", () => { spawned = true; });
    child.on("error", error => {
      const code = errorCode(error);
      if (spawned) {
        processErrors.push(code);
      } else {
        exited = true;
        resolve({ code: null, signal: null, spawnError: code });
      }
    });
    child.once("exit", (code, signal) => {
      exited = true;
      resolve({ code, signal });
    });
  });
  const sampleTimer = setTimeout(() => {
    if (!exited) {
      observation = Promise.resolve().then(() => sample(child.pid))
        .catch(error => ({ status: "failed", errorCode: errorCode(error) }));
    }
  }, sampleDelayMs);
  const deadline = setTimeout(() => {
    if (exited) return;
    timedOut = true;
    child.kill("SIGTERM");
    killTimer = setTimeout(() => { if (!exited) child.kill("SIGKILL"); }, killGraceMs);
  }, timeoutMs);
  const result = await completion;
  const elapsedMs = performance.now() - started;
  clearTimeout(sampleTimer);
  clearTimeout(deadline);
  clearTimeout(killTimer);
  return { ...result, timedOut, processErrors, elapsedMs, sample: await observation };
}

function collectSample(pid, path) {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/sample", [String(pid), "1", "1", "-file", path], {
      timeout: 5000, killSignal: "SIGKILL", maxBuffer: 65536,
    }, error => error ? reject(error) : resolve());
  });
}

function readSample(path) {
  const limit = 1024 * 1024;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { status: "not-regular" };
    if (stat.size > limit) return { status: "too-large" };
    const buffer = Buffer.allocUnsafe(limit + 1);
    let length = 0;
    while (length <= limit) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) {
        const callGraph = formatCallGraph(buffer.toString("utf8", 0, length));
        return callGraph === null ? { status: "no-call-graph" } : { status: "sampled", callGraph };
      }
      length += count;
    }
    return { status: "too-large" };
  } finally {
    closeSync(fd);
  }
}

export async function sampleStartup(pid, directory, collect = collectSample) {
  const sampleDirectory = mkdtempSync(join(directory, "startup-sample-"));
  const path = join(sampleDirectory, "sample.txt");
  try {
    await collect(pid, path);
    return readSample(path);
  } finally {
    rmSync(sampleDirectory, { recursive: true, force: true });
  }
}

export function formatCallGraph(text) {
  const sections = text.split(/(?:^|\n)Call graph:[ \t]*(?=\r?\n|$)/, 3);
  if (sections.length !== 2) return null;
  const graph = sections[1].split(/\n(?:Binary Images:|Total number in stack)/)[0];
  const lines = graph.split("\n").slice(0, 160);
  return lines.map(line => /[\\/]/.test(line)
    ? `${line.match(/^\s*/)[0]}<path-bearing frame omitted>` : line).join("\n").slice(0, 32768);
}
