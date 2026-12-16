import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { releaseArchive } from "./fixtures/release-archive.js";

function npmEnvironment(cli: string, inherited = process.env) {
  // Windows child processes keep the first spelling of each key after sorting.
  const env = Object.fromEntries(Object.entries(inherited).filter(([key]) => key.toLowerCase() !== "npm_execpath"));
  return { ...env, npm_execpath: cli };
}

test("the pack check rejects a different version in either npm result format", () => {
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-pack-version-"));
  try {
    const pkg = { name: "@example/package", version: "1.2.3" };
    writeFileSync(join(directory, "package.json"), JSON.stringify(pkg));
    const report = { ...pkg, version: "1.2.2", filename: "package.tgz", files: [] };
    const cli = join(directory, "npm-cli.js");
    const check = fileURLToPath(new URL("../scripts/check-pack.mjs", import.meta.url));
    for (const result of [[report], { [pkg.name]: report }]) {
      writeFileSync(cli, `console.log(JSON.stringify(${JSON.stringify(result)}));`);
      const child = spawnSync("node", [check], { cwd: directory, env: npmEnvironment(cli), encoding: "utf8" });
      expect(child.status).toBe(1);
      expect(child.stderr).toContain("npm pack result for @example/package must describe version 1.2.3");
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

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

test("a relative npm CLI stays with the caller when the child changes directory", () => {
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-npm-cwd-"));
  try {
    const work = join(directory, "work");
    mkdirSync(work);
    writeFileSync(join(directory, "npm-cli.js"), "console.log('selected')");
    const other = join(work, "npm-cli.js");
    writeFileSync(other, "console.log('other')");
    const env = npmEnvironment("./npm-cli.js", { ...process.env, NPM_EXECPATH: other });
    expect(Object.keys(env).filter(key => key.toLowerCase() === "npm_execpath")).toEqual(["npm_execpath"]);
    const helper = new URL("../scripts/npm-cli.mjs", import.meta.url).href;
    const result = execFileSync("node", ["--input-type=module", "-e",
      `import { runNpm } from ${JSON.stringify(helper)}; process.stdout.write(runNpm([], { cwd: "work" }));`], {
      cwd: directory, env, encoding: "utf8",
    });
    expect(result.trim()).toBe("selected");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a directory named npm-cli.js falls through to the bundled CLI file", () => {
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-npm-file-"));
  try {
    const decoy = join(directory, "npm-cli.js");
    mkdirSync(decoy);
    writeFileSync(join(decoy, "index.js"), "console.log('directory')");
    const bundled = join(directory, "lib", "node_modules", "npm", "bin", "npm-cli.js");
    mkdirSync(dirname(bundled), { recursive: true });
    writeFileSync(bundled, "console.log('bundled')");
    const helper = new URL("../scripts/npm-cli.mjs", import.meta.url).href;
    const result = execFileSync("node", ["--input-type=module", "-e",
      `import { resolveNpmCli } from ${JSON.stringify(helper)}; console.log(resolveNpmCli(process.argv[1]));`,
      join(directory, "bin", "node")], { env: npmEnvironment(decoy), encoding: "utf8" });
    expect(result.trim()).toBe(realpathSync.native(bundled));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a missing component cannot select a different npm CLI", () => {
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-npm-missing-"));
  try {
    writeFileSync(join(directory, "npm-cli.js"), "console.log('unrelated')");
    const helper = new URL("../scripts/npm-cli.mjs", import.meta.url).href;
    const result = execFileSync("node", ["--input-type=module", "-e",
      `import { runNpm } from ${JSON.stringify(helper)}; process.stdout.write(runNpm(["--version"]));`], {
      cwd: directory, env: npmEnvironment("./missing/../npm-cli.js"), encoding: "utf8",
      timeout: 15_000,
    });
    expect(result.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("the archive reader finds bundled dependencies through a linked npm installation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-linked-npm-"));
  try {
    const helper = new URL("../scripts/npm-cli.mjs", import.meta.url).href;
    const npm = execFileSync("node", ["--input-type=module", "-e",
      `import { resolveNpmCli } from ${JSON.stringify(helper)}; console.log(resolveNpmCli());`],
    { encoding: "utf8", env: npmEnvironment("") }).trim();
    const link = join(directory, "linked-bin");
    symlinkSync(dirname(npm), link, process.platform === "win32" ? "junction" : "dir");
    const artifact = await releaseArchive(directory, "linked-fixture", "1.0.0");
    const inspector = new URL("../scripts/inspect-release-archive.mjs", import.meta.url).href;
    const runner = join(directory, "inspect-linked.mjs");
    writeFileSync(runner, `import { inspectReleaseArchive } from ${JSON.stringify(inspector)};
      console.log(JSON.stringify(await inspectReleaseArchive(...process.argv.slice(2))));`);
    const result = execFileSync("node", [runner, join(directory, artifact.filename), join(directory, "cache"), artifact.integrity], {
      env: npmEnvironment(join(link, "npm-cli.js")), encoding: "utf8", timeout: 15_000,
    });
    expect(JSON.parse(result)).toEqual({ name: artifact.name, version: artifact.version });
  } finally { rmSync(directory, { recursive: true, force: true }); }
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
      env: { ...npmEnvironment(join(directory, "pnpm.cjs")), PATH: process.platform === "win32" ? dirname(node) : directory },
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
      encoding: "utf8", env: npmEnvironment(join(directory, "pnpm.cjs")),
      timeout: 15000,
    });
    expect(result.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
