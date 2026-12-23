import { chmodSync, copyFileSync, statSync } from "node:fs";
import { nativeTargets, nativePackageDirectory, filesystemLauncherArtifact } from "./native-targets.mjs";
import { checkThirdPartyNotices } from "./check-third-party-notices.mjs";

checkThirdPartyNotices();
for (const target of nativeTargets) {
  const source = new URL(`../artifacts/${target.artifact}`, import.meta.url);
  if (statSync(source).size === 0) throw new Error(`${target.artifact} is empty`);
  copyFileSync(source, new URL("proc-safe-native.node", nativePackageDirectory(target)));
  copyFileSync(new URL("../LICENSE", import.meta.url), new URL("LICENSE", nativePackageDirectory(target)));
  copyFileSync(new URL("../THIRD_PARTY_NOTICES", import.meta.url), new URL("THIRD_PARTY_NOTICES", nativePackageDirectory(target)));
  const launcherArtifact = filesystemLauncherArtifact(target);
  if (launcherArtifact) {
    const launcher = new URL(`../artifacts/${launcherArtifact}`, import.meta.url);
    if (statSync(launcher).size === 0) throw new Error(`${launcherArtifact} is empty`);
    const destination = new URL("proc-safe-filesystem-launch", nativePackageDirectory(target));
    copyFileSync(launcher, destination);
    // GitHub artifact transport does not retain executable modes.
    chmodSync(destination, 0o755);
  }
  if (target.os === "win32") {
    const launcher = new URL(`../artifacts/proc-safe-spawn.${target.label}.exe`, import.meta.url);
    if (statSync(launcher).size === 0) throw new Error(`${target.label} launcher is empty`);
    copyFileSync(launcher, new URL("proc-safe-spawn.exe", nativePackageDirectory(target)));
  }
}
