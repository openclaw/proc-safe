import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { REGISTRY_JSON_MAX_BYTES, REGISTRY_TARBALL_MAX_BYTES } from "./npm-registry-verification.mjs";

function readRegularFile(path, maximum, expectedSize) {
  // A FIFO can block even before fstat if opened without O_NONBLOCK.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("release input must be a regular file");
    if (!Number.isSafeInteger(stat.size) || stat.size > maximum) throw new Error("release input exceeds size limit");
    if (expectedSize !== undefined && stat.size !== expectedSize) throw new Error("artifact size does not match release manifest");
    const bytes = Buffer.allocUnsafe(stat.size);
    let count = 0;
    while (count < bytes.length) {
      const n = readSync(fd, bytes, count, bytes.length - count, null);
      if (!n) throw new Error("release input shrank during read");
      count += n;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, null)) throw new Error("release input grew during read");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function readManifestText(path) {
  return readRegularFile(path, REGISTRY_JSON_MAX_BYTES).toString("utf8");
}

export function readArchiveBytes(path, expectedSize) {
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || expectedSize > REGISTRY_TARBALL_MAX_BYTES) {
    throw new Error("release manifest has invalid artifact size");
  }
  return readRegularFile(path, REGISTRY_TARBALL_MAX_BYTES, expectedSize);
}
