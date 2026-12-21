import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, cpSync, mkdirSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostNativeTarget } from "./native-targets.mjs";

const root = new URL("../", import.meta.url);
const env = { ...process.env, PROC_SAFE_NATIVE: "require", PROC_SAFE_TEST_RESTRICTED: "1", TMPDIR: "/tmp", TMP: "/tmp", TEMP: "/tmp" };

const directory = mkdtempSync(join(tmpdir(), "proc-safe-restricted-"));
const wrapper = join(directory, "drop-privileges");
try {
  // Only public package code and synthetic fixtures enter the unprivileged workspace.
  chmodSync(directory, 0o755);
  const workspace = join(directory, "workspace");
  mkdirSync(workspace, { mode: 0o755 });
  for (const name of ["dist", "scripts", "src/native-target.js", "test/fixtures", "package.json"]) {
    cpSync(new URL(name, root), join(workspace, name), { recursive: true });
  }
  const target = hostNativeTarget();
  const packagePath = join(workspace, "packages", target.label);
  cpSync(new URL(`packages/${target.label}`, root), packagePath, { recursive: true });
  const scope = join(workspace, "node_modules", "@openclaw");
  mkdirSync(scope, { recursive: true });
  symlinkSync(packagePath, join(scope, `proc-safe-${target.label}`));
  const probe = join(workspace, "scripts", "restricted-visibility-proof.mjs");
  execFileSync("cc", [fileURLToPath(new URL("../test/fixtures/drop-privileges.c", import.meta.url)), "-o", wrapper]);
  if (process.platform === "linux") {
    const preflight = spawnSync("sudo", ["-n", "unshare", "--mount", "--propagation", "private", "true"], { encoding: "utf8" });
    if (preflight.status !== 0) {
      console.log(JSON.stringify({ proof: "restricted-visibility", platform: "linux", available: false, reason: "private mount namespace unavailable", diagnostic: preflight.stderr?.trim() }));
    } else {
      execFileSync("sudo", ["-n", "unshare", "--mount", "--propagation", "private",
        process.execPath, join(workspace, "scripts", "linux-proc-mount-proof.mjs")], { cwd: workspace, env, stdio: "inherit" });
      const timeNamespace = spawnSync("sudo", ["-n", "unshare", "--time", "--fork", "--boottime", "1", "true"]);
      if (timeNamespace.status === 0) {
        const offset = join(directory, "time-offset");
        execFileSync("cc", [join(workspace, "test", "fixtures", "linux-time-offset.c"), "-o", offset]);
        execFileSync("sudo", ["-n", process.execPath, join(workspace, "scripts", "linux-time-view-proof.mjs"), offset],
          { cwd: workspace, env, stdio: "inherit" });
      } else {
        console.log(JSON.stringify({ proof: "linux-time-view", available: false, reason: "time namespace unavailable" }));
      }
      const pidNamespace = spawnSync("sudo", ["-n", "unshare", "--mount", "--pid", "--fork", "--mount-proc", "true"], { encoding: "utf8" });
      if (pidNamespace.status === 0) {
        const namespace = ["--mount", "--pid", "--fork"];
        for (const mode of ["inherited", "matched"]) {
          const mount = mode === "matched" ? ["--mount-proc"] : [];
          execFileSync("sudo", ["-n", "unshare", ...namespace, "--mount-proc",
            "unshare", ...namespace, ...mount, process.execPath, join(workspace, "scripts", "linux-pid-view-proof.mjs"), mode],
          { cwd: workspace, env, stdio: "inherit" });
        }
        const coincidence = join(directory, "pid-coincidence");
        execFileSync("cc", [join(workspace, "test", "fixtures", "linux-pid-coincidence.c"), "-o", coincidence]);
        const same = spawnSync("sudo", ["-n", "unshare", ...namespace, "--mount-proc", "unshare", ...namespace,
          coincidence, process.execPath, join(workspace, "scripts", "linux-pid-view-proof.mjs"), "coincident"],
        { cwd: workspace, env, stdio: "inherit" });
        if (same.status === 77) console.log("PID coincidence fixture requires clone3 with set_tid");
        else if (same.status !== 0) throw same.error ?? new Error("PID coincidence fixture failed");
      } else {
        console.log(JSON.stringify({ proof: "linux-pid-view", available: false, reason: "PID namespace unavailable" }));
      }
      const script = 'mount -t proc -o hidepid=2 proc /proc; export PROC_SAFE_NATIVE=require PROC_SAFE_TEST_RESTRICTED=1; exec "$1" "$2" "$3" "$4"';
      execFileSync("sudo", ["-n", "unshare", "--mount", "--propagation", "private", "sh", "-eu", "-c", script,
        "sh", wrapper, process.execPath, probe, String(process.pid)], { cwd: workspace, env, stdio: "inherit" });
    }
  } else if (process.platform === "freebsd") {
    if (process.getuid() !== 0) {
      console.log(JSON.stringify({ proof: "restricted-visibility", platform: "freebsd", available: false, reason: "root required to set visibility policy" }));
    } else {
      const mac = process.argv.includes("--mac-seeotheruids");
      const name = mac ? "security.mac.seeotheruids.enabled" : "security.bsd.see_other_uids";
      const read = key => execFileSync("sysctl", ["-n", key], { encoding: "utf8" }).trim();
      const original = read(name);
      const restricted = mac ? "1" : "0";
      const args = [process.execPath, probe, String(process.pid)];
      const basePermissive = [
        ["security.bsd.see_other_uids", "1"], ["security.bsd.see_other_gids", "1"],
        ["security.bsd.see_jail_proc", "1"], ["security.jail.jailed", "0"],
      ].every(([key, expected]) => read(key) === expected);
      if (mac && !basePermissive) throw new Error("MAC proof requires permissive BSD visibility controls");
      const initiallyPermissive = basePermissive && ["seeotheruids", "biba", "lomac", "mls", "partition"].every(policy => {
        const value = execFileSync("sysctl", ["-in", `security.mac.${policy}.enabled`], { encoding: "utf8" }).trim();
        return value === "" || value === "0";
      });
      let child;
      let exit;
      try {
        if (initiallyPermissive) {
          child = spawn(wrapper, [...args, "--visible-first"], { cwd: workspace, env, stdio: ["ignore", "inherit", "inherit", "ipc"] });
          exit = once(child, "exit");
          const [ready] = await Promise.race([once(child, "message"), exit]);
          if (ready !== "visible") throw new Error("initial FreeBSD process observation failed");
        }
        execFileSync("sysctl", [`${name}=${restricted}`]);
        if (child) {
          child.send("restricted");
          const [code] = await exit;
          if (code !== 0) throw new Error("FreeBSD visibility transition failed");
        } else {
          execFileSync(wrapper, args, { cwd: workspace, env, stdio: "inherit" });
        }
      } finally {
        execFileSync("sysctl", [`${name}=${original}`]);
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill();
          await exit;
        }
      }
    }
  } else { throw new Error("restricted visibility proof is POSIX Linux/FreeBSD only"); }
} finally { rmSync(directory, { recursive: true, force: true }); }
