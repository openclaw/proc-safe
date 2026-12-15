import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "vitest";
import { releaseArchive } from "./fixtures/release-archive.js";

test("npm runs through the selected Node even when PATH points at another runtime", () => {
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-npm-path-"));
  // The helper belongs to Node-driven release scripts, including when Vitest runs on Bun.
  const node = execFileSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).trim();
  try {
    for (const command of ["node", "npm"]) {
      const path = join(directory, command + (process.platform === "win32" ? ".cmd" : ""));
      writeFileSync(path, process.platform === "win32" ? "@exit /b 91\r\n" : "#!/bin/sh\nexit 91\n");
      chmodSync(path, 0o755);
    }
    const helper = new URL("../scripts/npm-cli.mjs", import.meta.url).href;
    const output = execFileSync(node, ["--input-type=module", "-e",
      `import { runNpm } from ${JSON.stringify(helper)}; process.stdout.write(runNpm(["--version"], { encoding: "utf8" }));`], {
      encoding: "utf8",
      env: { ...process.env, PATH: directory + delimiter + (process.env.PATH ?? "") },
      timeout: 15_000,
    });
    expect(String(output).trim()).toMatch(/^\d+\.\d+\.\d+$/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a Bun caller inspects archives with npm from the separate Node installation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-archive-npm-"));
  try {
    const node = execFileSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).trim();
    if (process.platform !== "win32") symlinkSync(node, join(directory, "node"));
    const artifact = await releaseArchive(directory, "fixture-package", "1.2.3");
    const inspector = new URL("../scripts/inspect-release-archive.mjs", import.meta.url).href;
    const runner = join(directory, "inspect.mjs");
    writeFileSync(runner, `
      import { inspectReleaseArchive } from ${JSON.stringify(inspector)};
      Object.defineProperty(process.versions, "bun", { value: "fixture" });
      Object.defineProperty(process, "execPath", { value: process.argv[2] });
      console.log(JSON.stringify(await inspectReleaseArchive(...process.argv.slice(3))));
    `);
    const result = execFileSync(node, [runner, join(directory, "bun.exe"), join(directory, artifact.filename),
      join(directory, "cache"), artifact.integrity], {
      env: { ...process.env, PATH: process.platform === "win32" ? dirname(node) : directory,
        npm_execpath: join(directory, "pnpm.cjs") },
      encoding: "utf8", timeout: 15_000,
    });
    expect(JSON.parse(result)).toEqual({ name: artifact.name, version: artifact.version });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a Bun caller launched by pnpm runs the npm CLI from the Node installation", () => {
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-bun-npm-"));
  try {
    const helper = new URL("../scripts/npm-cli.mjs", import.meta.url).href;
    const code = `
      const { runNpm } = await import(${JSON.stringify(helper)});
      Object.defineProperty(process.versions, "bun", { value: "fixture" });
      Object.defineProperty(process, "execPath", { value: process.argv[1] });
      process.stdout.write(runNpm(["--version"], { encoding: "utf8" }));
    `;
    const result = execFileSync("node", ["--input-type=module", "-e", code, join(directory, "bun.exe")], {
      encoding: "utf8", env: { ...process.env, npm_execpath: join(directory, "pnpm.cjs") },
      timeout: 15000,
    });
    expect(result.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
