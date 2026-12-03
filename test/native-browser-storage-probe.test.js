"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  canonicalizeCheckedOutSource,
  diagnoseBrowserStorageEvidence,
  loadBrowserStorageProbe,
  summarizeBrowserStorageEvidence
} = require("../.github/dist/native-browser-storage-probe");

const SOURCE = "68aa4d9463f0246aa0748f2e6fc7740df73edbe72c79f4bef81e91100b9c03b7";
const AVAILABLE = "BrowserStorage native available and raw-value checks passed.";

test("the source pin uses blob line endings and preserves all other source content", () => {
  const blob = Buffer.from("\uFEFF// café 雪\nclass Fixture {}\n");
  const checkout = Buffer.from(blob.toString("utf8").replaceAll("\n", "\r\n"));
  assert.deepEqual(canonicalizeCheckedOutSource(checkout), blob);
  assert.deepEqual(canonicalizeCheckedOutSource(blob), blob);
  assert.throws(() => canonicalizeCheckedOutSource(Buffer.from([0xff])));
});

function receipt(status) {
  const readable = { exitCode: 0, witness: [AVAILABLE], failures: [] };
  return {
    packageSource: SOURCE,
    stage: "complete",
    preferencesDigest: "b".repeat(64),
    seed: readable,
    available: readable,
    restored: readable,
    denied: {
      exitCode: status === "True" ? 1 : 0,
      failures: status === "True" ? ["Denied seeded key was reported as available."] : [],
      witness: [
        `BrowserStorage denied control: presentStatus=${status}, present=False, absentStatus=${status}, absent=False.`
      ]
    }
  };
}

test("the baseline distinguishes a verified denied result from an observed mismatch", () => {
  assert.deepEqual(summarizeBrowserStorageEvidence(JSON.stringify(receipt("False"))), {
    distinguishesDenial: true, preferencesDigest: "b".repeat(64)
  });
  assert.deepEqual(summarizeBrowserStorageEvidence(JSON.stringify(receipt("True"))), {
    distinguishesDenial: false, preferencesDigest: "b".repeat(64)
  });
});

test("incomplete controls report only a known stage or finite diagnostic", () => {
  const initial = receipt("False");
  const missing = JSON.stringify({ ...initial, stage: "preference-copy" });
  assert.equal(summarizeBrowserStorageEvidence(missing), null);
  assert.equal(diagnoseBrowserStorageEvidence(missing), "preference-copy");
  const cached = JSON.stringify({
    ...initial,
    denied: {
      exitCode: 1,
      witness: [],
      failures: ["The native PlayerPrefs backend can still answer from a readable cache."]
    }
  });
  assert.equal(summarizeBrowserStorageEvidence(cached), null);
  assert.equal(diagnoseBrowserStorageEvidence(cached), "native-cache-readable");
  assert.equal(diagnoseBrowserStorageEvidence(JSON.stringify({ ...initial, stage: "unknown" })),
    "receipt-unavailable");
});

test("a missing baseline, access witness, or restored control stays inconclusive", () => {
  const initial = receipt("False");
  for (const result of [
    { ...initial, packageSource: "e".repeat(64) },
    { ...initial, restored: undefined },
    { ...initial, denied: { ...initial.denied, witness: [] } },
    { ...initial, denied: { ...initial.denied, exitCode: 1 } }
  ]) {
    assert.equal(summarizeBrowserStorageEvidence(JSON.stringify(result)), null);
  }
});

test("contradictory readable or denied controls stay inconclusive", () => {
  const passed = receipt("False");
  const mismatch = receipt("True");
  for (const result of [
    { ...passed, available: { ...passed.available, witness: [AVAILABLE, AVAILABLE] } },
    { ...passed, restored: { ...passed.restored, failures: ["unexpected failure"] } },
    { ...passed, denied: { ...passed.denied, witness: [
      ...passed.denied.witness, ...mismatch.denied.witness
    ] } },
    { ...passed, denied: { ...passed.denied, failures: mismatch.denied.failures } },
    { ...mismatch, denied: { ...mismatch.denied, failures: [] } },
    { ...mismatch, denied: { ...mismatch.denied, failures: ["Denied missing key was reported as available."] } }
  ]) {
    assert.equal(summarizeBrowserStorageEvidence(JSON.stringify(result)), null);
  }
});

test("optional probe reads only the exact checked-out BrowserStorage baseline", (t) => {
  assert.equal(loadBrowserStorageProbe({}), undefined);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "native-browser-storage-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const source = path.join(workspace, "native-probe-source/Runtime/Core/Helper/BrowserStorage.cs");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, "different");
  assert.throws(() => loadBrowserStorageProbe({
    "INPUT_BROWSER-STORAGE-PROBE": "true", GITHUB_WORKSPACE: workspace
  }), /does not match the reviewed baseline/);
});

test("the Linux driver preserves an unrelated file when the denied name changes", {
  skip: process.platform !== "linux"
}, (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "native-browser-storage-custody-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const fixture = path.join(__dirname, "../.github/fixtures/native-browser-storage");
  const driver = path.join(workspace, "run_browser_storage_probe.py");
  fs.copyFileSync(path.join(fixture, path.basename(driver)), driver);
  fs.copyFileSync(path.join(fixture, "BrowserStorageProbe.cs"), path.join(workspace, "BrowserStorageProbe.cs"));
  fs.writeFileSync(path.join(workspace, "BrowserStorage.cs"), "synthetic baseline");
  const unrelated = path.join(workspace, "unrelated");
  fs.writeFileSync(unrelated, "keep", { mode: 0o400 });
  const editor = path.join(workspace, "controlled-editor");
  fs.writeFileSync(editor, `#!/usr/bin/python3
import os
from pathlib import Path
import sys

prefs = Path(os.environ["WUH_BROWSER_STORAGE_PREFS_PATH"])
workspace = Path(__file__).parent
phase = sys.argv[sys.argv.index("-executeMethod") + 1].rsplit(".", 1)[-1]
log = Path(sys.argv[sys.argv.index("-logFile") + 1])
if phase == "Seed":
    prefs.parent.mkdir(parents=True)
    prefs.write_bytes(b"original")
if phase == "VerifyDenied":
    assert prefs.stat().st_mode & 0o777 == 0
    prefs.unlink()
    prefs.symlink_to(workspace / "unrelated")
else:
    log.write_text(${JSON.stringify(AVAILABLE + "\n")})
`, { mode: 0o700 });
  const config = path.join(workspace, "config");
  const result = spawnSync("/usr/bin/python3", [driver, "--editor", editor], {
    env: { ...process.env, XDG_CONFIG_HOME: config, WUH_NATIVE_EDITOR_LICENSE_ACQUIRED: "true" },
    encoding: "utf8",
    timeout: 10_000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).stage, "restored");
  assert.equal(fs.statSync(unrelated).mode & 0o777, 0o400);
  assert.equal(fs.readFileSync(unrelated, "utf8"), "keep");
  assert.deepEqual(fs.readdirSync(path.join(config, "unity3d")), []);
});
