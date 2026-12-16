import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { assertLinuxTickBirth, assertLinuxTimeView } from "../scripts/identity-proof-assertions.mjs";
import { freshHostTick } from "../scripts/linux-epoch-clock.mjs";
import { proveLinuxEpoch } from "../scripts/linux-epoch-proof.mjs";

test("shifted-clock checks require an identity on every successful read", () => {
  const before = { pid: 73, parentPid: 1, startTimeSinceBootMicros: 10000, startTimeResolutionMicros: 10000, startTimeMicros: 30000 };
  const incomplete = () => { throw Object.assign(new Error("uncertain birth"), { code: "incomplete" }); };
  for (const mode of ["exact", "optional"]) {
    expect(() => assertLinuxTimeView(() => undefined, mode, before)).toThrow("expected an observed Linux process identity");
    expect(() => assertLinuxTimeView(() => before, mode, before)).not.toThrow();
  }
  expect(() => assertLinuxTimeView(incomplete, "exact", before)).toThrow("uncertain birth");
  expect(() => assertLinuxTimeView(incomplete, "optional", before)).not.toThrow();
  expect(() => assertLinuxTimeView(incomplete, "ambiguous", before)).not.toThrow();
  expect(() => assertLinuxTimeView(() => before, "ambiguous", before)).toThrow();
});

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
    writeFileSync(executable, '#!/bin/sh\nif [ "$#" -eq 0 ]; then echo \'{"boottimeMicros":0}\'; fi\n', { mode: 0o755 });
    await expect(proveLinuxEpoch(executable)).rejects.toThrow("without reporting readiness");
    writeFileSync(executable, [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "if (process.argv[2] !== 'hold') { console.log(JSON.stringify({ boottimeMicros: 0 })); } else {",
      "process.on('SIGTERM', () => setTimeout(() => { fs.writeFileSync(__filename + '.done', 'closed'); process.exit(0); }, 50));",
      "fs.closeSync(1);",
      "setTimeout(() => process.exit(2), 5000);",
      "}",
    ].join("\n"));
    await expect(proveLinuxEpoch(executable)).rejects.toThrow("without reporting readiness");
    expect(readFileSync(executable + ".done", "utf8")).toBe("closed");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("uses the spawn interval to distinguish raw host and namespace ticks", () => {
  for (const raw of [12000n, 12100n]) {
    expect(freshHostTick(raw, 100, 1_000_000_000n, 121_001_000, 121_002_000)).toBe(12000n);
  }
  expect(freshHostTick(12000n, 100, 5_000_000n, 120_006_000, 120_007_000)).toBe(12000n);
  expect(() => freshHostTick(12000n, 100, 5_000_000n, 120_001_000, 120_008_000)).toThrow("unique host birth tick");
  expect(() => freshHostTick(13000n, 100, 1_000_000_000n, 121_001_000, 121_002_000)).toThrow("unique host birth tick");
});
