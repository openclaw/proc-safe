import { test, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { samplePageCacheResidency } from "../src/diagnostics.js";
import { spawnRawWithoutConsole } from "../src/test-support.js";

test.each([-1, 1.5, NaN, Infinity, 0x80000000])("diagnostics rejects invalid fd %s", fd => {
  expect(() => samplePageCacheResidency(fd, { maxPages: 1 })).toThrow(expect.objectContaining({ code: "invalid-argument" }));
});
test.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("diagnostics rejects invalid budget %s", maxPages => {
  expect(() => samplePageCacheResidency(0, { maxPages })).toThrow(expect.objectContaining({ code: "invalid-argument" }));
});
test("residency preserves a throwing budget getter after validating the descriptor", () => {
  const cause = Symbol("budget");
  let reads = 0;
  const options = { get maxPages(): number { reads++; throw cause; } };
  expect(() => samplePageCacheResidency(-1, options)).toThrow(expect.objectContaining({ code: "invalid-argument" }));
  expect(reads).toBe(0);
  expect(() => samplePageCacheResidency(0, options)).toThrow(expect.objectContaining({ code: "operation-failed", cause }));
  expect(reads).toBe(1);
});
test("raw spawn rejects NUL-containing arguments", () => {
  expect(() => spawnRawWithoutConsole({ executable: "node", args: ["a\0b"] })).toThrow(expect.objectContaining({ code: "invalid-argument" }));
});
test("raw spawn rejects text that changes during native encoding", () => {
  for (const text of ["\ud800", "\udfff"]) {
    for (const options of [{ executable: text }, { executable: "fixture", cwd: text },
      { executable: "fixture", args: [text] }]) {
      expect(() => spawnRawWithoutConsole(options)).toThrow(expect.objectContaining({ code: "invalid-argument" }));
    }
  }
});
test.each([-1, 1.5, NaN, Infinity, 0x100000000])("raw spawn rejects invalid array length %s before reading slots", length => {
  const args = new Proxy<string[]>([], { get(_target, key) {
    if (key === "length") return length;
    throw new Error("unexpected argument access");
  } });
  expect(() => spawnRawWithoutConsole({ executable: "fixture", args }))
    .toThrow(expect.objectContaining({ code: "invalid-argument" }));
});
test("raw spawn rejects a missing argument before platform or native access", () => {
  expect(() => spawnRawWithoutConsole({ executable: "node", args: new Array<string>(1) }))
    .toThrow(expect.objectContaining({ code: "invalid-argument" }));
});
test("disabled P2 capabilities never load native code", () => {
  const result = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    process.dlopen = () => { throw new Error('disabled addon loaded'); };
    const diagnostics = await import('./dist/diagnostics.js');
    const fixtures = await import('./dist/test-support.js');
    assert.equal(diagnostics.isSupported(), false);
    assert.equal(fixtures.isSupported(), false);
    const code = process.platform === 'linux' ? 'helper-unavailable' : 'unsupported-platform';
    assert.throws(() => diagnostics.samplePageCacheResidency(0, { maxPages: 1 }), { code });
  `], { encoding: "utf8", env: { ...process.env, PROC_SAFE_NATIVE: "off" } });
  expect(result).toBe("");
});
test.runIf(process.env.PROC_SAFE_NATIVE === "require")("real diagnostics and fixture boundaries on main and Worker", () => {
  const result = execFileSync(process.execPath, ["scripts/p2-proof.mjs"], { encoding: "utf8", timeout: 10000 });
  expect(JSON.parse(result)).toMatchObject({ platform: process.platform, arch: process.arch, passed: process.platform === "linux" ? 6 : process.platform === "win32" ? 4 : 2 });
});

test("raw spawn preserves throwing option and argument reads before native access", () => {
  const cause = new Error("fixture getter");
  const fail = (): never => { throw cause; };
  const badArray = Proxy.revocable([], {});
  badArray.revoke();
  const options = [
    { get executable(): string { return fail(); } },
    { executable: "fixture", get args(): string[] { return fail(); } },
    { executable: "fixture", get cwd(): string { return fail(); } },
    { executable: "fixture", args: new Proxy(["arg"], { get(a, k, r) { return k === "length" ? fail() : Reflect.get(a,k,r); } }) },
    { executable: "fixture", args: new Proxy(["arg"], { get(a, k, r) { return k === "0" ? fail() : Reflect.get(a,k,r); } }) },
  ];
  for (const input of options) {
    expect(() => spawnRawWithoutConsole(input)).toThrow(expect.objectContaining({ code: "operation-failed", cause }));
  }
  expect(() => spawnRawWithoutConsole({ executable: "fixture", args: badArray.proxy }))
    .toThrow(expect.objectContaining({ code: "operation-failed", cause: expect.any(TypeError) }));
});
