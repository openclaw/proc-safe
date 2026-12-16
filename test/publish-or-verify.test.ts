import * as archive from "../scripts/inspect-release-archive.mjs";
import { releaseArchive } from "./fixtures/release-archive.js";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { gzipSync } from "node:zlib";
import { resolveNpmCli } from "../scripts/npm-cli.mjs";
import { sha512Integrity } from "../scripts/npm-registry-verification.mjs";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  REGISTRY_RETRY_DELAYS_MS,
  loadReleaseArtifact,
  parseArguments,
  publishOrVerify,
} from "../scripts/publish-or-verify.mjs";

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, rmSync: vi.fn(fs.rmSync) };
});

const temporaryDirectories: string[] = [];

async function releaseArtifact(overrides: Record<string, unknown> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "proc-safe-publish-test-"));
  temporaryDirectories.push(directory);
  const archive = await releaseArchive(directory, "@openclaw/proc-safe", "9.9.9");
  await writeFile(
    join(directory, "manifest.json"),
    `${JSON.stringify([
      {
        ...archive,
        ...overrides,
      },
    ])}\n`,
  );
  return { ...archive, directory };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("publish-or-verify", () => {
  it("rejects artifact bytes that differ from the validated manifest", async () => {
    const artifact = await releaseArtifact();
    await writeFile(join(artifact.directory, artifact.filename), Buffer.alloc(artifact.size));

    await expect(loadReleaseArtifact("@openclaw/proc-safe", artifact.directory)).rejects.toThrow(
      "artifact bytes do not match release manifest",
    );
  });

  it("rejects artifact size mismatches and paths escaping the artifact directory", async () => {
    const wrongSize = await releaseArtifact({ size: 1 });
    await expect(loadReleaseArtifact("@openclaw/proc-safe", wrongSize.directory)).rejects.toThrow(
      "artifact size does not match release manifest",
    );

    const escaped = await releaseArtifact({ filename: "../outside.tgz" });
    await expect(loadReleaseArtifact("@openclaw/proc-safe", escaped.directory)).rejects.toThrow(
      "release artifact escapes artifacts directory",
    );
  });

  it("rejects oversized local inputs before archive inspection", async () => {
    const artifact = await releaseArtifact();
    const path = join(artifact.directory, artifact.filename);
    await truncate(path, 128 * 1024 * 1024 + 1);
    await expect(loadReleaseArtifact(artifact.name, artifact.directory)).rejects.toThrow("exceeds size limit");
    await truncate(join(artifact.directory, "manifest.json"), 4 * 1024 * 1024 + 1);
    await expect(loadReleaseArtifact(artifact.name, artifact.directory)).rejects.toThrow("exceeds size limit");
  });

  it.skipIf(process.platform === "win32")("rejects a FIFO archive or manifest without waiting for a writer", async () => {
    const artifact = await releaseArtifact();
    const module = new URL("../scripts/publish-or-verify.mjs", import.meta.url).href;
    const probe = `import {loadReleaseArtifact} from ${JSON.stringify(module)};
      try { await loadReleaseArtifact(process.argv[1], process.argv[2]); process.exitCode = 1; }
      catch (error) { console.log(error.message); }`;
    for (const filename of [artifact.filename, "manifest.json"]) {
      const path = join(artifact.directory, filename);
      await rm(path);
      execFileSync("mkfifo", [path]);
      const result = spawnSync("node", ["--input-type=module", "-e", probe, artifact.name, artifact.directory],
        { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("must be a regular file");
    }
  });

  it("rejects a mismatched embedded version before registry verification", async () => {
    const artifact = await releaseArtifact({ version: "9.9.8" });
    const verifyPackage = vi.fn();
    const spawnNpm = vi.fn();
    await expect(publishOrVerify({ packageName: artifact.name, artifactsDir: artifact.directory,
      verifyPackage, spawnNpm })).rejects.toThrow("version");
    expect(verifyPackage).not.toHaveBeenCalled();
    expect(spawnNpm).not.toHaveBeenCalled();
  });

  it("rejects duplicate and aliased root manifests in either archive order", async () => {
    const artifact = await releaseArtifact();
    const npm = createRequire(resolveNpmCli());
    const tar = createRequire(npm.resolve("pacote"))("tar");
    const content = Buffer.from(JSON.stringify({ name: artifact.name, version: artifact.version }));
    const record = (path: string, pax?: string) => {
      const header = new tar.Header({ path, type: "File", mode: 0o644, size: content.length });
      header.encode();
      return Buffer.concat([...(pax ? [new tar.Pax({ path: pax }).encode()] : []), header.block,
        content, Buffer.alloc((512 - content.length % 512) % 512)]);
    };
    const canonical = record("package/package.json");
    const verifyPackage = vi.fn();
    const spawnNpm = vi.fn();
    async function useEntries(entries: Buffer[]) {
      const bytes = gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
      await writeFile(join(artifact.directory, artifact.filename), bytes);
      await writeFile(join(artifact.directory, "manifest.json"), JSON.stringify([
        { ...artifact, size: bytes.length, integrity: sha512Integrity(bytes) },
      ]));
    }
    for (const alias of [canonical, record("other/Package.JSON"), record("package/unrelated", "other/./package.json"),
      record("prefix\\sub/package.json"), record("package/C:C:package.json"), record("package/package.j\u017fon")]) {
      for (const entries of [[alias, canonical], [canonical, alias]]) {
        await useEntries(entries);
        await expect(publishOrVerify({ packageName: artifact.name, artifactsDir: artifact.directory,
          verifyPackage, spawnNpm })).rejects.toThrow("exactly one canonical package manifest");
      }
    }
    expect(verifyPackage).not.toHaveBeenCalled();
    expect(spawnNpm).not.toHaveBeenCalled();
    await useEntries([canonical, record("package///sub/dir/package.json")]);
    await expect(loadReleaseArtifact(artifact.name, artifact.directory)).resolves.toMatchObject({ name: artifact.name });
  }, 30_000);

  it("stops a stalled offline archive check before registry access", async () => {
    const artifact = await releaseArtifact();
    const stalledCli = join(artifact.directory, "npm-cli.js");
    const fixture = join(artifact.directory, "node_modules/pacote");
    const marker = join(artifact.directory, "inspection-started");
    await mkdir(fixture, { recursive: true });
    const npm = createRequire(resolveNpmCli());
    const tar = createRequire(npm.resolve("pacote")).resolve("tar");
    await mkdir(join(artifact.directory, "node_modules/tar"));
    await writeFile(join(artifact.directory, "node_modules/tar/index.js"), `module.exports = require(${JSON.stringify(tar)});`);
    await writeFile(stalledCli, "");
    await writeFile(join(fixture, "index.js"),
      `exports.manifest = () => { require("node:fs").writeFileSync(${JSON.stringify(marker)}, "inspect");
        setInterval(() => {}, 1000); return new Promise(() => {}); };`);
    vi.stubEnv("npm_execpath", stalledCli);
    const inspect = archive.inspectReleaseArchive;
    const inspection = vi.spyOn(archive, "inspectReleaseArchive").mockImplementationOnce((path, cache, integrity) =>
      inspect(path, cache, integrity, 1500));
    const verifyPackage = vi.fn();
    const spawnNpm = vi.fn();
    try {
      await expect(publishOrVerify({ packageName: artifact.name, artifactsDir: artifact.directory,
        verifyPackage, spawnNpm })).rejects.toMatchObject({ code: "ETIMEDOUT" });
      expect(await readFile(marker, "utf8")).toBe("inspect");
      expect(inspection).toHaveBeenCalledOnce();
      expect(verifyPackage).not.toHaveBeenCalled();
      expect(spawnNpm).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      inspection.mockRestore();
    }
  });

  it("publishes the exact validated tarball after a missing-version result", async () => {
    const artifact = await releaseArtifact();
    const original = resolve(artifact.directory, artifact.filename);
    const expected = await readFile(original);
    let staged = "";
    const spawnNpm = vi.fn((_name: string, args: string[]) => {
      staged = args[1]!;
      expect(staged).not.toBe(original);
      expect(readFileSync(staged)).toEqual(expected);
      return { status: 0 };
    });
    const proof = { byteEvidence: "packument-integrity" };
    const verifyPackage = vi.fn(async (_entry, options) => {
      await rm(original);
      await options.onVersionMissing();
      return proof;
    });
    const log = vi.fn();

    await expect(
      publishOrVerify({
        packageName: "@openclaw/proc-safe",
        artifactsDir: artifact.directory,
        log,
        spawnNpm,
        verifyPackage,
      }),
    ).resolves.toBe(proof);

    expect(spawnNpm).toHaveBeenCalledWith(
      "npm",
      ["publish", staged, "--access", "public", "--provenance"],
      { stdio: "inherit" },
    );
    expect(existsSync(staged)).toBe(false);
    expect(log).toHaveBeenCalledWith(
      "verified @openclaw/proc-safe@9.9.9 byte identity, registry signature, and provenance (packument-integrity)",
    );
  });

  it("reports cleanup failure separately after a successful publication and verification", async () => {
    const artifact = await releaseArtifact();
    const log = vi.fn();
    const spawnNpm = vi.fn(() => ({ status: 0 }));
    const verifyPackage = vi.fn(async (_entry, options) => {
      await options.onVersionMissing();
      vi.mocked(rmSync).mockImplementationOnce(path => {
        temporaryDirectories.push(String(path));
        throw new Error("cleanup denied");
      });
      return { byteEvidence: "canonical-tarball" };
    });
    await expect(publishOrVerify({ packageName: artifact.name, artifactsDir: artifact.directory,
      verifyPackage, spawnNpm, log })).resolves.toMatchObject({ byteEvidence: "canonical-tarball" });
    expect(spawnNpm).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("cleanup denied"));
  });

  it("does not republish an existing verified version", async () => {
    const artifact = await releaseArtifact();
    const spawnNpm = vi.fn(() => ({ status: 0 }));
    const verifyPackage = vi.fn(async () => ({ byteEvidence: "canonical-tarball" }));

    await publishOrVerify({
      packageName: "@openclaw/proc-safe",
      artifactsDir: artifact.directory,
      spawnNpm,
      verifyPackage,
    });

    expect(spawnNpm).not.toHaveBeenCalled();
  });

  it.each([
    [{ error: new Error("spawn failed"), status: null }, "npm publish could not start"],
    [{ status: 17 }, "npm publish exited 17"],
  ])("reports publish failure while continuing registry verification", async (publishResult, summary) => {
    const artifact = await releaseArtifact();
    const verifyPackage = vi.fn(async (_entry, options) => {
      await options.onVersionMissing();
      throw new Error("registry verification exhausted 2 attempts");
    });

    await expect(
      publishOrVerify({
        packageName: "@openclaw/proc-safe",
        artifactsDir: artifact.directory,
        spawnNpm: vi.fn(() => publishResult),
        verifyPackage,
      }),
    ).rejects.toThrow(`${summary}; registry did not verify @openclaw/proc-safe@9.9.9`);
  });

  it("exhausts the configured attempts, publishes once, and preserves the final reason", async () => {
    const artifact = await releaseArtifact();
    const fetchImpl = vi.fn(async () => new Response("missing", { status: 404 }));
    const spawnNpm = vi.fn(() => ({ status: 0 }));
    const wait = vi.fn(async () => undefined);

    await expect(
      publishOrVerify({
        packageName: "@openclaw/proc-safe",
        artifactsDir: artifact.directory,
        fetchImpl,
        retryDelaysMs: [5, 10],
        spawnNpm,
        wait,
      }),
    ).rejects.toThrow(
      "npm publish exited 0; registry did not verify @openclaw/proc-safe@9.9.9: registry verification exhausted 3 attempts",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(spawnNpm).toHaveBeenCalledOnce();
    expect(wait.mock.calls.map(([delay]) => delay)).toEqual([5, 10]);
  });

  it("parses CLI arguments and retains the production retry budget", () => {
    expect(parseArguments(["--package", "@openclaw/proc-safe", "--artifacts", "proof"])).toEqual({
      artifactsDir: resolve("proof"),
      packageName: "@openclaw/proc-safe",
    });
    expect(parseArguments([])).toEqual({
      artifactsDir: resolve("release-artifacts"),
      packageName: undefined,
    });
    expect(() => parseArguments(["--package"])).toThrow("invalid argument: --package");
    expect(() => parseArguments(["--unknown", "value"])).toThrow("invalid argument: --unknown");
    expect(REGISTRY_RETRY_DELAYS_MS.reduce((total, delay) => total + delay, 0)).toBe(530_000);
  });
});
