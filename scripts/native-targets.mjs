import { nativeTargetLabel } from "../src/native-target.js";

export const nativeTargets = [
  ["linux-x64-gnu", "x86_64-unknown-linux-gnu"],
  ["linux-x64-musl", "x86_64-unknown-linux-musl"],
  ["linux-arm64-gnu", "aarch64-unknown-linux-gnu"],
  ["linux-arm64-musl", "aarch64-unknown-linux-musl"],
  ["darwin-x64", "x86_64-apple-darwin"],
  ["darwin-arm64", "aarch64-apple-darwin"],
  ["win32-x64-msvc", "x86_64-pc-windows-msvc"],
  ["win32-arm64-msvc", "aarch64-pc-windows-msvc"],
  ["freebsd-x64", "x86_64-unknown-freebsd"],
  ["freebsd-arm64", "aarch64-unknown-freebsd"],
].map(([label, rust]) => {
  const [os, cpu, abi] = label.split("-");
  return {
    label,
    package: `@openclaw/proc-safe-${label}`,
    os,
    cpu,
    ...(os === "linux" ? { libc: abi === "gnu" ? "glibc" : abi } : {}),
    rust,
    artifact: `proc-safe-native.${label}.node`,
  };
});

export function nativePackageDirectory(target) {
  return new URL(`../packages/${target.label}/`, import.meta.url);
}
export function filesystemLauncherArtifact(target) {
  return target.os === "linux" ? `proc-safe-filesystem-launch.${target.label}` : undefined;
}
export function hostNativeTarget() {
  const label = nativeTargetLabel();
  return nativeTargets.find(target => target.label === label);
}
