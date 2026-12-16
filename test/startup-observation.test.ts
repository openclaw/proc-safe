import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { formatCallGraph, observeStartup, sampleStartup } from "../scripts/startup-observation.mjs";

describe("cold startup observation", () => {
  it("does not sample a child that exits before the observation", async () => {
    let samples = 0;
    const result = await observeStartup(process.execPath, ["-e", ""], {
      sample: async () => { samples++; return { status: "sampled" }; },
      timeoutMs: 5000, sampleDelayMs: 2000,
    });
    expect(result).toMatchObject({ code: 0, timedOut: false, sample: { status: "not-sampled" } });
    expect(samples).toBe(0);
  });

  it("preserves spawn failure without sampling an unknown PID", async () => {
    const result = await observeStartup("proc-safe-fixture-command-that-does-not-exist", [], {
      sample: async () => { throw new Error("must not sample"); },
      timeoutMs: 5000, sampleDelayMs: 1000,
    });
    expect(result).toMatchObject({ spawnError: "ENOENT", timedOut: false, sample: { status: "not-sampled" } });
  });

  it("retains timeout failure and settles an uncooperative child", async () => {
    let samples = 0;
    const result = await observeStartup(process.execPath, ["-e",
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
      sample: async () => { samples++; throw Object.assign(new Error("sample fixture"), { code: "sample-failed" }); },
      timeoutMs: 1500, sampleDelayMs: 500, killGraceMs: 100,
    });
    expect(result.timedOut).toBe(true);
    expect(result.code).not.toBe(0);
    expect(result.sample).toEqual({ status: "failed", errorCode: "sample-failed" });
    expect(samples).toBe(1);
    if (process.platform !== "win32") expect(result.signal).toMatch(/^SIG(?:TERM|KILL)$/);
  });

  it("retains the child exit when diagnostic errors have no printable code", async () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const error of [null, { get code() { throw new Error("unavailable"); } }, { code: revoked.proxy }]) {
      const child = new EventEmitter();
      const observed = observeStartup("fixture", [], {
        spawnChild: () => child, timeoutMs: 5000, sampleDelayMs: 0,
        sample: async () => {
          try {
            child.emit("error", error);
            throw error;
          } finally {
            setImmediate(() => child.emit("exit", 37, null));
          }
        },
      });
      child.emit("spawn");
      await expect(observed).resolves.toMatchObject({
        code: 37, timedOut: false, processErrors: ["unknown"], sample: { status: "failed", errorCode: "unknown" },
      });
    }
  });

  it("preserves existing diagnostics across concurrent samples and cleanup", async () => {
    const directory = await mkdtemp(join(tmpdir(), "proc-safe-sample-test-"));
    const existing = join(directory, "startup-sample.txt");
    try {
      await writeFile(existing, "original");
      const paths: string[] = [];
      const releases: (() => void)[] = [];
      const collect = async (pid: number, path: string) => {
        paths.push(path);
        await new Promise<void>(resolve => releases.push(resolve));
        await writeFile(path, `Call graph:\nframe ${pid}`);
      };
      const first = sampleStartup(11, directory, collect);
      const second = sampleStartup(22, directory, collect);
      for (const release of releases) release();
      const results = await Promise.all([first, second]);
      expect(new Set(paths).size).toBe(2);
      expect(results).toEqual([
        { status: "sampled", callGraph: "\nframe 11" },
        { status: "sampled", callGraph: "\nframe 22" },
      ]);
      const failed = new Error("profiler failed");
      await expect(sampleStartup(33, directory, async (_pid: number, path: string) => {
        await writeFile(path, "partial");
        throw failed;
      })).rejects.toBe(failed);
      expect(await readdir(directory)).toEqual(["startup-sample.txt"]);
      expect(await readFile(existing, "utf8")).toBe("original");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("accepts a one-MiB sample and rejects the first excess byte", async () => {
    const directory = await mkdtemp(join(tmpdir(), "proc-safe-size-"));
    const report = Buffer.alloc(1024 * 1024, 32);
    report.write("Call graph:\nframe\nBinary Images:\n");
    try {
      for (const extra of [false, true]) {
        const result = await sampleStartup(11, directory, (_pid: number, path: string) =>
          writeFile(path, extra ? Buffer.concat([report, Buffer.of(32)]) : report));
        expect(result).toEqual(extra ? { status: "too-large" } : { status: "sampled", callGraph: "\nframe" });
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform === "win32")("settles a sample FIFO without waiting for a writer", async () => {
    const directory = await mkdtemp(join(tmpdir(), "proc-safe-fifo-"));
    const entry = new URL("../scripts/startup-observation.mjs", import.meta.url).href;
    try {
      const script = `
        import { execFileSync } from "node:child_process";
        const { sampleStartup } = await import(process.argv[1]);
        const sample = await sampleStartup(11, process.argv[2], (_pid, path) => execFileSync("mkfifo", [path]));
        console.log(sample.status);
      `;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, entry, directory], {
        encoding: "utf8", timeout: 5000, killSignal: "SIGKILL",
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("not-regular");
      expect(await readdir(directory)).toEqual([]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("omits sample headers, paths and binary-image inventory", () => {
    const text = "Process: private\nPath: /private/example\nCall graph:\n  1 Thread_1\n    1 wait (/private/example with spaces)\nBinary Images:\n/private/image\n";
    expect(formatCallGraph(text)).toBe("\n  1 Thread_1\n    <path-bearing frame omitted>");
    expect(formatCallGraph("no graph")).toBeNull();
    expect(formatCallGraph("Call graph:\n" + "frame".repeat(10000))?.length).toBeLessThanOrEqual(32768);
  });

  it("requires one call graph heading on its own line", () => {
    const header = "Process: fixture Call graph: [42]\nParent Process: fixture-parent";
    expect(formatCallGraph(header)).toBeNull();
    expect(formatCallGraph(header + "\nCall graph:\n  frame\nBinary Images:\nimage")).toBe("\n  frame");
    expect(formatCallGraph("Call graph: \t\r\n  frame\r\nBinary Images:")).toBe("\r\n  frame\r");
    expect(formatCallGraph("Call graph:\nfirst\nCall graph:\nsecond")).toBeNull();
  });

  it("keeps termination timers after post-spawn errors until actual exit", async () => {
    vi.useFakeTimers();
    try {
      const signals: string[] = [];
      const child = Object.assign(new EventEmitter(), {
        pid: 1,
        kill: (signal: string) => { signals.push(signal); return false; },
      });
      const observed = observeStartup("fixture", [], {
        spawnChild: () => child, sample: async () => ({ status: "unexpected" }),
        timeoutMs: 20, killGraceMs: 10, sampleDelayMs: 1000,
      });
      let settled = false;
      void observed.then(() => { settled = true; });
      child.emit("spawn");
      child.emit("error", Object.assign(new Error("signal fixture"), { code: "EPERM" }));
      await vi.advanceTimersByTimeAsync(20);
      expect(signals).toEqual(["SIGTERM"]);
      expect(settled).toBe(false);
      child.emit("error", Object.assign(new Error("second fixture"), { code: "EIO" }));
      await vi.advanceTimersByTimeAsync(10);
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(settled).toBe(false);
      child.emit("exit", null, "SIGKILL");
      expect(await observed).toMatchObject({ timedOut: true, signal: "SIGKILL", processErrors: ["EPERM", "EIO"] });
    } finally {
      vi.useRealTimers();
    }
  });
});
