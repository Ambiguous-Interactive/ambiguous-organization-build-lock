"use strict";

const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { classifyCapturedReturn } = require("./classify-unity-cleanup-evidence");
const {
  diagnoseBrowserStorageEvidence,
  loadBrowserStorageProbe,
  summarizeBrowserStorageEvidence
} = require("./native-browser-storage-probe");
const {
  captureEditorCommand,
  editorEnvironment,
  verifyDarwinUnityBundle,
  verifyInstalledEditor,
  workflowCommandData
} = require("./return-unity-license");

const DARWIN_EDITOR =
  "/Applications/Unity/Hub/Editor/6000.5.2f1/Unity.app/Contents/MacOS/Unity";

const DARWIN_SERIAL_LICENSE = "/Library/Application Support/Unity/Unity_lic.ulf";
const PYTHON = "/usr/bin/python3";
const DARWIN_PROBE_TEMP = "/private/tmp";

function missingPath(error) {
  return error.code === "ENOENT";
}

function macosLicenseState() {
  let serial;
  try {
    serial = fs.lstatSync(DARWIN_SERIAL_LICENSE);
  } catch (error) {
    if (!missingPath(error)) {
      throw error;
    }
  }
  let otherActivation = false;
  try {
    const names = fs.readdirSync(path.join(os.homedir(), "Library", "Unity", "licenses"));
    otherActivation = names.some((name) => name.toLowerCase().endsWith(".xml"));
  } catch (error) {
    if (!missingPath(error)) {
      throw error;
    }
  }
  return {
    present: serial !== undefined || otherActivation,
    issuedSerial: serial?.isFile() === true && serial.size > 0 && serial.nlink === 1
  };
}

function requireCleanMacosState(licenseState) {
  if (licenseState().present) {
    throw new Error("The macOS runner already has a local Unity activation.");
  }
}

function canaryCredentials(env) {
  const values = ["UNITY-EMAIL", "UNITY-PASSWORD", "UNITY-SERIAL"]
    .map((key) => String(env[`INPUT_${key}`] || "").trim());
  if (values.some((value) => !value || /[\0\r\n]/.test(value))) {
    throw new Error("The canary requires serial-based Unity credentials.");
  }
  return values;
}

function macosEditorOptions(env) {
  const runnerTemp = String(env.RUNNER_TEMP || "").trim();
  if (!path.isAbsolute(runnerTemp)) {
    throw new Error("RUNNER_TEMP must be an absolute path.");
  }
  return {
    runnerTemp,
    childEnvironment: editorEnvironment(env, runnerTemp, "darwin"),
    platform: "darwin"
  };
}

async function preflightNativeCanary({
  env = process.env,
  platform = process.platform,
  verify = verifyInstalledEditor,
  verifyBundle = verifyDarwinUnityBundle,
  licenseState = macosLicenseState,
  log = console.log
} = {}) {
  const browserStorageProbe = loadBrowserStorageProbe(env);
  if (platform === "linux") {
    const { preflightLinuxCanary } = require("./linux-unity-license-canary");
    await preflightLinuxCanary({ browserStorageProbe });
    log("Verified the pinned Linux Unity image in the local Docker cache.");
    return;
  }
  if (platform !== "darwin") {
    throw new Error("The native license canary requires macOS or Linux.");
  }
  const options = macosEditorOptions(env);
  await verify(DARWIN_EDITOR, options);
  requireCleanMacosState(licenseState);
  if (browserStorageProbe) {
    await verifyBundle(DARWIN_EDITOR, options);
    const python = spawnSync(PYTHON, ["--version"], { stdio: "ignore", timeout: 10_000 });
    if (python.error || python.status !== 0) {
      throw new Error("The reviewed BrowserStorage probe requires the system Python.");
    }
  }
  log("Verified the signed Unity 6000.5.2f1 Hub Editor and absent local licenses.");
}

function removeOwnedPreferenceFile(file) {
  try {
    if (!fs.lstatSync(file).isFile()) {
      throw new Error("An owned BrowserStorage preference file changed type.");
    }
    fs.unlinkSync(file);
  } catch (error) {
    if (!missingPath(error)) {
      throw error;
    }
  }
}

async function executeMacosBrowserStorageProbe(probe, options, capture, preferenceRoot, probeTemp) {
  const company = "WuhBrowserStorage1134" + crypto.randomBytes(16).toString("hex");
  const files = ["com", "unity"].flatMap((prefix) =>
    ["Readable", "Denied"].map((product) => path.join(preferenceRoot, `${prefix}.${company}.${product}.plist`))
  );
  for (const file of files) {
    try {
      fs.lstatSync(file);
      throw new Error("The BrowserStorage preference domain is already in use.");
    } catch (error) {
      if (!missingPath(error)) {
        throw error;
      }
    }
  }
  if (!fs.lstatSync(probeTemp).isDirectory()) {
    throw new Error("The macOS BrowserStorage probe requires a physical temporary directory.");
  }
  const scratch = fs.mkdtempSync(path.join(probeTemp, "wuh-"));
  let evidence;
  let cleanupFailed = false;
  let staged = false;
  try {
    const driver = path.join(scratch, "run_browser_storage_probe.py");
    fs.writeFileSync(driver, probe.driver, { mode: 0o600 });
    fs.writeFileSync(path.join(scratch, "BrowserStorage.cs"), probe.source, { mode: 0o600 });
    fs.writeFileSync(path.join(scratch, "LinuxEditorPlayerPrefs.cs"), probe.linuxSource, { mode: 0o600 });
    fs.writeFileSync(path.join(scratch, "MacEditorPlayerPrefs.cs"), probe.macSource, { mode: 0o600 });
    fs.writeFileSync(path.join(scratch, "BrowserStorageProbe.cs"), probe.managed, { mode: 0o600 });
    staged = true;
    options.log(`BrowserStorage probe owns the macOS preference domain ${company}.`);
    const result = await capture({
      ...options,
      executable: PYTHON,
      argumentsList: [driver, "--editor", DARWIN_EDITOR, "--company", company],
      childEnvironment: {
        ...options.childEnvironment,
        TMPDIR: scratch,
        WUH_NATIVE_EDITOR_LICENSE_ACQUIRED: "true"
      },
      timeoutMs: 660_000
    });
    const captured = result.captureComplete === true && Buffer.isBuffer(result.evidence)
      ? result.evidence.toString("utf8")
      : undefined;
    if (result.commandCompleted === true && [0, 1].includes(result.exitCode)) {
      evidence = captured;
    }
    if (!evidence || !summarizeBrowserStorageEvidence(evidence, "darwin")) {
      const status = Number.isSafeInteger(result.exitCode) && -127 <= result.exitCode && result.exitCode <= 255
        ? result.exitCode
        : "unavailable";
      options.log(`BrowserStorage probe transport: completed=${result.commandCompleted === true} ` +
        `capture=${result.captureComplete === true} timed-out=${result.timedOut === true} ` +
        `terminated=${result.terminatedBySignal === true} overflow=${result.evidenceOverflow === true} exit=${status} ` +
        `receipt=${diagnoseBrowserStorageEvidence(captured)}`);
    }
  } catch {
    options.log(`BrowserStorage probe failed during ${staged ? "capture" : "staging"}.`);
  } finally {
    try {
      for (const file of files) {
        try {
          removeOwnedPreferenceFile(file);
        } catch {
          cleanupFailed = true;
        }
      }
    } finally {
      try {
        fs.rmSync(scratch, { recursive: true, force: true });
      } catch {
        cleanupFailed = true;
      }
    }
  }
  if (cleanupFailed) {
    options.log("BrowserStorage probe could not remove all owned fixture files.");
  }
  return cleanupFailed ? undefined : evidence;
}

async function executeMacosCanary({
  env = process.env,
  verify = verifyInstalledEditor,
  verifyBundle = verifyDarwinUnityBundle,
  capture = captureEditorCommand,
  licenseState = macosLicenseState,
  browserStorageProbe,
  preferenceRoot = path.join(os.homedir(), "Library", "Preferences"),
  probeTemp = DARWIN_PROBE_TEMP,
  log = console.log
} = {}) {
  const [email, password, serial] = canaryCredentials(env);
  const options = {
    ...macosEditorOptions(env),
    executable: DARWIN_EDITOR,
    credentials: [email, password, serial]
  };
  const common = [
    "-quit", "-batchmode", "-nographics", "-disableManagedDebugger",
    "-username", email, "-password", password, "-logFile", "-"
  ];
  let activation;
  let returned;
  let activationArtifact = false;
  let localLicenseRemoved = false;
  let browserStorageEvidence;
  let cancelled = false;
  const markCancelled = () => { cancelled = true; };
  process.on("SIGINT", markCancelled);
  process.on("SIGTERM", markCancelled);
  try {
    await verify(DARWIN_EDITOR, options);
    requireCleanMacosState(licenseState);
    if (cancelled) {
      throw new Error("The canary was cancelled before activation.");
    }
    try {
      activation = await capture({
        ...options, argumentsList: [...common, "-serial", serial]
      });
      activationArtifact = licenseState().issuedSerial;
    } catch {
      // A failed activation may have checked out a seat before losing evidence.
    }
    if (!cancelled && browserStorageProbe && activationArtifact &&
      activation?.commandCompleted === true && activation.exitCode === 0
    ) {
      try {
        await verifyBundle(DARWIN_EDITOR, options);
        if (!cancelled) {
          browserStorageEvidence = await executeMacosBrowserStorageProbe(
            browserStorageProbe, { ...options, log }, capture, preferenceRoot, probeTemp
          );
        }
      } catch {
        // The probe is separate from licensed cleanup and cannot suppress return.
      }
    }
    try {
      await verify(DARWIN_EDITOR, options);
      returned = await capture({
        ...options, argumentsList: [...common, "-returnlicense"]
      });
      localLicenseRemoved = !licenseState().present;
    } catch {
      // A failed return must still release through the unknown-cleanup path.
    }
  } finally {
    process.removeListener("SIGINT", markCancelled);
    process.removeListener("SIGTERM", markCancelled);
  }
  return {
    ...returned,
    commandCompleted: returned?.commandCompleted === true && localLicenseRemoved,
    activationEvidence: activation?.evidence,
    activationArtifact,
    localLicenseRemoved,
    browserStorageEvidence,
    canarySucceeded: !cancelled && activation?.commandCompleted === true &&
      activation.captureComplete && activation.exitCode === 0 &&
      activationArtifact && localLicenseRemoved
  };
}

async function runNativeCanary({
  env = process.env,
  platform = process.platform,
  runMacos = executeMacosCanary,
  log = console.log
} = {}) {
  const outputPath = env.GITHUB_OUTPUT;
  if (!outputPath) {
    throw new Error("GITHUB_OUTPUT is required.");
  }
  // Initialize unknown before paying for activation so abrupt cancellation cannot claim cleanup.
  classifyCapturedReturn({}, outputPath, log);
  const browserStorageProbe = loadBrowserStorageProbe(env);
  let capture;
  if (platform === "darwin") {
    capture = await runMacos({ env, browserStorageProbe });
  } else if (platform === "linux") {
    canaryCredentials(env);
    const { executeLinuxCanary } = require("./linux-unity-license-canary");
    capture = await executeLinuxCanary({ env, browserStorageProbe });
  } else {
    throw new Error("The native license canary requires macOS or Linux.");
  }

  const result = classifyCapturedReturn(capture, outputPath, log);
  const outputs = [
    `return-command-completed=${capture.commandCompleted === true}`,
    `evidence-capture-complete=${capture.captureComplete === true}`
  ];
  if (capture.captureComplete === true) {
    outputs.push(`return-log-digest=${capture.returnLogDigest}`);
  }
  if (capture.commandCompleted === true && Number.isSafeInteger(capture.exitCode)) {
    outputs.push(`return-exit-code=${capture.exitCode}`);
  }
  fs.appendFileSync(outputPath, outputs.join("\n") + "\n", "utf8");
  log(`Unity canary return evidence: capture-complete=${capture.captureComplete === true} ` +
    `command-completed=${capture.commandCompleted === true} ` +
    `return-log-digest=${capture.captureComplete === true ? capture.returnLogDigest : "unavailable"}`);
  if (platform === "darwin") {
    log(`macOS licensing state: activation-file=${capture.activationArtifact === true} ` +
      `removed=${capture.localLicenseRemoved === true}`);
  } else {
    log(`Linux canary: stage=${capture.stage} container-removed=${capture.containerRemoved === true}`);
  }
  if (capture.canarySucceeded !== true || result.resourceSafe !== true ||
    result.licensingCodeMatched === "400006"
  ) {
    throw new Error(`Unity license canary did not pass. Cleanup reason: ${result.reason}.`);
  }
  if (browserStorageProbe) {
    const witness = summarizeBrowserStorageEvidence(capture.browserStorageEvidence, platform);
    if (!witness) {
      const stage = diagnoseBrowserStorageEvidence(capture.browserStorageEvidence);
      log(`BrowserStorage Editor baseline incomplete (${stage}).`);
      throw new Error("The native Editor did not provide a complete BrowserStorage witness.");
    }
    const behavior = witness.distinguishesDenial ? "distinguished" : "reported-available";
    const layout = witness.preferenceLayout ? ` preference-layout=${witness.preferenceLayout}` : "";
    log(`BrowserStorage Editor baseline: denied=${behavior} restored=true preferences-digest=${witness.preferencesDigest}${layout}`);
    if (!witness.distinguishesDenial) {
      throw new Error("BrowserStorage reported an available store during verified denial.");
    }
  }
  return result;
}

function requireNativeResult({ env = process.env } = {}) {
  if (env.GITHUB_REF !== "refs/heads/main" || !/^[a-f0-9]{40}$/.test(env.EXPECTED_HEAD || "") ||
    env.GITHUB_SHA !== env.EXPECTED_HEAD
  ) {
    throw new Error("The native canary did not run on the exact reviewed main commit.");
  }
  const macosPassed = env.REQUESTED === "macos" &&
    env.MACOS_RESULT === "success" && env.LINUX_RESULT === "skipped";
  const linuxPassed = env.REQUESTED === "linux" &&
    env.LINUX_RESULT === "success" && env.MACOS_RESULT === "skipped";
  if ((!macosPassed && !linuxPassed) ||
    env.FALLBACK_RESULT !== "success" || env.CLEANUP_RESULT !== "noop"
  ) {
    throw new Error("The selected native canary or exact-holder fallback failed.");
  }
}

if (require.main === module) {
  const operations = new Map([
    ["--require-result", requireNativeResult],
    [undefined, runNativeCanary]
  ]);
  Promise.resolve().then(() => {
    const run = operations.get(process.argv[2]);
    if (!run || process.argv.length > 3) {
      throw new Error("Invalid native Unity canary operation.");
    }
    return run();
  }).catch((error) => {
    console.error(`::error::${workflowCommandData(error.message)}`);
    process.exitCode = 1;
  });
}

module.exports = {
  DARWIN_EDITOR,
  executeMacosCanary,
  preflightNativeCanary,
  requireNativeResult,
  runNativeCanary
};
