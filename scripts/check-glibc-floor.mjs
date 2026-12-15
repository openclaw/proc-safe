import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export function verifyGlibcFloor(symbols, floor) {
  assert.match(floor, /^\d+\.\d+$/, "glibc floor must be major.minor");
  const maximum = floor.split(".").map(BigInt);
  const found = new Set();
  for (const line of symbols.split("\n")) {
    // GNU objdump -T prints address, flags, section, size, version and symbol.
    const row = line.trim();
    const field = row.match(/^[\da-f]+\s+(?:[a-z!]+\s+)*\S+\s+[\da-f]+\s+(\S+)\s+\S/i)?.[1]
      ?? row.match(/^(\(?GLIBC_\S*)(?:\s+\S+)?$/)?.[1];
    if (field?.startsWith("GLIBC_") || field?.startsWith("(GLIBC_")) {
      found.add(field.startsWith("(") && field.endsWith(")") ? field.slice(1, -1) : field);
    }
  }
  const versions = [...found];
  assert.ok(versions.length > 0, "no glibc symbol versions found");
  for (const version of versions) {
    assert.match(version, /^GLIBC_\d+\.\d+(?:\.\d+)?$/, `unsupported glibc version: ${version}`);
    const parts = version.slice(6).split(".").map(BigInt);
    const supported = parts[0] < maximum[0] || (parts[0] === maximum[0] &&
      (parts[1] < maximum[1] || (parts[1] === maximum[1] && (parts[2] ?? 0n) === 0n)));
    assert.ok(supported, `${version} exceeds glibc ${floor}`);
  }
  return versions.sort();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [floor, ...files] = process.argv.slice(2);
  assert.ok(files.length > 0, "usage: check-glibc-floor.mjs <major.minor> <binary> [...]");
  for (const file of files) {
    const versions = verifyGlibcFloor(execFileSync("objdump", ["-T", file], { encoding: "utf8" }), floor);
    console.log(`${file}: ${versions.join(", ")} (floor ${floor})`);
  }
}
