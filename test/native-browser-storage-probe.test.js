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

const SOURCE = "2904c752cd8c60bf28eeb0a0b8bf322efd777c6047a0ff00e8924feff6c9b72a";
const LINUX_SOURCE = "2887a7637067391e21cbf7fb41d95b41dd36020b45ebbb583584475cbdca5dde";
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
    linuxSource: LINUX_SOURCE,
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
  assert.equal(diagnoseBrowserStorageEvidence(cached), "native-cache-readable editor-exit=1");
  assert.equal(diagnoseBrowserStorageEvidence(JSON.stringify({ ...initial, stage: "unknown" })),
    "receipt-unavailable");
});

test("the incomplete summary emits only bounded Editor exit codes, log bits and known diagnostics", () => {
  const evidence = (seed) => JSON.stringify({ packageSource: SOURCE, linuxSource: LINUX_SOURCE, stage: "seed", seed });
  assert.equal(diagnoseBrowserStorageEvidence(evidence({
    exitCode: -11, logPresent: true, diagnostic: "editor-compilation-failed"
  })), "seed diagnostic=editor-compilation-failed editor-exit=-11 editor-log-present=true");
  assert.equal(diagnoseBrowserStorageEvidence(evidence({
    exitCode: null, logPresent: false, diagnostic: "editor-timed-out"
  })), "seed diagnostic=editor-timed-out editor-exit=unavailable editor-log-present=false");
  assert.equal(diagnoseBrowserStorageEvidence(evidence({
    exitCode: 256, logPresent: "false", diagnostic: "raw startup error ::error::private detail"
  })), "seed");
  assert.equal(diagnoseBrowserStorageEvidence(evidence({
    exitCode: "-11", logPresent: true, diagnostic: "private/path"
  })), "seed editor-log-present=true");
});

test("a missing baseline, access witness, or restored control stays inconclusive", () => {
  const initial = receipt("False");
  for (const result of [
    { ...initial, packageSource: "e".repeat(64) },
    { ...initial, linuxSource: "e".repeat(64) },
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
  }), /does not match the reviewed pin/);
});

function syntheticDriver(t) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "native-browser-storage-driver-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const fixture = path.join(__dirname, "../.github/fixtures/native-browser-storage");
  const driver = path.join(workspace, "run_browser_storage_probe.py");
  fs.copyFileSync(path.join(fixture, path.basename(driver)), driver);
  fs.copyFileSync(path.join(fixture, "BrowserStorageProbe.cs"), path.join(workspace, "BrowserStorageProbe.cs"));
  fs.writeFileSync(path.join(workspace, "BrowserStorage.cs"), "synthetic baseline");
  fs.writeFileSync(path.join(workspace, "LinuxEditorPlayerPrefs.cs"), "synthetic linux helper");
  return { workspace, driver };
}

for (const { label, source, expected } of [
  {
    label: "missing early Editor log",
    source: "sys.exit(197)",
    expected: { exitCode: 197, logPresent: false, diagnostic: null, witness: [], failures: [] }
  },
  {
    label: "compiler error before a long log tail",
    source: `log.write_text("/private/synthetic.cs(4,2): error CS0103: private detail\\n" + "\\n" * 600000)
sys.exit(17)`,
    expected: { exitCode: 17, logPresent: true, diagnostic: "editor-compilation-failed", witness: [], failures: [] }
  },
  {
    label: "owned-domain failure and unexpected witness text",
    source: `log.write_text("The Editor is outside the disposable BrowserStorage preference domain.\\n"
               + ${JSON.stringify(AVAILABLE + " private detail\n")})
sys.exit(3)`,
    expected: {
      exitCode: 3,
      logPresent: true,
      diagnostic: "fixture-domain-mismatch",
      witness: ["Invalid probe witness."],
      failures: []
    }
  }
]) {
  test(`the Python fixture classifies ${label} without copying raw log text`, {
    skip: process.platform !== "linux"
  }, (t) => {
    const { workspace, driver } = syntheticDriver(t);
    const editor = path.join(workspace, "controlled-editor");
    fs.writeFileSync(editor, `#!/usr/bin/python3
from pathlib import Path
import sys
log = Path(sys.argv[sys.argv.index("-logFile") + 1])
print("private raw stdout")
print("private raw stderr", file=sys.stderr)
${source}
`, { mode: 0o700 });
    const result = spawnSync("/usr/bin/python3", [driver, "--editor", editor], {
      env: {
        XDG_CONFIG_HOME: path.join(workspace, "config"),
        WUH_NATIVE_EDITOR_LICENSE_ACQUIRED: "true"
      },
      encoding: "utf8",
      timeout: 10_000
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "");
    assert.doesNotMatch(result.stdout, /private/);
    const report = JSON.parse(result.stdout);
    assert.equal(report.stage, "seed");
    assert.deepEqual(report.seed, expected);
  });
}

test("a denied-phase launch failure or timeout retains diagnostics and does not launch restoration", {
  skip: process.platform !== "linux"
}, (t) => {
  const { workspace, driver } = syntheticDriver(t);
  const mockedRun = `
import importlib.util
from pathlib import Path
import subprocess
import sys

spec = importlib.util.spec_from_file_location("fixture", sys.argv[1])
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
methods = []
def synthetic_editor(command, *, env, **kwargs):
    method = command[command.index("-executeMethod") + 1].rsplit(".", 1)[-1]
    methods.append(method)
    prefs = Path(env["WUH_BROWSER_STORAGE_PREFS_PATH"])
    if method == "Seed":
        prefs.parent.mkdir(parents=True)
        prefs.write_bytes(b"existing")
    if method == "VerifyDenied":
        if sys.argv[3] == "timeout":
            raise subprocess.TimeoutExpired(command, 150)
        raise OSError("private launch failure")
    logfile = Path(command[command.index("-logFile") + 1])
    logfile.write_text(fixture.AVAILABLE, encoding="utf-8")
    return subprocess.CompletedProcess(command, 0)
fixture.subprocess.run = synthetic_editor
assert not fixture.run(Path("/fake"), Path(sys.argv[2]), "WuhBrowserStorage1134" + "1" * 32)
assert methods == ["Seed", "VerifyAvailable", "VerifyDenied"]
`;
  for (const [outcome, expected] of [
    ["timeout", "editor-timed-out"],
    ["launch-failure", "editor-launch-failed"]
  ]) {
    const result = spawnSync("/usr/bin/python3", [
      "-B", "-c", mockedRun, driver, path.join(workspace, outcome), outcome
    ], {
      env: { XDG_CONFIG_HOME: path.join(workspace, "config") },
      encoding: "utf8",
      timeout: 10_000
    });
    assert.ifError(result.error);
    assert.equal(result.stderr, "");
    assert.equal(result.status, 0);
    assert.doesNotMatch(result.stdout, /private/);
    const report = JSON.parse(result.stdout);
    assert.equal(report.stage, "denied");
    assert.equal(report.restored, undefined);
    assert.deepEqual(report.denied, {
      exitCode: null, logPresent: false, diagnostic: expected, witness: [], failures: []
    });
  }
});

test("the Linux driver preserves an unrelated file when the denied name changes", {
  skip: process.platform !== "linux"
}, (t) => {
  const { workspace, driver } = syntheticDriver(t);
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
