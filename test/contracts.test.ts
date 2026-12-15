import { describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { fromNativeError } from "../src/native-error.js";
import { ProcSafeError } from "../src/errors.js";
import { readProcessIdentity, readProcessAncestry } from "../src/identity.js";
import { readProcessCoalition } from "../src/darwin.js";

describe("public contracts", () => {
  test("unreadable native error messages preserve the original thrown value", () => {
    const read = () => { throw new Error("secondary failure"); };
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const impersonator = new Proxy(Object.create(ProcSafeError.prototype), { get: read });
    for (const cause of [Object.create(null), new Proxy({}, { getPrototypeOf: read }), revoked.proxy, impersonator,
      { toString: read }, Object.defineProperty(new Error(), "message", { get: read }),
      Object.assign(new Error(), { message: null }), Object.assign(new Error(), { message: 42 })]) {
      const error = fromNativeError(cause);
      expect(error).toBeInstanceOf(ProcSafeError);
      expect(error.code).toBe("operation-failed");
      expect(error.message).toBe("native operation failed");
      expect(Object.is(error.cause, cause)).toBe(true);
      expect(error.details).toBeUndefined();
    }
  });
  test("native conversion preserves genuine typed errors and subclasses", () => {
    class CustomError extends ProcSafeError {}
    const error = new CustomError("timeout", "deadline reached");
    expect(fromNativeError(error)).toBe(error);
  });
  test("native error codes require a colon delimiter", () => {
    for (const message of ["timeout!", "incomplete ", "access-deniedx", "timeout"]) {
      const cause = new Error(message);
      expect(fromNativeError(cause)).toMatchObject({ code: "operation-failed", message, cause });
    }
    expect(fromNativeError(new Error("timeout: expired")).code).toBe("timeout");
  });
  test.each([0, -1, 1.5, NaN, Infinity, 0x1_0000_0000])("rejects invalid PID %s", pid => {
    expect(() => readProcessIdentity(pid)).toThrow(ProcSafeError);
    expect(() => readProcessIdentity(pid)).toThrow(expect.objectContaining({ code: "invalid-argument" }));
  });
  test.each([0, -1, 1.5, NaN, Infinity])("rejects invalid ancestry depth %s", maxDepth => {
    expect(() => readProcessAncestry(process.pid, { maxDepth })).toThrow(expect.objectContaining({ code: "invalid-argument" }));
  });
  test.each([0, -1, 1.5, NaN, Infinity, 0x1_0000_0000])("rejects invalid throughPid %s", throughPid => {
    expect(() => readProcessAncestry(process.pid, { throughPid })).toThrow(expect.objectContaining({ code: "invalid-argument" }));
  });
  test("ancestry rejects init-process PIDs before native loading on main and Worker", () => {
    const output = execFileSync(process.execPath, ["scripts/ancestry-init-proof.mjs"], { encoding: "utf8" });
    expect(output.trim()).toBe("init-process rejection precedes native loading on main and Worker");
  });
  test("every subpath imports without loading a binding or spawning a process", () => {
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
      let loads = 0;
      process.dlopen = () => { loads++; throw new Error('addon was loaded during import'); };
      process.env.PROC_SAFE_NATIVE = 'require';
      for (const name of ['filesystem-launch', 'index', 'errors', 'identity', 'darwin', 'inspect', 'reaper', 'diagnostics', 'test-support', 'systemd', 'windows-job', 'windows-token']) await import('./dist/' + name + '.js');
      if (loads !== 0) throw new Error('import attempted native loading');
      console.log('lazy');
    `], { encoding: "utf8" });
    expect(output.trim()).toBe("lazy");
  });
  test("off never advertises native capabilities and operations fail explicitly", () => {
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
      const identity = await import('./dist/identity.js');
      const filesystem = await import('./dist/filesystem-launch.js');
      const darwin = await import('./dist/darwin.js');
      const inspect = await import('./dist/inspect.js');
      const jobs = await import('./dist/windows-job.js');
      if (identity.isSupported() || darwin.isSupported() || inspect.isSupported() || jobs.isSupported()) throw new Error('off advertised support');
      try { jobs.WindowsJob.create(); throw new Error('succeeded'); }
      catch (e) { if (e.code !== 'helper-unavailable' && e.code !== 'unsupported-platform') throw e; }
      try { identity.readProcessIdentity(process.pid); throw new Error('succeeded'); }
      catch (e) { if (e.code !== 'helper-unavailable' && e.code !== 'unsupported-platform') throw e; }
      try { identity.readProcessAncestry(process.pid); throw new Error('succeeded'); }
      catch (e) { if (e.code !== 'helper-unavailable' && e.code !== 'unsupported-platform') throw e; }
      try { inspect.readProcessCommand(process.pid); throw new Error('succeeded'); }
      catch (e) { if (e.code !== 'helper-unavailable' && e.code !== 'unsupported-platform') throw e; }
      try { inspect.listProcesses({ timeoutMs: 1000 }); throw new Error('succeeded'); }
      catch (e) { if (e.code !== 'helper-unavailable' && e.code !== 'unsupported-platform') throw e; }
      try { filesystem.prepareFilesystemRestrictedLaunch({ executable: process.execPath, readOnlyPaths: ['/'], readWritePaths: [] }); throw new Error('succeeded'); }
      catch (e) { if (e.code !== 'helper-unavailable' && e.code !== 'unsupported-platform') throw e; }
      console.log('off');
    `], { encoding: "utf8", env: { ...process.env, PROC_SAFE_NATIVE: "off" } });
    expect(output.trim()).toBe("off");
  });
  test("Darwin calls throw on other platforms", () => {
    if (process.platform === "darwin") { expect(process.platform).toBe("darwin"); return; }
    expect(() => readProcessCoalition(process.pid)).toThrow(expect.objectContaining({ code: "unsupported-platform" }));
  });
});
