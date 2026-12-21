import { inImportContext } from "./native-context.js";
import { isNativePlatform, nativeTargetLabel } from "./native-target.js";
import { createRequire } from "node:module";
import { ProcSafeError } from "./errors.js";
import { requireNativeMethod, type NativeBinding } from "./native-binding.js";
import { isMissingNativePackage } from "./native-load-error.js";
import type { ProcSafeNativeMode, ProcSafeNativeStatusReason } from "./native-status.js";

const require = createRequire(import.meta.url);
let binding: NativeBinding | undefined;
let attempted = false;
let loadError: unknown;
let loadOutcome: { reason: ProcSafeNativeStatusReason; code?: string } = { reason: "not-probed" };
let selectedTarget: { label: string; packageName?: string } | undefined;

export function getNativeModeSetting(): { mode: ProcSafeNativeMode; source: "PROC_SAFE_NATIVE" | "default" } {
  const setting = process.env.PROC_SAFE_NATIVE;
  const mode = setting ?? "auto";
  if (mode !== "auto" && mode !== "off" && mode !== "require") {
    throw new ProcSafeError("invalid-argument", "PROC_SAFE_NATIVE must be auto, off, or require");
  }
  return { mode, source: setting === undefined ? "default" : "PROC_SAFE_NATIVE" };
}

function classifyLoadFailure(error: unknown, packageName: string | undefined): typeof loadOutcome {
  try {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (packageName && isMissingNativePackage(error, packageName)) {
      try { require.resolve(packageName); }
      catch (resolutionError) {
        if (isMissingNativePackage(resolutionError, packageName)) {
          return { reason: "package-missing" };
        }
      }
    }
    const knownCodes = ["ERR_DLOPEN_FAILED", "MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND",
      "ERR_PACKAGE_PATH_NOT_EXPORTED", "ERR_INVALID_PACKAGE_CONFIG", "EACCES", "EPERM", "ENOENT"];
    return { reason: "load-failed", code: typeof code === "string" && knownCodes.includes(code) ? code : "UNKNOWN" };
  } catch {
    return { reason: "load-failed", code: "UNKNOWN" };
  }
}

/** Read cached diagnostics without loading native code. */
export function getNativeDiagnostic(mode = getNativeModeSetting().mode) {
  const { label, packageName } = target();
  const manifest = require("../package.json") as { optionalDependencies: Record<string, string> };
  return {
    ...loadOutcome,
    ...(mode === "off" ? { reason: "disabled" as const } : {}),
    target: label,
    packageName,
    packageVersion: packageName === undefined ? undefined : manifest.optionalDependencies[packageName],
  };
}

function target() {
  if (!selectedTarget) {
    const label = nativeTargetLabel();
    selectedTarget = isNativePlatform() ? { label, packageName: `@openclaw/proc-safe-${label}` } : { label };
  }
  return selectedTarget;
}

type IdentityMethod = NativeBinding["readProcessIdentity"];

function loadBinding(mode: ProcSafeNativeMode, observed?: { read?: () => IdentityMethod }): NativeBinding | undefined {
  if (mode === "off") return undefined;
  if (!attempted) {
    attempted = true;
    try {
      const { packageName } = target();
      if (packageName) {
        binding = inImportContext(() => {
          const candidate = require(packageName) as NativeBinding;
          const method = candidate?.readProcessIdentity;
          if (observed) observed.read = () => method;
          loadOutcome = { reason: typeof method === "function" ? "loaded" : "capability-missing" };
          return candidate;
        });
      } else loadOutcome = { reason: "unsupported-target" };
    } catch (error) {
      loadError = error;
      loadOutcome = classifyLoadFailure(error, selectedTarget?.packageName);
    }
  }
  if (!binding && mode === "require") {
    throw new ProcSafeError("helper-unavailable", "native proc-safe binding is unavailable", { cause: loadError });
  }
  return binding;
}

export function getNativeBinding(mode = getNativeModeSetting().mode): NativeBinding | undefined {
  return loadBinding(mode);
}

/** A cold identity call reuses the property read that classified the addon. */
export function getNativeIdentityReader() {
  const mode = getNativeModeSetting().mode;
  const observed: { read?: () => IdentityMethod } = {};
  const native = loadBinding(mode, observed);
  if (!native && mode !== "off" && loadOutcome.reason === "load-failed") {
    throw new ProcSafeError("helper-unavailable", "native process identity is unavailable", { cause: loadError });
  }
  return requireNativeMethod(native, "readProcessIdentity", "native process identity is unavailable", observed.read);
}

export function isValidPid(pid: number): boolean {
  const max = process.platform === "win32" ? 0xffffffff : 0x7fffffff;
  return Number.isInteger(pid) && pid > 0 && pid <= max;
}

export function validatePid(pid: number): void {
  if (!isValidPid(pid)) {
    throw new ProcSafeError("invalid-argument", "pid must be a positive platform PID");
  }
}
