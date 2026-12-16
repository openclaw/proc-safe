import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { removeProofDirectory } from "../scripts/remove-proof-directory.mjs";
import { stageWindowsTokenProof } from "../scripts/stage-windows-token-proof.mjs";

const env = { ...process.env };
delete env.NODE_OPTIONS;
delete env.NODE_PATH;

test("staged Windows token capability fails explicitly when disabled on main and Worker", async () => {
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-token-disabled-"));
  try {
    const proof = stageWindowsTokenProof(directory);
    const result = JSON.parse(execFileSync(process.execPath, [proof, "--disabled"], {
      cwd: directory, encoding: "utf8", timeout: 10_000, env: { ...env, PROC_SAFE_NATIVE: "off" },
    }));
    expect(result).toEqual({ main: "unavailable", worker: "unavailable" });
  } finally {
    await removeProofDirectory(directory);
  }
});

test.runIf(process.env.PROC_SAFE_NATIVE === "require")("real AppContainer facts and denied tokens on main and Worker", () => {
  const result = JSON.parse(execFileSync(process.execPath, ["scripts/windows-token-proof.mjs"], {
    encoding: "utf8", timeout: 70_000, env,
  }));
  expect(result).toMatchObject({ platform: process.platform, passed: process.platform === "win32" ? 4 : 2 });
});
