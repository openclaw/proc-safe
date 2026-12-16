import { readInput } from "./options.js";
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { isNulFreeUnicode } from "./native-text.js";
import { ProcSafeError } from "./errors.js";
import { getNativeDiagnostic, getNativeModeSetting } from "./native.js";

const require = createRequire(import.meta.url);

export interface FilesystemRestrictedLaunchOptions {
  executable: string;
  args?: readonly string[];
  cwd?: string;
  /** Applied only to the target after the filesystem restriction is active. */
  env?: Readonly<Record<string, string>>;
  /** Existing files or directory trees that may be read and executed. */
  readOnlyPaths: readonly string[];
  /** Existing files or directory trees that may also be modified. */
  readWritePaths: readonly string[];
}

/** Prepare an exec wrapper for the caller's existing process owner.
 * This does not spawn or restrict the current process. The wrapper fails before
 * target execution if the kernel cannot enforce the complete filesystem policy.
 * Inherited descriptors remain capabilities; callers must select them explicitly.
 */
export function prepareFilesystemRestrictedLaunch(options: FilesystemRestrictedLaunchOptions): {
  command: string;
  args: string[];
} {
  if (process.platform !== "linux") {
    throw new ProcSafeError("unsupported-platform", "filesystem-restricted launch requires Linux");
  }
  if (getNativeModeSetting().mode === "off") {
    throw new ProcSafeError("helper-unavailable", "native proc-safe helpers are disabled");
  }
  if (!options || typeof options !== "object") {
    throw new ProcSafeError("invalid-argument", "filesystem launch options are required");
  }
  const args: string[] = [];
  const addPath = (flag: string, value: unknown) => {
    if (!isNulFreeUnicode(value) || !isAbsolute(value)) {
      throw new ProcSafeError("invalid-argument", "filesystem launch paths must be absolute, well-formed Unicode without NUL");
    }
    args.push(flag, value);
  };
  const countOf = (values: readonly string[], description: string): number => {
    if (!readInput(description, () => Array.isArray(values))) throw new ProcSafeError("invalid-argument", description);
    const count = readInput(description, () => values.length);
    if (!Number.isInteger(count) || count < 0 || count > 0xffffffff) {
      throw new ProcSafeError("invalid-argument", "invalid filesystem launch array length");
    }
    return count;
  };
  const readOnly = readInput("read-only paths", () => options.readOnlyPaths);
  const readOnlyCount = countOf(readOnly, "filesystem grants must be arrays of paths");
  const readWrite = readInput("read-write paths", () => options.readWritePaths);
  const readWriteCount = countOf(readWrite, "filesystem grants must be arrays of paths");
  const argv = readInput("filesystem launch args", () => options.args) ?? [];
  const count = countOf(argv, "filesystem launch args must be an array");
  for (let i = 0; i < readOnlyCount; i++) addPath("--read-only", readInput("read-only path", () => readOnly[i]));
  for (let i = 0; i < readWriteCount; i++) addPath("--read-write", readInput("read-write path", () => readWrite[i]));
  const cwd = readInput("filesystem launch cwd", () => options.cwd);
  if (cwd !== undefined) addPath("--cwd", cwd);
  const env = readInput("filesystem launch env", () => options.env) ?? {};
  if (typeof env !== "object" || readInput("filesystem launch env", () => Array.isArray(env))) throw new ProcSafeError("invalid-argument", "filesystem launch env must be an object");
  for (const [key, value] of readInput("filesystem launch env", () => Object.entries(env))) {
    if (!key || key.includes("=") || !isNulFreeUnicode(key) || !isNulFreeUnicode(value)) {
      throw new ProcSafeError("invalid-argument", "filesystem launch environment must contain valid names and well-formed Unicode without NUL");
    }
    args.push("--env", `${key}=${value}`);
  }
  addPath("--", readInput("filesystem launch executable", () => options.executable));
  for (let i = 0; i < count; i++) {
    const value = readInput("filesystem launch argument", () => argv[i]);
    if (!isNulFreeUnicode(value)) throw new ProcSafeError("invalid-argument", "filesystem launch arguments must be well-formed Unicode without NUL");
    args.push(value);
  }
  const { packageName } = getNativeDiagnostic();
  if (!packageName) throw new ProcSafeError("unsupported-platform", "no filesystem launcher for this target");
  try {
    return { command: require.resolve(`${packageName}/proc-safe-filesystem-launch`), args };
  } catch (cause) {
    throw new ProcSafeError("helper-unavailable", "native filesystem launcher is unavailable", { cause });
  }
}
