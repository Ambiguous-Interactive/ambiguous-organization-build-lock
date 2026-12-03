"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { classifyCapturedReturn } = require("./classify-unity-cleanup-evidence");
const {
  captureEditorCommand,
  editorEnvironment,
  verifyInstalledEditor,
  workflowCommandData
} = require("./return-unity-license");

const DARWIN_EDITOR =
  "/Applications/Unity/Hub/Editor/6000.5.2f1/Unity.app/Contents/MacOS/Unity";

const DARWIN_SERIAL_LICENSE = "/Library/Application Support/Unity/Unity_lic.ulf";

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
  licenseState = macosLicenseState,
  log = console.log
} = {}) {
  if (platform === "linux") {
    const { preflightLinuxCanary } = require("./linux-unity-license-canary");
    await preflightLinuxCanary();
    log("Verified the pinned Linux Unity image in the local Docker cache.");
    return;
  }
  if (platform !== "darwin") {
    throw new Error("The native license canary requires macOS or Linux.");
  }
  await verify(DARWIN_EDITOR, macosEditorOptions(env));
  requireCleanMacosState(licenseState);
  log("Verified the signed Unity 6000.5.2f1 Hub Editor and absent local licenses.");
}

async function executeMacosCanary({
  env = process.env,
  verify = verifyInstalledEditor,
  capture = captureEditorCommand,
  licenseState = macosLicenseState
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
  let capture;
  if (platform === "darwin") {
    capture = await runMacos({ env });
  } else if (platform === "linux") {
    canaryCredentials(env);
    const { executeLinuxCanary } = require("./linux-unity-license-canary");
    capture = await executeLinuxCanary({ env });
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
    ["--preflight", preflightNativeCanary],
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
