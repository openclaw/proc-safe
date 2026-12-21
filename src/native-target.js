// @ts-check
import { closeSync, openSync, readSync, readdirSync } from "node:fs";

/** @param {string} file */
function isMuslFilename(file) {
  return file.includes("libc.musl-") || file.includes("ld-musl-");
}

function isMuslFromReport() {
  try {
    if (!process.report || typeof process.report.getReport !== "function") return undefined;
    const report = /** @type {{header?: {glibcVersionRuntime?: string}, sharedObjects?: string[]}} */ (process.report.getReport());
    if (report.header?.glibcVersionRuntime) return false;
    if (report.sharedObjects?.some(isMuslFilename)) return true;
  } catch {
    // Continue with ELF and filesystem inspection.
  }
  return undefined;
}

function isMuslFromFilesystem() {
  for (const directory of ["/lib", "/usr/lib"]) {
    try {
      if (readdirSync(directory).some(isMuslFilename)) return true;
    } catch {
      // A missing or unreadable conventional library directory is inconclusive.
    }
  }
  return undefined;
}

/**
 * @param {Buffer} buffer
 * @param {number} offset
 * @param {2 | 4 | 8} bytes
 * @param {boolean} littleEndian
 */
function readUInt(buffer, offset, bytes, littleEndian) {
  if (offset < 0 || offset + bytes > buffer.length) return undefined;
  if (bytes === 2) return littleEndian ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset);
  if (bytes === 4) return littleEndian ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset);
  const value = littleEndian ? buffer.readBigUInt64LE(offset) : buffer.readBigUInt64BE(offset);
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
}

function isMuslFromElfInterpreter() {
  let fd;
  try {
    fd = openSync(process.execPath, "r");
    const header = Buffer.alloc(64);
    if (readSync(fd, header, 0, header.length, 0) < 52) return undefined;
    if (!header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return undefined;

    const elfClass = header[4];
    const dataEncoding = header[5];
    if ((elfClass !== 1 && elfClass !== 2) || (dataEncoding !== 1 && dataEncoding !== 2)) {
      return undefined;
    }
    const littleEndian = dataEncoding === 1;
    const is64Bit = elfClass === 2;
    const tableOffset = readUInt(header, is64Bit ? 32 : 28, is64Bit ? 8 : 4, littleEndian);
    const entrySize = readUInt(header, is64Bit ? 54 : 42, 2, littleEndian);
    const entryCount = readUInt(header, is64Bit ? 56 : 44, 2, littleEndian);
    if (
      tableOffset === undefined ||
      entrySize === undefined ||
      entryCount === undefined ||
      entrySize < (is64Bit ? 56 : 32) ||
      entryCount > 1024
    ) {
      return undefined;
    }

    const programHeader = Buffer.alloc(entrySize);
    for (let index = 0; index < entryCount; index += 1) {
      /** @type {number} */
      const offset = tableOffset + index * entrySize;
      if (readSync(fd, programHeader, 0, entrySize, offset) !== entrySize) return undefined;
      if (readUInt(programHeader, 0, 4, littleEndian) !== 3) continue;
      const interpreterOffset = readUInt(
        programHeader,
        is64Bit ? 8 : 4,
        is64Bit ? 8 : 4,
        littleEndian,
      );
      const interpreterSize = readUInt(
        programHeader,
        is64Bit ? 32 : 16,
        is64Bit ? 8 : 4,
        littleEndian,
      );
      if (
        interpreterOffset === undefined ||
        interpreterSize === undefined ||
        interpreterSize < 1 ||
        interpreterSize > 4096
      ) {
        return undefined;
      }
      const interpreter = Buffer.alloc(interpreterSize);
      if (
        readSync(fd, interpreter, 0, interpreterSize, interpreterOffset) !== interpreterSize
      ) {
        return undefined;
      }
      return isMuslFilename(interpreter.toString("utf8"));
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort detection must never turn close failure into import failure.
      }
    }
  }
  return undefined;
}

function isMusl() {
  for (const detector of [isMuslFromReport, isMuslFromElfInterpreter, isMuslFromFilesystem]) {
    const result = detector();
    if (result !== undefined) return result;
  }
  // Unknown Linux libc: try the glibc binary and let its require fail normally.
  return false;
}

export function isNativePlatform() {
  return ["darwin", "linux", "win32", "freebsd"].includes(process.platform)
    && ["x64", "arm64"].includes(process.arch);
}

export function nativeTargetLabel() {
  const { platform, arch } = process;
  const suffix = platform === "linux" ? (isMusl() ? "-musl" : "-gnu") : platform === "win32" ? "-msvc" : "";
  return `${platform}-${arch}${suffix}`;
}
