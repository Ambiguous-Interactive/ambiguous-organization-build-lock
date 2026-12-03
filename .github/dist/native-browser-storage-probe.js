"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { TextDecoder } = require("node:util");

const MAX_FIXTURE_BYTES = 32 * 1024;
const SOURCE_DIGEST = "68aa4d9463f0246aa0748f2e6fc7740df73edbe72c79f4bef81e91100b9c03b7";
const FIXTURE = path.join(__dirname, "..", "fixtures", "native-browser-storage");
const AVAILABLE = "BrowserStorage native available and raw-value checks passed.";
const SEEDED_FAILURE = "Denied seeded key was reported as available.";
const MISSING_FAILURE = "Denied missing key was reported as available.";
const DENIED_FAILURES = new Map([
  ["The native PlayerPrefs backend can still answer from a readable cache.", "native-cache-readable"],
  ["The Editor could still open the preference file.", "preference-file-readable"]
]);
const PROBE_STAGES = new Set([
  "seed", "available", "preference-copy", "denied", "restored", "integrity", "cleanup", "complete"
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

function loadBrowserStorageProbe(env) {
  if (env["INPUT_BROWSER-STORAGE-PROBE"] !== "true") {
    return undefined;
  }
  if (!path.isAbsolute(env.GITHUB_WORKSPACE || "")) {
    throw new Error("The BrowserStorage fixture requires an absolute workspace.");
  }
  const source = canonicalizeCheckedOutSource(readFixture(path.join(
    env.GITHUB_WORKSPACE, "native-probe-source", "Runtime", "Core", "Helper", "BrowserStorage.cs"
  )));
  if (crypto.createHash("sha256").update(source).digest("hex") !== SOURCE_DIGEST) {
    throw new Error("BrowserStorage source does not match the reviewed baseline.");
  }
  return {
    source,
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
    return result?.packageSource === SOURCE_DIGEST && PROBE_STAGES.has(result.stage) ? result : null;
  } catch {
    return null;
  }
}

function diagnoseBrowserStorageEvidence(evidence) {
  const result = parseBrowserStorageEvidence(evidence);
  if (!result) {
    return "receipt-unavailable";
  }
  const failure = result.denied?.failures?.[0];
  return DENIED_FAILURES.get(failure) || result.stage;
}

function summarizeBrowserStorageEvidence(evidence) {
  const result = parseBrowserStorageEvidence(evidence);
  if (result?.stage === "complete") {
    const intact = typeof result.preferencesDigest === "string" &&
      /^[a-f0-9]{64}$/.test(result.preferencesDigest);
    const readable = [result.seed, result.available, result.restored].every((phase) =>
      phase?.exitCode === 0 && Array.isArray(phase.witness) && phase.witness.length === 1 &&
      phase.witness[0] === AVAILABLE && Array.isArray(phase.failures) && phase.failures.length === 0
    );
    const denied = result.denied;
    const witness = Array.isArray(denied?.witness) && denied.witness.length === 1 &&
      typeof denied.witness[0] === "string" && DENIED.exec(denied.witness[0]);
    if (!intact || !readable || !witness ||
      !Array.isArray(denied.failures) ||
      (denied.exitCode !== 0 && denied.exitCode !== 1) ||
      witness[2] !== "False" || witness[4] !== "False"
    ) {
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
    return { preferencesDigest: result.preferencesDigest, distinguishesDenial };
  }
  return null;
}

module.exports = {
  canonicalizeCheckedOutSource,
  diagnoseBrowserStorageEvidence,
  loadBrowserStorageProbe,
  summarizeBrowserStorageEvidence
};
