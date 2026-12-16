import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";
import { prepareFilesystemRestrictedLaunch } from "../src/filesystem-launch.js";

const options = { executable: process.execPath, readOnlyPaths: ["/"], readWritePaths: [] };

test.runIf(process.platform !== "linux")("filesystem launch refuses unsupported platforms", () => {
  expect(() => prepareFilesystemRestrictedLaunch(options)).toThrow(expect.objectContaining({ code: "unsupported-platform" }));
});

test.runIf(process.platform === "linux")("invalid paths and target environment fail before helper resolution", () => {
  for (const invalid of [
    { executable: "relative" },
    { readWritePaths: ["relative"] },
    { executable: "/app/\ud800" },
    { cwd: "/work/\udfff" },
    { readOnlyPaths: ["/read/\udc00"] },
    { readWritePaths: ["/write/\ud800"] },
    { args: ["prefix\udfff"] },
    { env: { ["TAG_\ud800"]: "value" } },
    { env: { TAG: "value\udfff" } },
    { args: ["nul\0argument"] },
    { env: { "": "value" } },
    { env: { "BAD=KEY": "value" } },
    { env: { VALID: "nul\0value" } },
  ]) {
    expect(() => prepareFilesystemRestrictedLaunch({ ...options, ...invalid })).toThrow(expect.objectContaining({ code: "invalid-argument" }));
  }
});

test.runIf(process.platform === "linux")("filesystem launch rejects malformed JavaScript inputs with a typed error", () => {
  for (const value of [null, {}, { ...options, executable: 7 }, { ...options, readOnlyPaths: "/" },
    { ...options, readWritePaths: [null] }, { ...options, args: "ab" }, { ...options, args: new Array(1) },
    { ...options, args: new Proxy([], { get: (_, key) => key === "length" ? Infinity : "value" }) },
    { ...options, readOnlyPaths: new Proxy([], { get: (_, key) => key === "length" ? -1 : "/path" }) },
    { ...options, env: { A: 7 } }, { ...options, cwd: false }]) {
    expect(() => prepareFilesystemRestrictedLaunch(value as typeof options)).toThrow(expect.objectContaining({ code: "invalid-argument" }));
  }
});

test.runIf(process.platform === "linux")("filesystem launch preserves failures when reading caller options", () => {
  const cause = new Error("observation failed");
  const fail = () => { throw cause; };
  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  for (const key of ["readOnlyPaths", "readWritePaths", "args", "cwd", "env", "executable"]) {
    const input = Object.defineProperty({ ...options }, key, { get: fail });
    expect(() => prepareFilesystemRestrictedLaunch(input)).toThrow(expect.objectContaining({ code: "operation-failed", cause }));
  }
  for (const key of ["readOnlyPaths", "readWritePaths", "args"]) {
    for (const property of ["length", "0"]) {
      const values = new Proxy(["/ok"], {
        get(target, field, receiver) { return field === property ? fail() : Reflect.get(target, field, receiver); },
      });
      expect(() => prepareFilesystemRestrictedLaunch({ ...options, [key]: values })).toThrow(expect.objectContaining({ code: "operation-failed", cause }));
    }
    expect(() => prepareFilesystemRestrictedLaunch({ ...options, [key]: revoked.proxy })).toThrow(expect.objectContaining({ code: "operation-failed", cause: expect.any(TypeError) }));
  }
  const env = Object.defineProperty({}, "A", { enumerable: true, get: fail });
  expect(() => prepareFilesystemRestrictedLaunch({ ...options, env })).toThrow(expect.objectContaining({ code: "operation-failed", cause }));
});

test.runIf(process.platform === "linux" && process.env.PROC_SAFE_NATIVE === "require")("real filesystem boundary, exec inheritance, shell rejection and failed setup on main and Worker", () => {
  const result = execFileSync(process.execPath, ["scripts/filesystem-launch-proof.mjs"], { encoding: "utf8", timeout: 10_000 });
  expect(result.trim()).toBe("filesystem launch: main and Worker passed");
});
