import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { assertLinuxTickBirth } from "../scripts/identity-proof-assertions.mjs";
import { proveLinuxEpoch } from "../scripts/linux-epoch-proof.mjs";

test.each([
  [576460752305n, 100, 5764607523050000],
  [576460752311n, 1024, 562949953428710],
] as const)("checks the exact birth microsecond at %s ticks and %i Hz", (ticks, hz, micros) => {
  const identity = { startTimeSinceBootMicros: micros, startTimeResolutionMicros: 1_000_000 / hz };
  expect(() => assertLinuxTickBirth(identity, ticks, hz)).not.toThrow();
  const roundedEarly = Math.floor(Number(ticks) * 1_000_000 / hz);
  expect(roundedEarly).not.toBe(micros);
  expect(() => assertLinuxTickBirth({ ...identity, startTimeSinceBootMicros: roundedEarly }, ticks, hz)).toThrow();
});

test.runIf(process.platform === "linux")("joins a silent clock probe and reports acquisition failure", async () => {
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-clock-test-"));
  const executable = join(directory, "probe");
  try {
    await expect(proveLinuxEpoch(executable)).rejects.toMatchObject({ code: "ENOENT" });
    writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await expect(proveLinuxEpoch(executable)).rejects.toThrow("without reporting readiness");
    writeFileSync(executable, [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "process.on('SIGTERM', () => setTimeout(() => { fs.writeFileSync(__filename + '.done', 'closed'); process.exit(0); }, 50));",
      "fs.closeSync(1);",
      "setTimeout(() => process.exit(2), 5000);",
    ].join("\n"));
    await expect(proveLinuxEpoch(executable)).rejects.toThrow("without reporting readiness");
    expect(readFileSync(executable + ".done", "utf8")).toBe("closed");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
