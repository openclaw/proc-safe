import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";

test.runIf(process.platform === "darwin" && process.env.PROC_SAFE_NATIVE === "require")("protected Darwin identity matches the exact kernel birth on main and Worker", () => {
  expect(execFileSync(process.execPath, ["scripts/darwin-kernel-identity-proof.mjs"], { encoding: "utf8", timeout: 15_000 }))
    .toContain("protected Darwin kernel identities verified on main and Worker");
});

test.runIf(process.platform === "darwin" && process.env.PROC_SAFE_NATIVE === "require")("a missing coalition observation for a live PID stays incomplete on main and Worker", () => {
  // The runtime can inspect itself during module loading. The queried PID belongs to this test process.
  const profile = "(version 1)(allow default)(deny process-info* (with errno ESRCH))(allow process-info* (target self))";
  expect(execFileSync("/usr/bin/sandbox-exec", ["-p", profile,
    process.execPath, "scripts/darwin-coalition-proof.mjs", String(process.pid)], { encoding: "utf8", timeout: 15_000 }))
    .toContain("live PID coalition observation stayed incomplete on main and Worker");
});
