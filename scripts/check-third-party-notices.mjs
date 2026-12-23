import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

export function checkThirdPartyNotices(root = new URL("../", import.meta.url)) {
  const manifest = JSON.parse(readFileSync(new URL("THIRD_PARTY_NOTICES.sources.json", root), "utf8"));
  assert.equal(manifest.schema, 1, "unsupported third-party notice manifest");
  assert.equal(manifest.scope, "locked-rust-source-dependencies");
  assert.deepEqual(Object.keys(manifest.inputs).sort(), [".gitattributes", "Cargo.lock", "Cargo.toml", "native/Cargo.toml", "scripts/native-targets.mjs"].sort());
  for (const [path, digest] of Object.entries(manifest.inputs)) {
    assert.equal(sha256(readFileSync(new URL(path, root))), digest, `third-party notice input changed: ${path}; refresh the reviewed inventory`);
  }
  const notices = readFileSync(new URL("THIRD_PARTY_NOTICES", root));
  assert.equal(sha256(notices), manifest.noticesSha256, "THIRD_PARTY_NOTICES differs from its reviewed manifest");
  const bodies = new Set();
  for (const body of manifest.bodies) {
    assert.ok(Number.isSafeInteger(body.offset) && body.offset >= 0);
    assert.ok(Number.isSafeInteger(body.length) && body.length > 0 && body.offset + body.length <= notices.length);
    assert.ok(!bodies.has(body.sha256), "duplicate notice body");
    assert.equal(sha256(notices.subarray(body.offset, body.offset + body.length)), body.sha256, "notice body differs from upstream bytes");
    bodies.add(body.sha256);
  }
  const packages = new Map();
  const lock = readFileSync(new URL("Cargo.lock", root), "utf8");
  for (const section of lock.split(/^\[\[package\]\]$/mu).slice(1)) {
    if (!/^source = "registry\+/mu.test(section)) continue;
    const name = /^name = "([^"]+)"$/mu.exec(section)?.[1];
    const version = /^version = "([^"]+)"$/mu.exec(section)?.[1];
    const checksum = /^checksum = "([a-f0-9]{64})"$/mu.exec(section)?.[1];
    assert.ok(name && version && checksum, "malformed locked registry package");
    packages.set(`${name}@${version}`, checksum);
  }
  const included = new Set();
  const usedBodies = new Set();
  for (const component of manifest.components) {
    const key = `${component.name}@${component.version}`;
    assert.ok(!included.has(key), "duplicate component notice");
    assert.equal(component.checksum, packages.get(key), `notice component does not match Cargo.lock: ${key}`);
    assert.ok(typeof component.license === "string" && component.license.length > 0);
    assert.ok(component.notices.length > 0, `missing upstream notice: ${key}`);
    for (const notice of component.notices) {
      assert.ok(bodies.has(notice.sha256), `missing notice body: ${key}`);
      assert.ok(notice.filename && notice.source.startsWith("https://"), `missing notice provenance: ${key}`);
      usedBodies.add(notice.sha256);
    }
    included.add(key);
  }
  assert.deepEqual([...included].sort(), [...packages.keys()].sort(), "third-party notice coverage differs from Cargo.lock");
  assert.deepEqual([...usedBodies].sort(), [...bodies].sort(), "unreferenced notice body");
  return notices;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  checkThirdPartyNotices();
  console.log("Locked Rust source notices verified");
}
