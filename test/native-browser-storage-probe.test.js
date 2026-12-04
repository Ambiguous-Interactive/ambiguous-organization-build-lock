"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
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

const SOURCE = "25f03e7f6589cab52e787e0f7e7aebed2c7bf904350ea1156f16f584c99e716d";
const LINUX_SOURCE = "7e721f1e7fc3a7cd28874705a8a601af9b3146daefdc7033d839050505b2a844";
const MAC_SOURCE = "00a092d29007ee75ad6c486cf92847e08e0367f7938de1c5339030ad66d227c3";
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
    macSource: MAC_SOURCE,
    stage: "complete",
    preferencesDigest: "b".repeat(64),
    restoredBackingBytes: true,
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
  assert.equal(diagnoseBrowserStorageEvidence(JSON.stringify({
    ...initial, stage: "preference-copy", preferenceCopy: "missing"
  })), "preference-copy preference-copy=missing");
  const cached = JSON.stringify({
    ...initial,
    stage: "denied",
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
  const evidence = (seed) => JSON.stringify({ packageSource: SOURCE, linuxSource: LINUX_SOURCE, macSource: MAC_SOURCE, stage: "seed", seed });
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
  assert.equal(diagnoseBrowserStorageEvidence(evidence({
    exitCode: 1, compilerCodes: ["CS0103"], startupMarkers: ["bee-script-node", "socket-path-length"]
  })), "seed editor-exit=1 compiler-codes=CS0103 startup-markers=bee-script-node,socket-path-length");
  assert.equal(diagnoseBrowserStorageEvidence(evidence({
    exitCode: 1, compilerCodes: ["CS0103", "private"], startupMarkers: ["bee-script-node", "::error::private"]
  })), "seed editor-exit=1");
});

test("driver diagnostics expose only allowed exception names and bounded numbers", () => {
  const evidence = (driverError) => JSON.stringify({ ...receipt("False"), stage: "driver", driverError });
  assert.equal(diagnoseBrowserStorageEvidence(evidence({ kind: "OSError", line: 245, errno: 13 })),
    "driver driver-error=OSError driver-line=245 driver-errno=13");
  assert.equal(diagnoseBrowserStorageEvidence(evidence({ kind: "TypeError", line: -1, errno: "13" })),
    "driver driver-error=TypeError");
  assert.equal(diagnoseBrowserStorageEvidence(evidence({ kind: "::error::private", line: 6, errno: 13 })),
    "driver");
  assert.equal(summarizeBrowserStorageEvidence(JSON.stringify({
    ...receipt("False"), driverError: { kind: "TypeError" }
  })), null);
});

test("the Python launcher emits one bounded exception receipt", {
  skip: !["linux", "darwin"].includes(process.platform)
}, (t) => {
  const { workspace, driver } = syntheticDriver(t);
  const code = `
import importlib.util
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("fixture", sys.argv[1])
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
editor = Path(sys.argv[2]) / "fake-editor"
editor.touch()
def fail(*args):
    raise PermissionError(13, "private file path")
if sys.argv[3] == "driver":
    fixture.run = fail
else:
    class FailedCleanup:
        def __init__(self, **kwargs):
            pass
        def __enter__(self):
            return str(editor.parent)
        def __exit__(self, *args):
            raise PermissionError(13, "private cleanup path")
    fixture.tempfile.TemporaryDirectory = FailedCleanup
    fixture.run = lambda *args: (True, {**fixture.source_receipt(), "stage": "complete"})
sys.argv = [sys.argv[1], "--editor", str(editor)]
assert fixture.main() == 1
`;
  for (const stage of ["driver", "cleanup"]) {
    const result = spawnSync("/usr/bin/python3", ["-B", "-c", code, driver, workspace, stage], {
      env: { ...process.env, WUH_NATIVE_EDITOR_LICENSE_ACQUIRED: "true" },
      encoding: "utf8", timeout: 5_000
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.doesNotMatch(result.stdout, /private/);
    const report = JSON.parse(result.stdout);
    assert.equal(report.stage, stage);
    assert.equal(report.driverError.kind, "OSError");
    assert.equal(report.driverError.errno, 13);
    assert.ok(Number.isInteger(report.driverError.line) && 0 < report.driverError.line);
  }
});

test("a compiler receipt only reports finite diagnostics and bounded CS codes", () => {
  const evidence = (compile) => JSON.stringify({
    packageSource: SOURCE, linuxSource: LINUX_SOURCE, macSource: MAC_SOURCE, stage: "compile", compile
  });
  assert.equal(summarizeBrowserStorageEvidence(evidence({ exitCode: 0, codes: [] })), null);
  assert.equal(diagnoseBrowserStorageEvidence(evidence({
    exitCode: 1, diagnostic: "compiler-failed", codes: ["CS0103", "CS0246"]
  })), "compile diagnostic=compiler-failed compiler-exit=1 compiler-codes=CS0103,CS0246");
  assert.equal(diagnoseBrowserStorageEvidence(evidence({
    exitCode: null, diagnostic: "compiler-timed-out", codes: []
  })), "compile diagnostic=compiler-timed-out compiler-exit=unavailable");
  assert.equal(diagnoseBrowserStorageEvidence(evidence({
    exitCode: 256, diagnostic: "raw /private/path", codes: ["CS0103", "::error::raw"]
  })), "compile");
  assert.equal(diagnoseBrowserStorageEvidence(evidence({
    exitCode: "-10", codes: Array(9).fill("CS0246")
  })), "compile");
});

test("a failed recovery retains the distinct denial and backing-byte evidence", () => {
  const partial = {
    ...receipt("True"),
    stage: "restored",
    restoredBackingBytes: true,
    restored: {
      exitCode: 1, diagnostic: "fixture-readable-control-failed",
      failures: ["The raw seed changed."], logPresent: true
    }
  };
  const evidence = JSON.stringify(partial);
  assert.equal(summarizeBrowserStorageEvidence(evidence), null);
  assert.equal(diagnoseBrowserStorageEvidence(evidence),
    "restored diagnostic=fixture-readable-control-failed readable-failure=raw-seed-changed " +
    "denied=reported-available restored-backing-bytes=true editor-exit=1 editor-log-present=true");
  const driverError = JSON.stringify({ ...partial, driverError: { kind: "OSError", line: 464, errno: 13 } });
  assert.equal(summarizeBrowserStorageEvidence(driverError), null);
  assert.equal(diagnoseBrowserStorageEvidence(driverError),
    "restored driver-error=OSError driver-line=464 driver-errno=13 " +
    "denied=reported-available restored-backing-bytes=true");
});

test("a missing baseline, access witness, or restored control stays inconclusive", () => {
  const initial = receipt("False");
  for (const result of [
    { ...initial, packageSource: "e".repeat(64) },
    { ...initial, linuxSource: "e".repeat(64) },
    { ...initial, macSource: "e".repeat(64) },
    { ...initial, restored: undefined },
    { ...initial, denied: { ...initial.denied, witness: [] } },
    { ...initial, denied: { ...initial.denied, exitCode: 1 } }
  ]) {
    assert.equal(summarizeBrowserStorageEvidence(JSON.stringify(result)), null);
  }
});

test("macOS receipts require denial on the original file as well as the cold domain", () => {
  const validLinux = receipt("False");
  const result = { ...validLinux, preferenceLayout: "unity" };
  assert.equal(summarizeBrowserStorageEvidence(JSON.stringify(validLinux), "darwin"), null);
  assert.equal(summarizeBrowserStorageEvidence(JSON.stringify(result), "darwin"), null);
  const validMac = { ...result, recoveryPermissionDenied: true };
  assert.deepEqual(summarizeBrowserStorageEvidence(JSON.stringify(validMac), "darwin"), {
    distinguishesDenial: true, preferencesDigest: "b".repeat(64), preferenceLayout: "unity"
  });
});

test("contradictory readable or denied controls stay inconclusive", () => {
  const passed = receipt("False");
  const mismatch = receipt("True");
  for (const result of [
    { ...passed, available: { ...passed.available, witness: [AVAILABLE, AVAILABLE] } },
    { ...passed, restored: { ...passed.restored, failures: ["unexpected failure"] } },
    { ...passed, restoredBackingBytes: undefined },
    { ...passed, restoredBackingBytes: false },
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
  fs.writeFileSync(path.join(workspace, "MacEditorPlayerPrefs.cs"), "synthetic macOS helper");
  return { workspace, driver };
}

function syntheticMacBundle(t, mode = "assembly", preferenceLayout = "com") {
  const { workspace, driver } = syntheticDriver(t);
  const bundle = path.join(workspace, "App Folder/Unity.app/Contents");
  const compiler = path.join(bundle, "Resources/Scripting/DotNetSdk/sdk/8.0.318/Roslyn/bincore/csc.dll");
  const runtime = path.join(bundle, "Resources/Scripting/DotNetSdk/dotnet");
  const standard = path.join(bundle, "Resources/Scripting/DotNetSdk/packs/NETStandard.Library.Ref/2.1.0/ref/netstandard2.1/netstandard.dll");
  const core = path.join(bundle, "Resources/Scripting/Managed/UnityEngine/UnityEngine.CoreModule.dll");
  const editor = path.join(bundle, "MacOS/Unity");
  for (const file of [compiler, standard, core]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "synthetic");
  }
  fs.mkdirSync(path.dirname(editor), { recursive: true });
  fs.writeFileSync(runtime, `#!/usr/bin/python3
import os
from pathlib import Path
import sys

args = sys.argv[1:]
assert Path(args[0]).name == "csc.dll"
assert "-noconfig" in args and "-nostdlib" in args and "-langversion:9.0" in args
assert "-target:library" in args and "-define:UNITY_EDITOR,UNITY_EDITOR_OSX" in args
references = [Path(arg.removeprefix("-reference:")).name for arg in args if arg.startswith("-reference:")]
assert references == ["netstandard.dll", "UnityEngine.CoreModule.dll"], references
sources = [Path(arg).name for arg in args if arg.endswith(".cs")]
assert set(sources) == {"BrowserStorage.cs", "LinuxEditorPlayerPrefs.cs", "MacEditorPlayerPrefs.cs", "BrowserStorageProbe.cs"}
assert len(sources) == 4
assert os.environ.get("UNRELATED_ENV") is None
output = Path(next(arg.removeprefix("-out:") for arg in args if arg.startswith("-out:")))
assert Path.cwd() == output.parent.resolve()
with (output.parent / "compiler-runs").open("a") as trace:
    trace.write("compiled\\n")
if ${JSON.stringify(mode)} == "failing":
    for number in range(1, 11):
        print(f"/private/path.cs: error CS{number:04d}: private compiler detail")
    raise SystemExit(17)
output.write_bytes(b"MZ synthetic reviewed fixture" if ${JSON.stringify(mode)} == "assembly" else b"invalid output")
`, { mode: 0o700 });
  fs.writeFileSync(editor, `#!/usr/bin/python3
import os
from pathlib import Path
import sys

project = Path(sys.argv[sys.argv.index("-projectPath") + 1])
assets = project / "Assets" / "Editor"
assert [file.name for file in assets.iterdir()] == ["BrowserStorageProbe.dll"]
assert (assets / "BrowserStorageProbe.dll").read_bytes() == b"MZ synthetic reviewed fixture"
with (project.parent / "editor-runs").open("a") as trace:
    trace.write("executed\\n")
prefs = Path(os.environ["WUH_BROWSER_STORAGE_PREFS_PATH"])
method = sys.argv[sys.argv.index("-executeMethod") + 1].rsplit(".", 1)[-1]
log = Path(sys.argv[sys.argv.index("-logFile") + 1])
layout = ${JSON.stringify(preferenceLayout)}
if project.name == "Readable" and layout == "unity":
    prefs = prefs.with_name("unity." + prefs.name.partition(".")[2])
if method == "Seed":
    prefs.parent.mkdir(parents=True, exist_ok=True)
    prefs.write_bytes(b"persisted")
    (project / "seeded-inode").write_text(str(prefs.stat().st_ino))
    if layout == "both-before-copy":
        prefs.with_name("unity." + prefs.name.partition(".")[2]).write_bytes(b"ambiguous")
if method == "VerifyAvailable" and project.name == "Restored" and layout == "both-after-restore":
    prefs.with_name("unity." + prefs.name.partition(".")[2]).write_bytes(b"ambiguous")
prefix, _, filename = prefs.name.partition(".")
seeded = prefs.with_name(prefix + "." + filename.split(".")[0] + ".Readable.plist")
seeded_inode = int((project.parent / "Readable" / "seeded-inode").read_text())
if method == "VerifyDenied":
    assert project.name == "Denied"
    assert os.environ["WUH_BROWSER_STORAGE_PRODUCT"] == "Denied"
    assert prefs.stat().st_mode & 0o777 == 0
    assert seeded.stat().st_mode & 0o777 == 0
    assert seeded.stat().st_ino == seeded_inode
    assert prefs.stat().st_ino != seeded_inode
    if layout == "both-during-denial":
        prefs.with_name("unity." + prefs.name.partition(".")[2]).write_bytes(b"ambiguous")
    log.write_text("BrowserStorage denied control: presentStatus=False, present=False, absentStatus=False, absent=False.")
else:
    assert prefs.read_bytes() == b"persisted"
    if project.name == "Restored":
        assert os.environ["WUH_BROWSER_STORAGE_PRODUCT"] == "Readable"
        assert not (project / "Library").exists()
        assert prefs == seeded and prefs.stat().st_ino == seeded_inode
    log.write_text(${JSON.stringify(AVAILABLE)})
`, { mode: 0o700 });
  const componentDigests = Object.fromEntries([runtime, compiler, standard, core].map((file) => [
    path.relative(bundle, file), crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
  ]));
  return { workspace, driver, editor, compiler, componentDigests };
}

function runSyntheticMacDriver({ workspace, driver, editor, componentDigests }) {
  const code = `
import importlib.util
import json
from pathlib import Path
import sys

spec = importlib.util.spec_from_file_location("fixture", sys.argv[1])
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
fixture.platform.system = lambda: "Darwin"
fixture_hashes = json.loads(sys.argv[4])
fixture.MACOS_COMPILER_COMPONENTS = tuple(
    (relative, fixture_hashes[relative.as_posix()]) for relative, _ in fixture.MACOS_COMPILER_COMPONENTS
)
root = Path(sys.argv[2])
root.mkdir()
complete, report = fixture.run(Path(sys.argv[3]), root, "WuhBrowserStorage1134" + "2" * 32)
print(json.dumps(report))
raise SystemExit(0 if complete else 1)
`;
  return spawnSync("/usr/bin/python3", [
    "-B", "-c", code, driver, path.join(workspace, "owned"), editor, JSON.stringify(componentDigests)
  ], {
    env: {
      HOME: path.join(workspace, "home"),
      TMPDIR: workspace,
      UNRELATED_ENV: "private value"
    },
    encoding: "utf8",
    timeout: 10_000
  });
}

const canRunSyntheticMac = process.platform !== "win32" && process.getuid?.() !== 0 &&
  fs.existsSync("/usr/bin/python3");

test("the macOS fixture compiles once and imports identical Editor-only DLLs in all projects", {
  skip: !canRunSyntheticMac
}, (t) => {
  const fixture = syntheticMacBundle(t);
  const result = runSyntheticMacDriver(fixture);
  assert.ifError(result.error);
  assert.equal(result.stderr, "");
  assert.equal(result.status, 0, result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.stage, "complete");
  assert.deepEqual(report.compile, { exitCode: 0, codes: [], diagnostic: null });
  const owned = path.join(fixture.workspace, "owned");
  assert.equal(fs.readFileSync(path.join(owned, "compiler-runs"), "utf8"), "compiled\n");
  assert.equal(fs.readFileSync(path.join(owned, "editor-runs"), "utf8"), "executed\n".repeat(4));
  assert.deepEqual(fs.readdirSync(path.join(fixture.workspace, "home/Library/Preferences")), []);
});

test("the macOS fixture copies and cleans the owned unity-prefixed preference file", {
  skip: !canRunSyntheticMac
}, (t) => {
  const fixture = syntheticMacBundle(t, "assembly", "unity");
  const result = runSyntheticMacDriver(fixture);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.equal(report.stage, "complete");
  assert.equal(report.preferenceLayout, "unity");
  assert.equal(report.recoveryPermissionDenied, true);
  assert.equal(report.denied.exitCode, 0);
  assert.equal(report.restored.exitCode, 0);
  assert.deepEqual(fs.readdirSync(path.join(fixture.workspace, "home", "Library", "Preferences")), []);
});

for (const [layout, stage] of [
  ["both-before-copy", "preference-copy"],
  ["both-during-denial", "denied"],
  ["both-after-restore", "integrity"]
]) {
  test(`the macOS fixture rejects competing owned preference layouts at ${stage}`, {
    skip: !canRunSyntheticMac
  }, (t) => {
    const fixture = syntheticMacBundle(t, "assembly", layout);
    const result = runSyntheticMacDriver(fixture);
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.stage, stage);
    assert.equal(report.preferenceCopy, "ambiguous");
    assert.deepEqual(fs.readdirSync(path.join(fixture.workspace, "home", "Library", "Preferences")), []);
  });
}

for (const [mode, diagnostic, exitCode] of [
  ["failing", "compiler-failed", 17],
  ["unusable", "compiler-output-invalid", 0],
  ["escaping", "compiler-component-untrusted", null],
  ["changed", "compiler-component-untrusted", null]
]) {
  test(`the macOS probe skips Editor launch for compiler status ${mode}`, { skip: !canRunSyntheticMac }, (t) => {
    const fixture = syntheticMacBundle(t, mode);
    if (mode === "escaping") {
      const outside = path.join(fixture.workspace, "outside.dll");
      fs.renameSync(fixture.compiler, outside);
      fs.symlinkSync(outside, fixture.compiler);
    } else if (mode === "changed") {
      fs.writeFileSync(fixture.compiler, "changed after pinning");
    }
    const result = runSyntheticMacDriver(fixture);
    assert.ifError(result.error);
    assert.equal(result.stderr, "");
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout, /private|outside\.dll/);
    const report = JSON.parse(result.stdout);
    assert.equal(report.stage, "compile");
    assert.equal(report.compile.diagnostic, diagnostic);
    assert.equal(report.compile.exitCode, exitCode);
    assert.deepEqual(report.compile.codes, mode === "failing" ?
      Array.from({ length: 8 }, (_, index) => `CS000${index + 1}`) : []);
    assert.equal(fs.existsSync(path.join(fixture.workspace, "owned", "editor-runs")), false);
  });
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
    expected: {
      exitCode: 17, logPresent: true, diagnostic: "editor-compilation-failed",
      witness: [], failures: [], compilerCodes: ["CS0103"]
    }
  },
  {
    label: "Bee-node failure in child stderr",
    source: `log.write_text("Scripts have compiler errors.\\n")
print("## Script Compilation Error for /private/owned", file=sys.stderr)
print("AF_UNIX path too long: /private/socket; error CS1001: /private/detail", file=sys.stderr)
sys.exit(1)`,
    expected: {
      exitCode: 1, logPresent: true, diagnostic: "editor-compilation-failed",
      witness: [], failures: [], compilerCodes: ["CS1001"], startupMarkers: ["bee-script-node", "socket-path-length"]
    }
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

test("the Editor console retains bounded head and tail without saving the raw stream", {
  skip: !["linux", "darwin"].includes(process.platform)
}, (t) => {
  const { driver } = syntheticDriver(t);
  const code = `
import importlib.util
import sys

spec = importlib.util.spec_from_file_location("fixture", sys.argv[1])
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
noise = (
    "import sys; print('head', flush=True); "
    "sys.stdout.write('x' * 2_000_000); print('tail', file=sys.stderr, flush=True)"
)
status, diagnostic, (start, tail) = fixture.run_editor([sys.executable, "-c", noise], {})
assert status == 0 and diagnostic is None
assert len(start) == fixture.LOG_START_LIMIT and start.startswith("head")
assert len(tail) == fixture.LOG_TAIL_LIMIT and "tail" in tail and "head" not in tail
status, diagnostic, (start, tail) = fixture.run_editor(
    [sys.executable, "-c", "import time; print('started', flush=True); time.sleep(10)"], {}, timeout=1
)
assert status is None and diagnostic == "editor-timed-out"
assert start == tail == "started\\n"
descendant = """import os
if os.fork() == 0:
    try:
        while True:
            os.write(1, b'child noise' * 1000)
    except BrokenPipeError:
        os._exit(0)
os._exit(0)
"""
status, diagnostic, (start, tail) = fixture.run_editor([sys.executable, "-c", descendant], {}, timeout=10)
assert status == 0 and diagnostic is None and "child noise" in tail
`;
  const result = spawnSync("/usr/bin/python3", ["-B", "-c", code, driver], {
    encoding: "utf8", timeout: 5_000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
});

test("a denied-phase launch failure or timeout retains diagnostics and does not launch restoration", {
  skip: process.platform !== "linux"
}, (t) => {
  const { workspace, driver } = syntheticDriver(t);
  const mockedRun = `
import importlib.util
import json
from pathlib import Path
import sys

spec = importlib.util.spec_from_file_location("fixture", sys.argv[1])
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
methods = []
def synthetic_editor(command, env):
    method = command[command.index("-executeMethod") + 1].rsplit(".", 1)[-1]
    methods.append(method)
    prefs = Path(env["WUH_BROWSER_STORAGE_PREFS_PATH"])
    if method == "Seed":
        prefs.parent.mkdir(parents=True)
        prefs.write_bytes(b"existing")
    if method == "VerifyDenied":
        if sys.argv[3] == "timeout":
            return None, "editor-timed-out", ("", "")
        return None, "editor-launch-failed", ("", "")
    logfile = Path(command[command.index("-logFile") + 1])
    logfile.write_text(fixture.AVAILABLE, encoding="utf-8")
    return 0, None, ("", "")
fixture.run_editor = synthetic_editor
complete, report = fixture.run(Path("/fake"), Path(sys.argv[2]), "WuhBrowserStorage1134" + "1" * 32)
assert not complete
assert methods == ["Seed", "VerifyAvailable", "VerifyDenied"]
print(json.dumps(report))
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
