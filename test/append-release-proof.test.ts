import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendReleaseProof, parseArguments } from "../scripts/append-release-proof.mjs";

const temporaryDirectories: string[] = [];

async function releaseFiles() {
  const directory = await mkdtemp(join(tmpdir(), "proc-safe-release-proof-test-"));
  temporaryDirectories.push(directory);
  const notesPath = join(directory, "notes.md");
  const manifestPath = join(directory, "manifest.json");
  await writeFile(notesPath, "# Release\n", "utf8");
  await writeFile(
    manifestPath,
    `${JSON.stringify([
      {
        name: "@openclaw/proc-safe",
        version: "9.9.9",
        integrity: "sha512-test",
        size: 42,
      },
    ])}\n`,
    "utf8",
  );
  return { manifestPath, notesPath };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("append-release-proof", () => {
  it("uses the shared verifier and appends verified registry evidence", async () => {
    const files = await releaseFiles();
    const proof = {
      attestationUrl: "https://registry.npmjs.org/-/npm/v1/attestations/proof",
      integrity: "sha512-verified",
      spec: "@openclaw/proc-safe@9.9.9",
      tarballUrl: "https://registry.npmjs.org/@openclaw/proc-safe/-/proc-safe-9.9.9.tgz",
    };
    const verifyPackage = vi.fn(async () => proof);
    const wait = vi.fn();

    await expect(
      appendReleaseProof({
        ...files,
        repository: "openclaw/proc-safe",
        retryDelaysMs: [5, 10],
        runId: "12345",
        verifyPackage,
        wait,
      }),
    ).resolves.toEqual([proof]);

    expect(verifyPackage).toHaveBeenCalledWith(
      expect.objectContaining({ name: "@openclaw/proc-safe", version: "9.9.9" }),
      expect.objectContaining({ retryDelaysMs: [5, 10], wait }),
    );
    const notes = await readFile(files.notesPath, "utf8");
    expect(notes).toContain("| Package | Registry tarball | Verified integrity | Provenance |");
    expect(notes).toContain("[verified attestation](https://registry.npmjs.org/-/npm/v1/attestations/proof)");
    expect(notes).toContain("https://github.com/openclaw/proc-safe/actions/runs/12345");
  });

  it("does not append incomplete proof when registry verification fails", async () => {
    const files = await releaseFiles();

    await expect(
      appendReleaseProof({
        ...files,
        repository: "openclaw/proc-safe",
        runId: "12345",
        verifyPackage: vi.fn(async () => {
          throw new Error("provenance did not verify");
        }),
      }),
    ).rejects.toThrow("provenance did not verify");
    await expect(readFile(files.notesPath, "utf8")).resolves.toBe("# Release\n");
  });

  it.each(["synchronous startup", "asynchronous rejection"])("drains the active verifier after %s failure", async kind => {
    let release!: () => void;
    const active = new Promise<void>(resolve => { release = resolve; });
    const failure = new Error("could not start verification");
    const verifyPackage = kind === "synchronous startup"
      ? vi.fn().mockReturnValueOnce(active).mockImplementationOnce(() => { throw failure; })
      : vi.fn().mockRejectedValueOnce(failure).mockReturnValueOnce(active);
    const appendFile = vi.fn();
    const verification = appendReleaseProof({
      manifestPath: "manifest.json", notesPath: "notes.md", repository: "example/project", runId: "1",
      readFile: () => JSON.stringify([{ name: "first" }, { name: "second" }, { name: "third" }]),
      verifyPackage, appendFile,
    });
    let settled = false;
    const observed = verification.catch((error: unknown) => { settled = true; return error; });
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(verifyPackage).toHaveBeenCalledTimes(2);
      expect(settled).toBe(false);
    } finally { release(); }
    expect(await observed).toBe(failure);
    expect(appendFile).not.toHaveBeenCalled();
  });

  it("rejects malformed manifests and parses exactly four CLI arguments", async () => {
    const files = await releaseFiles();
    await writeFile(files.manifestPath, "{}\n", "utf8");
    await expect(
      appendReleaseProof({ ...files, repository: "openclaw/proc-safe", runId: "12345" }),
    ).rejects.toThrow("release manifest must be a non-empty array");

    expect(parseArguments(["notes.md", "manifest.json", "openclaw/proc-safe", "12345"])).toEqual({
      manifestPath: "manifest.json",
      notesPath: "notes.md",
      repository: "openclaw/proc-safe",
      runId: "12345",
    });
    expect(() => parseArguments([])).toThrow("usage: append-release-proof");
    expect(() => parseArguments(["a", "b", "c", "d", "e"])).toThrow(
      "usage: append-release-proof",
    );
  });
});
