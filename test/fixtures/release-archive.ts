import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function releaseArchive(directory: string, name: string, version: string) {
  const filename = `${name.replace("@", "").replace("/", "-")}-${version}.tgz`;
  await mkdir(join(directory, "package"), { recursive: true });
  await writeFile(join(directory, "package/package.json"), JSON.stringify({ name, version }));
  execFileSync("tar", ["-czf", filename, "package/package.json"], { cwd: directory });
  const bytes = await readFile(join(directory, filename));
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  return { name, version, filename, size: bytes.length, integrity };
}
