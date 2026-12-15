import { copyFileSync, cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export function stageWindowsTokenProof(directory) {
  cpSync(new URL("../dist", import.meta.url), join(directory, "dist"), { recursive: true });
  copyFileSync(new URL("../package.json", import.meta.url), join(directory, "package.json"));
  mkdirSync(join(directory, "src"));
  copyFileSync(new URL("../src/linux-libc.js", import.meta.url), join(directory, "src", "linux-libc.js"));
  const scripts = join(directory, "scripts");
  mkdirSync(scripts);
  for (const name of ["windows-token-proof.mjs", "native-targets.mjs", "remove-proof-directory.mjs"]) {
    copyFileSync(new URL(name, import.meta.url), join(scripts, name));
  }
  return join(scripts, "windows-token-proof.mjs");
}
