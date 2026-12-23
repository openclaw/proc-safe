import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { nativeTargets, filesystemLauncherArtifact } from "../scripts/native-targets.mjs";
import { normalizePackResult } from "../scripts/npm-pack-result.mjs";
import { resolveNpmCli, runNpm } from "../scripts/npm-cli.mjs";

function fixture() {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-native-license-"));
  for (const file of ["scripts", "src/native-target.js", "package.json", "LICENSE", "THIRD_PARTY_NOTICES", "THIRD_PARTY_NOTICES.sources.json", "Cargo.lock", "Cargo.toml", "native/Cargo.toml", ".gitattributes"]) {
    cpSync(join(root, file), join(directory, file), { recursive: true });
  }
  mkdirSync(join(directory, "artifacts"));
  writeFileSync(join(directory, "empty-user-npmrc"), "");
  writeFileSync(join(directory, "empty-global-npmrc"), "");
  for (const target of nativeTargets) {
    mkdirSync(join(directory, "packages", target.label), { recursive: true });
    cpSync(join(root, "packages", target.label, "package.json"), join(directory, "packages", target.label, "package.json"));
    writeFileSync(join(directory, "artifacts", target.artifact), `fixture ${target.label}`);
    writeFileSync(join(directory, "packages", target.label, "LICENSE"), "stale license");
    writeFileSync(join(directory, "packages", target.label, "THIRD_PARTY_NOTICES"), "stale notices");
    const launcher = filesystemLauncherArtifact(target);
    if (launcher) writeFileSync(join(directory, "artifacts", launcher), `launcher ${target.label}`);
    if (target.os === "win32") {
      writeFileSync(join(directory, "artifacts", `proc-safe-spawn.${target.label}.exe`), `launcher ${target.label}`);
    }
  }
  return directory;
}

function assemble(directory: string) {
  execFileSync(process.execPath, [join(directory, "scripts/assemble-native-binaries.mjs")], { cwd: directory, timeout: 30_000 });
}

function packEnvironment(directory: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^npm_config_/i.test(key) && !["NODE_OPTIONS", "NPM_TOKEN", "NODE_AUTH_TOKEN"].includes(key),
  ));
  return {
    ...env,
    npm_config_cache: join(directory, "npm-cache"),
    npm_config_userconfig: join(directory, "empty-user-npmrc"),
    npm_config_globalconfig: join(directory, "empty-global-npmrc"),
  };
}

test("native assembly replaces stale licenses and includes them in all ten packed targets", async () => {
  const directory = fixture();
  try {
    assemble(directory);
    const license = readFileSync(join(directory, "LICENSE"));
    const notices = readFileSync(join(directory, "THIRD_PARTY_NOTICES"));
    const output = join(directory, "packed");
    mkdirSync(output);
    const npm = createRequire(resolveNpmCli());
    const tar = createRequire(npm.resolve("pacote"))("tar");
    for (const target of nativeTargets) {
      const cwd = join(directory, "packages", target.label);
      expect(readFileSync(join(cwd, "LICENSE"))).toEqual(license);
      expect(readFileSync(join(cwd, "THIRD_PARTY_NOTICES"))).toEqual(notices);
      expect(readFileSync(join(cwd, "proc-safe-native.node"), "utf8")).toBe(`fixture ${target.label}`);
      const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
      const raw = JSON.parse(runNpm(["pack", "--ignore-scripts", "--json", "--pack-destination", output], { cwd, env: packEnvironment(directory), encoding: "utf8", timeout: 30_000 }));
      const packed = normalizePackResult(raw, pkg.name, pkg.version);
      expect(packed.files.map(file => file.path)).toContain("LICENSE");
      expect(packed.files.map(file => file.path)).toContain("THIRD_PARTY_NOTICES");
      const contents = new Map<string, Buffer[]>();
      await tar.t({
        file: join(output, packed.filename), strict: true,
        filter: (name: string) => ["package/LICENSE", "package/THIRD_PARTY_NOTICES", "package/proc-safe-native.node"].includes(name),
        onentry(entry: NodeJS.ReadableStream & { path: string }) {
          expect(contents.has(entry.path)).toBe(false);
          const chunks: Buffer[] = [];
          contents.set(entry.path, chunks);
          entry.on("data", (chunk: Buffer) => chunks.push(chunk));
        },
      });
      expect(Buffer.concat(contents.get("package/LICENSE") ?? [])).toEqual(license);
      expect(Buffer.concat(contents.get("package/THIRD_PARTY_NOTICES") ?? [])).toEqual(notices);
      expect(Buffer.concat(contents.get("package/proc-safe-native.node") ?? []).toString()).toBe(`fixture ${target.label}`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 120_000);

test.skipIf(process.platform === "win32")("local native builds stage the same project license", () => {
  const directory = fixture();
  try {
    const output = join(directory, "target/x86_64-unknown-linux-gnu/release");
    const bin = join(directory, "bin");
    mkdirSync(output, { recursive: true });
    mkdirSync(bin);
    mkdirSync(join(directory, "native"), { recursive: true });
    writeFileSync(join(output, "libproc_safe_native.so"), "fixture native binding");
    writeFileSync(join(output, "proc-safe-filesystem-launch"), "fixture launcher");
    writeFileSync(join(bin, "cargo"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "cargo"), 0o755);
    execFileSync(process.execPath, [join(directory, "scripts/build-native.mjs"), "x86_64-unknown-linux-gnu"], {
      cwd: directory,
      env: { ...process.env, PATH: bin + delimiter + process.env.PATH },
      timeout: 30_000,
    });
    expect(readFileSync(join(directory, "packages/linux-x64-gnu/LICENSE"))).toEqual(readFileSync(join(directory, "LICENSE")));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([["LICENSE", "missing"], ["LICENSE", "stale"], ["THIRD_PARTY_NOTICES", "missing"], ["THIRD_PARTY_NOTICES", "stale"]])("release collection rejects %s (%s) on the last target before packing", (file, kind) => {
  const directory = fixture();
  try {
    assemble(directory);
    const license = join(directory, "packages", nativeTargets.at(-1)!.label, file);
    if (kind === "missing") rmSync(license);
    else writeFileSync(license, "stale license");
    const result = spawnSync(process.execPath, [join(directory, "scripts/check-release-packages.mjs"), "--npm-only"], {
      cwd: directory,
      env: packEnvironment(directory),
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(file);
    if (file === "THIRD_PARTY_NOTICES") expect(Buffer.byteLength(result.stderr)).toBeLessThan(8192);
    expect(readdirSync(join(directory, "release-artifacts"))).toEqual([]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});


test.each(["stdin", "eval"])("notice validator import stays passive from %s", (mode) => {
  const script = new URL("../scripts/third-party-notices.mjs", import.meta.url);
  const code = mode === "stdin"
    ? `import { checkThirdPartyNotices } from ${JSON.stringify(script.href)}; console.log(typeof checkThirdPartyNotices);`
    : "const { checkThirdPartyNotices } = await import(process.argv[1]); console.log(typeof checkThirdPartyNotices);";
  const args = mode === "stdin" ? ["--input-type=module", "-"] : ["--input-type=module", "--eval", code, script.href];
  const result = spawnSync(process.execPath, args, {
    input: mode === "stdin" ? code : undefined,
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe("function");
  expect(result.stderr).toBe("");
});

test.skipIf(process.platform === "win32")("notice CLI validates inputs through a symlinked directory", () => {
  const directory = fixture();
  try {
    const alias = join(directory, "linked-root");
    symlinkSync(directory, alias, "dir");
    const script = join(alias, "scripts/check-third-party-notices.mjs");
    const valid = spawnSync(process.execPath, [script], { cwd: alias, encoding: "utf8", timeout: 30_000 });
    expect(valid.status).toBe(0);
    expect(valid.stdout).toContain("Locked Rust source notices verified");
    const lock = join(directory, "Cargo.lock");
    writeFileSync(lock, Buffer.concat([readFileSync(lock), Buffer.from("\n")]));
    const invalid = spawnSync(process.execPath, [script], { cwd: alias, encoding: "utf8", timeout: 30_000 });
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("third-party notice input changed: Cargo.lock");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test.each([".gitattributes", "Cargo.lock", "Cargo.toml", "native/Cargo.toml", "scripts/native-targets.mjs"])("notice inventory rejects changed %s", (file) => {
  const directory = fixture();
  try {
    const path = join(directory, file);
    writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.from("\n")]));
    const result = spawnSync(process.execPath, [join(directory, "scripts/check-third-party-notices.mjs")], { cwd: directory, encoding: "utf8", timeout: 30_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`third-party notice input changed: ${file}`);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test.each(["notice bytes", "duplicate component"])("notice inventory rejects changed %s", (kind) => {
  const directory = fixture();
  try {
    if (kind === "notice bytes") {
      const path = join(directory, "THIRD_PARTY_NOTICES");
      writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.from("\n")]));
    } else {
      const path = join(directory, "THIRD_PARTY_NOTICES.sources.json");
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      manifest.components.push(manifest.components[0]);
      writeFileSync(path, JSON.stringify(manifest));
    }
    const result = spawnSync(process.execPath, [join(directory, "scripts/check-third-party-notices.mjs")], { cwd: directory, encoding: "utf8", timeout: 30_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/THIRD_PARTY_NOTICES differs|duplicate component notice/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("source package contains the same notices and provenance manifest", async () => {
  const directory = fixture();
  try {
    const output = join(directory, "packed");
    mkdirSync(output);
    const pkg = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    const result = JSON.parse(runNpm(["pack", "--ignore-scripts", "--json", "--pack-destination", output], { cwd: directory, env: packEnvironment(directory), encoding: "utf8", timeout: 30_000 }));
    const packed = normalizePackResult(result, pkg.name, pkg.version);
    const npm = createRequire(resolveNpmCli());
    const tar = createRequire(npm.resolve("pacote"))("tar");
    const contents = new Map<string, Buffer[]>();
    await tar.t({
      file: join(output, packed.filename), strict: true,
      filter: (name: string) => ["package/THIRD_PARTY_NOTICES", "package/THIRD_PARTY_NOTICES.sources.json"].includes(name),
      onentry(entry: NodeJS.ReadableStream & { path: string }) {
        expect(contents.has(entry.path)).toBe(false);
        const chunks: Buffer[] = []; contents.set(entry.path, chunks);
        entry.on("data", (chunk: Buffer) => chunks.push(chunk));
      },
    });
    for (const name of ["THIRD_PARTY_NOTICES", "THIRD_PARTY_NOTICES.sources.json"]) {
      expect(Buffer.concat(contents.get(`package/${name}`) ?? [])).toEqual(readFileSync(join(directory, name)));
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
