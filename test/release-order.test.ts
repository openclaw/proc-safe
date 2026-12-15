import { test, expect, vi } from "vitest";
import { releaseArchive } from "./fixtures/release-archive.js";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishReleasePackages } from "../scripts/publish-release-packages.mjs";
import { nativeTargets } from "../scripts/native-targets.mjs";

async function writeArtifacts(dir: string) {
  const entries = [];
  for (const name of ["@openclaw/proc-safe", ...nativeTargets.map(target => target.package)]) {
    entries.push(await releaseArchive(dir, name, "1.0.0"));
  }
  await writeFile(join(dir, "manifest.json"), JSON.stringify(entries));
  return entries;
}

test("swapped platform tarballs prevent every publication", async () => {
  const dir = await mkdtemp(join(tmpdir(), "proc-safe-release-"));
  const publish = vi.fn();
  try {
    const entries = await writeArtifacts(dir);
    const first = entries.at(-2)!;
    const last = entries.at(-1)!;
    [first.name, last.name] = [last.name, first.name];
    await writeFile(join(dir, "manifest.json"), JSON.stringify(entries));
    await expect(publishReleasePackages({ artifactsDir: dir, publish })).rejects.toThrow(/package/);
    expect(publish).not.toHaveBeenCalled();
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 30000);

test("all ten platforms verify before root, with at most two in flight", async () => {
  const dir = await mkdtemp(join(tmpdir(), "proc-safe-release-"));
  const complete: string[] = [];
  let active = 0;
  let maximum = 0;
  try {
    await writeArtifacts(dir);
    await publishReleasePackages({ artifactsDir: dir, publish: async ({ packageName }) => {
      if (packageName === "@openclaw/proc-safe") expect(complete).toHaveLength(10);
      maximum = Math.max(maximum, ++active);
      await new Promise(resolve => setImmediate(resolve));
      complete.push(packageName);
      active--;
    } });
    expect(maximum).toBe(2);
    expect(complete.at(-1)).toBe("@openclaw/proc-safe");
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 30000);

test("a failed platform prevents root publication", async () => {
  const dir = await mkdtemp(join(tmpdir(), "proc-safe-release-"));
  const calls: string[] = [];
  try {
    await writeArtifacts(dir);
    await expect(publishReleasePackages({ artifactsDir: dir, publish: async ({ packageName }) => {
      calls.push(packageName);
      throw new Error("verification failed");
    } })).rejects.toThrow("verification failed");
    expect(calls).not.toContain("@openclaw/proc-safe");
    expect(calls).toHaveLength(2);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 30000);
