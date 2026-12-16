import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";

test("runtime and packaging agree when the Linux report lacks a libc version", () => {
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { hostNativeTarget } from "./scripts/native-targets.mjs";
    const dir = mkdtempSync(join(tmpdir(), "proc-safe-elf-"));
    try {
      const path = join(dir, "runtime");
      Object.defineProperty(process, "platform", {value: "linux"});
      Object.defineProperty(process, "arch", {value: "x64"});
      Object.defineProperty(process, "execPath", {value: path});
      Object.defineProperty(process, "report", {value: {getReport: () => ({header: {}, sharedObjects: []})}});
      for (const [loader, libc] of [["/lib64/ld-linux-x86-64.so.2","gnu"],["/lib/ld-musl-x86_64.so.1","musl"]]) {
        const image = Buffer.alloc(121 + loader.length);
        image.set([0x7f, 69, 76, 70, 2, 1]);
        image.writeBigUInt64LE(64n,32);
        image.writeUInt16LE(56,54);
        image.writeUInt16LE(1,56);
        image.writeUInt32LE(3,64);
        image.writeBigUInt64LE(120n,72);
        image.writeBigUInt64LE(BigInt(loader.length + 1),96);
        image.write(loader,120);
        writeFileSync(path,image);
        const {getNativeDiagnostic} = await import("./dist/native.js?" + libc);
        const label = "linux-x64-" + libc;
        assert.equal(getNativeDiagnostic().target,label);
        assert.equal(hostNativeTarget()?.label,label);
      }
      console.log("verified");
    } finally { rmSync(dir, {recursive:true, force:true}); }
  `], {encoding:"utf8"});
  expect(output.trim()).toBe("verified");
});
