"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { TextDecoder } = require("node:util");

const MAX_FIXTURE_BYTES = 32 * 1024;
const SOURCE_DIGEST = "25f03e7f6589cab52e787e0f7e7aebed2c7bf904350ea1156f16f584c99e716d";
const LINUX_SOURCE_DIGEST = "7e721f1e7fc3a7cd28874705a8a601af9b3146daefdc7033d839050505b2a844";
const MAC_SOURCE_DIGEST = "00a092d29007ee75ad6c486cf92847e08e0367f7938de1c5339030ad66d227c3";
const FIXTURE = path.join(__dirname, "..", "fixtures", "native-browser-storage");
const AVAILABLE = "BrowserStorage native available and raw-value checks passed.";
const SEEDED_FAILURE = "Denied seeded key was reported as available.";
const MISSING_FAILURE = "Denied missing key was reported as available.";
const DENIED_FAILURES = new Map([
  ["The native PlayerPrefs backend can still answer from a readable cache.", "native-cache-readable"],
  ["The Editor could still open the preference file.", "preference-file-readable"]
]);
const READABLE_FAILURES = new Map([
  ["Seed domain already contains the raw key.", "seed-already-present"],
  ["The raw seed changed.", "raw-seed-changed"],
  ["The missing-key control is invalid.", "missing-key-invalid"],
  ["BrowserStorage missed a present raw key.", "raw-key-missed"],
  ["BrowserStorage could not distinguish a readable missing key.", "readable-miss-not-distinguished"],
  ["BrowserStorage changed the raw value.", "raw-value-changed"]
]);
const PROBE_STAGES = new Set([
  "driver", "compile", "seed", "available", "preference-copy", "denied", "restored", "integrity", "cleanup", "complete"
]);
const DARWIN_PREFERENCE_LAYOUTS = new Set(["com", "unity"]);
const PREFERENCE_COPY_FAILURES = new Set(["missing", "ambiguous", "invalid-file", "invalid-size"]);
const DRIVER_ERRORS = new Set([
  "OSError", "ValueError", "RuntimeError", "TypeError", "AttributeError", "KeyError", "AssertionError", "Exception"
]);
const COMPILER_DIAGNOSTICS = new Set([
  "compiler-unavailable",
  "compiler-component-untrusted",
  "compiler-timed-out",
  "compiler-launch-failed",
  "compiler-failed",
  "compiler-output-invalid"
]);
const EDITOR_PHASES = new Set(["seed", "available", "denied", "restored"]);
const EDITOR_DIAGNOSTICS = new Set([
  "fixture-domain-mismatch",
  "fixture-readable-control-failed",
  "editor-license-unavailable",
  "editor-compilation-failed",
  "editor-method-unavailable",
  "editor-batch-aborted",
  "editor-log-unreadable",
  "editor-timed-out",
  "editor-launch-failed"
]);
const EDITOR_STARTUP_MARKERS = new Set([
  "bee-script-node", "bee-backend-error", "socket-path-length", "managed-host-error",
  "assembly-reference-error", "api-updater-error", "file-access-error"
]);
const DENIED =
  /^BrowserStorage denied control: presentStatus=(True|False), present=(True|False), absentStatus=(True|False), absent=(True|False)\.$/;

function readFixture(file) {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_FIXTURE_BYTES) {
      throw new Error("The native BrowserStorage fixture input is invalid.");
    }
    const data = Buffer.alloc(stat.size + 1);
    let read = 0;
    while (read < data.length) {
      const count = fs.readSync(descriptor, data, read, data.length - read, null);
      if (count === 0) {
        break;
      }
      read += count;
    }
    if (read !== stat.size) {
      throw new Error("The native BrowserStorage fixture input changed while reading it.");
    }
    return data.subarray(0, read);
  } finally {
    fs.closeSync(descriptor);
  }
}

function canonicalizeCheckedOutSource(bytes) {
  // Unity Helpers checks C# out with CRLF. The source pin is the Git blob's LF digest.
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  return Buffer.from(text.replaceAll("\r\n", "\n"), "utf8");
}

function readPinnedSource(directory, filename, digest) {
  const source = canonicalizeCheckedOutSource(readFixture(path.join(directory, filename)));
  if (crypto.createHash("sha256").update(source).digest("hex") !== digest) {
    throw new Error("BrowserStorage source does not match the reviewed pin.");
  }
  return source;
}

function loadBrowserStorageProbe(env) {
  if (env["INPUT_BROWSER-STORAGE-PROBE"] !== "true") {
    return undefined;
  }
  if (!path.isAbsolute(env.GITHUB_WORKSPACE || "")) {
    throw new Error("The BrowserStorage fixture requires an absolute workspace.");
  }
  const directory = path.join(env.GITHUB_WORKSPACE, "native-probe-source", "Runtime", "Core", "Helper");
  return {
    source: readPinnedSource(directory, "BrowserStorage.cs", SOURCE_DIGEST),
    linuxSource: readPinnedSource(directory, "LinuxEditorPlayerPrefs.cs", LINUX_SOURCE_DIGEST),
    macSource: readPinnedSource(directory, "MacEditorPlayerPrefs.cs", MAC_SOURCE_DIGEST),
    driver: readFixture(path.join(FIXTURE, "run_browser_storage_probe.py")),
    managed: readFixture(path.join(FIXTURE, "BrowserStorageProbe.cs"))
  };
}

function parseBrowserStorageEvidence(evidence) {
  try {
    if (typeof evidence !== "string" || Buffer.byteLength(evidence) > MAX_FIXTURE_BYTES) {
      return null;
    }
    const result = JSON.parse(evidence);
    return result?.packageSource === SOURCE_DIGEST && result.linuxSource === LINUX_SOURCE_DIGEST &&
      result.macSource === MAC_SOURCE_DIGEST && PROBE_STAGES.has(result.stage) ? result : null;
  } catch {
    return null;
  }
}

function appendCompilerCodes(details, codes) {
  if (Array.isArray(codes) && codes.length > 0 && codes.length <= 8 &&
    codes.every((code) => typeof code === "string" && /^CS[0-9]{4}$/.test(code))) {
    details.push(`compiler-codes=${codes.join(",")}`);
  }
}

function appendRecoveryWitness(details, result) {
  const recoveryAttempted = ["restored", "integrity", "cleanup", "complete"].includes(result.stage);
  const afterCopy = result.stage === "denied" || recoveryAttempted;
  const distinguishesDenial = afterCopy ? summarizeDeniedPhase(result.denied) : null;
  if (distinguishesDenial !== null) {
    details.push(`denied=${distinguishesDenial ? "distinguished" : "reported-available"}`);
  }
  if (recoveryAttempted && typeof result.restoredBackingBytes === "boolean") {
    details.push(`restored-backing-bytes=${result.restoredBackingBytes}`);
  }
}

function diagnoseBrowserStorageEvidence(evidence) {
  const result = parseBrowserStorageEvidence(evidence);
  if (!result) {
    return "receipt-unavailable";
  }
  if (DRIVER_ERRORS.has(result.driverError?.kind)) {
    const { kind, errno, line } = result.driverError;
    const details = [result.stage, `driver-error=${kind}`];
    if (Number.isSafeInteger(line) && 0 < line && line <= 2000) {
      details.push(`driver-line=${line}`);
    }
    if (Number.isSafeInteger(errno) && 0 < errno && errno <= 255) {
      details.push(`driver-errno=${errno}`);
    }
    appendRecoveryWitness(details, result);
    return details.join(" ");
  }
  if (result.stage === "compile") {
    const details = ["compile"];
    const compile = result.compile;
    if (COMPILER_DIAGNOSTICS.has(compile?.diagnostic)) {
      details.push(`diagnostic=${compile.diagnostic}`);
    }
    if (Number.isInteger(compile?.exitCode) && compile.exitCode >= -127 && compile.exitCode <= 255) {
      details.push(`compiler-exit=${compile.exitCode}`);
    } else if (compile?.exitCode === null) {
      details.push("compiler-exit=unavailable");
    }
    appendCompilerCodes(details, compile?.codes);
    return details.join(" ");
  }
  const failure = result.denied?.failures?.[0];
  const details = [DENIED_FAILURES.get(failure) || result.stage];
  if (PREFERENCE_COPY_FAILURES.has(result.preferenceCopy)) {
    details.push(`preference-copy=${result.preferenceCopy}`);
  }
  if (DARWIN_PREFERENCE_LAYOUTS.has(result.preferenceLayout)) {
    details.push(`preference-layout=${result.preferenceLayout}`);
  }
  const phase = result.stage === "complete" ? result.denied :
    (EDITOR_PHASES.has(result.stage) ? result[result.stage] : undefined);
  if (EDITOR_DIAGNOSTICS.has(phase?.diagnostic)) {
    details.push(`diagnostic=${phase.diagnostic}`);
  }
  const readableFailure = READABLE_FAILURES.get(phase?.failures?.[0]);
  if (readableFailure) {
    details.push(`readable-failure=${readableFailure}`);
  }
  appendRecoveryWitness(details, result);
  if (Number.isInteger(phase?.exitCode) && phase.exitCode >= -127 && phase.exitCode <= 255) {
    details.push(`editor-exit=${phase.exitCode}`);
  } else if (phase?.exitCode === null) {
    details.push("editor-exit=unavailable");
  }
  if (typeof phase?.logPresent === "boolean") {
    details.push(`editor-log-present=${phase.logPresent}`);
  }
  appendCompilerCodes(details, phase?.compilerCodes);
  const markers = phase?.startupMarkers;
  if (Array.isArray(markers) && markers.length > 0 && markers.length <= EDITOR_STARTUP_MARKERS.size &&
    markers.every((marker) => EDITOR_STARTUP_MARKERS.has(marker))) {
    details.push(`startup-markers=${markers.join(",")}`);
  }
  return details.join(" ");
}

function summarizeDeniedPhase(denied) {
  const witness = Array.isArray(denied?.witness) && denied.witness.length === 1 &&
    typeof denied.witness[0] === "string" && DENIED.exec(denied.witness[0]);
  if (!witness || !Array.isArray(denied.failures) || witness[2] !== "False" || witness[4] !== "False") {
    return null;
  }
  const distinguishesDenial = witness[1] === "False" && witness[3] === "False";
  const expectedFailure = witness[1] === "True" ? SEEDED_FAILURE : MISSING_FAILURE;
  if (distinguishesDenial
    ? denied.exitCode !== 0 || denied.failures.length !== 0
    : denied.exitCode !== 1 || denied.failures.length !== 1 || denied.failures[0] !== expectedFailure
  ) {
    return null;
  }
  return distinguishesDenial;
}

function summarizeBrowserStorageEvidence(evidence, platform) {
  const result = parseBrowserStorageEvidence(evidence);
  if (result?.stage === "complete" && !Object.hasOwn(result, "driverError")) {
    const intact = typeof result.preferencesDigest === "string" &&
      /^[a-f0-9]{64}$/.test(result.preferencesDigest);
    const readable = [result.seed, result.available, result.restored].every((phase) =>
      phase?.exitCode === 0 && Array.isArray(phase.witness) && phase.witness.length === 1 &&
      phase.witness[0] === AVAILABLE && Array.isArray(phase.failures) && phase.failures.length === 0
    );
    const distinguishesDenial = summarizeDeniedPhase(result.denied);
    const macos = DARWIN_PREFERENCE_LAYOUTS.has(result.preferenceLayout);
    if (!intact || result.restoredBackingBytes !== true || !readable || distinguishesDenial === null ||
      (platform === "darwin" && !macos) || (macos && result.recoveryPermissionDenied !== true)) {
      return null;
    }
    const witnessResult = { preferencesDigest: result.preferencesDigest, distinguishesDenial };
    if (macos) {
      witnessResult.preferenceLayout = result.preferenceLayout;
    }
    return witnessResult;
  }
  return null;
}

module.exports = {
  canonicalizeCheckedOutSource,
  diagnoseBrowserStorageEvidence,
  loadBrowserStorageProbe,
  summarizeBrowserStorageEvidence
};
