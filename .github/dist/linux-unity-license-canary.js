"use strict";

const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { TextDecoder } = require("node:util");
const { redactedEvidence } = require("./return-unity-license");

const DOCKER = "/usr/bin/docker";
const DOCKER_HOST = "unix:///var/run/docker.sock";
const IMAGE_DIGEST = "unityci/editor@sha256:e37aa292de0904f01120e7cfb421e8f17b1788de6dc9ba3807b2dffc0abcb9be";
const IMAGE_ID = "sha256:4ecb5f1f6a44b14994074021cd8c2e23f3156a902e1fb3b83f311732692ab37c";
const EDITOR = "/opt/unity/Editor/Unity";
const EDITOR_DIGEST = "712e905a817313acd730e6c054d72b9b83585fba9bd5ddbb3c22046bf54f045f";
const OWNER_LABEL = "org.ambiguous.unity-license-canary";
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const DOCKER_TIMEOUT_MS = 20_000;
const EDITOR_IDENTITY_TIMEOUT_MS = 45_000;
const LIFECYCLE_TIMEOUT_MS = 260_000;
const CONTROL_BYTES = 64 * 1024;
const EVIDENCE_BYTES = 8 * 1024 * 1024;
const TMPFS = {
  "/root": "rw,nosuid,nodev,mode=0700,size=128m",
  "/tmp": "rw,exec,nosuid,nodev,mode=1777,size=512m",
  "/var/tmp": "rw,nosuid,nodev,mode=1777,size=64m"
};
const IMAGE_FORMAT = '{"id":{{json .Id}},"os":{{json .Os}},"architecture":{{json .Architecture}},"digests":{{json .RepoDigests}},"config":{{json .Config}}}';
const CONTAINER_FORMAT = '{"id":{{json .Id}},"image":{{json .Image}},"name":{{json .Name}},"labels":{{json .Config.Labels}},"readOnly":{{json .HostConfig.ReadonlyRootfs}},"running":{{json .State.Running}},"mounts":{{json .Mounts}},"tmpfs":{{json .HostConfig.Tmpfs}}}';
const VERIFY_EDITOR = `test "$(/usr/bin/readlink -f -- '${EDITOR}')" = '${EDITOR}' &&
test -x /usr/bin/timeout && exec /usr/bin/sha256sum -- '${EDITOR}'`;

const LIFECYCLE = `
trap '' PIPE
cancelled=0
trap 'cancelled=1' INT TERM HUP
umask 077
project=/tmp/unity-license-canary/BlankProject
/usr/bin/mkdir -p -- "$project/Assets" || exit 125
IFS= read -r email && IFS= read -r password && IFS= read -r serial || exit 125
editor='${EDITOR}'
/usr/bin/timeout --kill-after=5s 120s "$editor" -quit -batchmode -nographics -disableManagedDebugger \
  -projectPath "$project" -serial "$serial" -username "$email" -password "$password" -logFile - </dev/null >&2
activation=$?
receipt=0
for directory in /root/.local/share/unity3d/Unity /root/.config/unity3d/Unity; do
  for file in Unity_lic.ulf UnityEntitlementLicense.xml; do
    receipt_path="$directory/$file"
    if [ -f "$receipt_path" ] && [ -s "$receipt_path" ] &&
      [ "$(/usr/bin/readlink -f -- "$receipt_path")" = "$receipt_path" ]; then
      receipt=1
    fi
  done
done
printf '\\n%s activation %s %s\\n' "$1" "$activation" "$receipt" >&2
/usr/bin/timeout --kill-after=5s 120s "$editor" -quit -batchmode -nographics -disableManagedDebugger \
  -projectPath "$project" -returnlicense -username "$email" -password "$password" -logFile - </dev/null 2>&1
returned=$?
printf '\\n%s return %s %s\\n' "$1" "$returned" "$cancelled" >&2
exit "$returned"
`;

function collect(stream, limit) {
  const chunks = [];
  let size = 0;
  let overflow = false;
  stream.on("data", (chunk) => {
    if (size + chunk.length > limit) {
      overflow = true;
    }
    if (!overflow) {
      chunks.push(chunk);
      size += chunk.length;
    }
  });
  return () => ({ bytes: Buffer.concat(chunks), complete: !overflow });
}

function docker(args, { input, timeout = DOCKER_TIMEOUT_MS, limit = CONTROL_BYTES, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    const child = spawnImpl(DOCKER, ["--config", "/nonexistent", "--host", DOCKER_HOST, ...args], {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      shell: false,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const stdout = collect(child.stdout, limit);
    const stderr = collect(child.stderr, limit);
    let inputFailed = false;
    let timedOut = false;
    let stopWaiting;
    let settled = false;
    child.stdin.on("error", () => {
      inputFailed = true;
    });
    const finish = (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(deadline);
      clearTimeout(stopWaiting);
      resolve({ stdout: stdout(), stderr: stderr(), code, signal, timedOut, inputFailed });
    };
    const deadline = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      if (!settled) {
        stopWaiting = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          finish(null, "SIGKILL");
        }, 1_000);
      }
    }, timeout);
    child.once("error", () => finish(null, null));
    child.once("close", finish);
    if (input === undefined) {
      child.stdin.end();
    } else {
      child.stdin.end(input);
    }
  });
}

function reliable(result) {
  return result.signal === null && !result.timedOut && !result.inputFailed &&
    result.stdout.complete && result.stderr.complete;
}

function controlText(result) {
  if (!reliable(result) || result.code !== 0) {
    throw new Error("The fixed local Docker operation did not complete.");
  }
  return result.stdout.bytes.toString("utf8").trim();
}

async function preflightLinuxCanary(options = {}) {
  const image = controlJSON(await docker([
    "image", "inspect", "--format", IMAGE_FORMAT, IMAGE_DIGEST
  ], { spawnImpl: options.spawnImpl }));
  if (
    image.id !== IMAGE_ID ||
    image.os !== "linux" ||
    image.architecture !== "amd64" ||
    !Array.isArray(image.digests) ||
    !image.digests.includes(IMAGE_DIGEST) ||
    !image.config || typeof image.config !== "object" ||
    (image.config.Volumes && Object.keys(image.config.Volumes).length !== 0)
  ) {
    throw new Error("The local Unity Docker image does not match the reviewed image identity.");
  }
}

function controlJSON(result) {
  const text = controlText(result);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Docker did not return valid canary metadata.");
  }
}

function credentialInput(env) {
  const values = ["UNITY-EMAIL", "UNITY-PASSWORD", "UNITY-SERIAL"].map((key) => env[`INPUT_${key}`]);
  if (values.some((value) => typeof value !== "string" || !value.trim() ||
    /[\0\r\n]/.test(value) || Buffer.byteLength(value) > 4_096)) {
    throw new Error("The Linux Unity canary requires valid email, password, and serial inputs.");
  }
  return { values, input: Buffer.from(`${values.join("\n")}\n`) };
}

function containerArgs(name, nonce) {
  const tmpfsArgs = Object.entries(TMPFS).flatMap(([target, value]) => ["--tmpfs", `${target}:${value}`]);
  return [
    "container", "create", "--pull=never", "--platform", "linux/amd64",
    "--name", name, "--label", `${OWNER_LABEL}=${nonce}`,
    "--rm", "--init", "--read-only", "--network", "bridge", "--ipc", "private",
    "--user", "0:0", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--log-driver", "none", "--workdir", "/tmp",
    "--env", "HOME=/root",
    "--env", "XDG_CONFIG_HOME=/root/.config",
    "--env", "XDG_CACHE_HOME=/root/.cache",
    "--env", "XDG_DATA_HOME=/root/.local/share",
    "--env", "TMPDIR=/tmp", ...tmpfsArgs,
    "--entrypoint", "/bin/sleep", IMAGE_ID, "360"
  ];
}

async function inspectContainer(run, id, name, nonce) {
  const container = controlJSON(await run([
    "container", "inspect", "--format", CONTAINER_FORMAT, id
  ]));
  if (container.id !== id || container.name !== `/${name}` ||
    container.image !== IMAGE_ID || container.labels?.[OWNER_LABEL] !== nonce) {
    throw new Error("The Docker container does not match its reviewed canary ownership.");
  }
  return container;
}

async function requireIsolation(run, id, name, nonce) {
  const container = await inspectContainer(run, id, name, nonce);
  if (container.readOnly !== true || container.running !== true ||
    !Array.isArray(container.mounts) ||
    container.mounts.some((mount) => mount.Type !== "tmpfs" || !(mount.Destination in TMPFS)) ||
    Object.keys(container.tmpfs || {}).length !== Object.keys(TMPFS).length ||
    Object.entries(TMPFS).some(([target, value]) => container.tmpfs?.[target] !== value)) {
    throw new Error("The Linux Unity canary does not have a read-only image and private writable state.");
  }
}

async function removeContainer(run, name, nonce, id) {
  const list = async (filter) => controlText(await run([
    "container", "ls", "--all", "--no-trunc", "--filter", filter, "--format", "{{.ID}}"
  ]));
  const label = `label=${OWNER_LABEL}=${nonce}`;
  const found = await list(label);
  if (found === "") {
    return !id || await list(`id=${id}`) === "";
  }
  if (!CONTAINER_ID.test(found) || (id && id !== found)) {
    return false;
  }
  await inspectContainer(run, found, name, nonce);
  await run(["container", "rm", "--force", found]);
  return await list(`id=${found}`) === "" && await list(label) === "";
}

function phaseOutcomes(activation, nonce) {
  const markers = activation?.toString("utf8").split(/\r?\n/).filter((line) => line.startsWith(`${nonce} `)) || [];
  if (markers.length !== 2) {
    return null;
  }
  const activationStatus = /^activation ([0-9]{1,3}) ([01])$/.exec(markers[0].slice(nonce.length + 1));
  const returnStatus = /^return ([0-9]{1,3}) ([01])$/.exec(markers[1].slice(nonce.length + 1));
  if (!activationStatus || !returnStatus || Number(activationStatus[1]) > 255 || Number(returnStatus[1]) > 255) {
    return null;
  }
  return {
    activationExitCode: Number(activationStatus[1]),
    activationReceipt: activationStatus[2] === "1",
    activated: activationStatus[1] === "0" && activationStatus[2] === "1",
    returnExitCode: Number(returnStatus[1]),
    cancelled: returnStatus[2] === "1"
  };
}

function protectEvidence(capture, values, nonce) {
  try {
    if (!nonce) {
      return redactedEvidence([capture.bytes], values);
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(capture.bytes);
    const lines = text.split("\n").filter((line) => !line.startsWith(`${nonce} `));
    return redactedEvidence([Buffer.from(lines.join("\n"))], values);
  } catch {
    return undefined;
  }
}

async function executeLinuxCanary(options = {}) {
  const { values, input } = credentialInput(options.env || process.env);
  const run = (args, limits) => docker(args, { spawnImpl: options.spawnImpl, ...limits });
  const nonce = (options.randomBytes || crypto.randomBytes)(16).toString("hex");
  if (!/^[a-f0-9]{32}$/.test(nonce)) {
    input.fill(0);
    throw new Error("Linux Unity canary could not generate an owning identity.");
  }
  const name = `unity-license-canary-${nonce}`;
  let cancelled = false;
  const onCancel = () => { cancelled = true; };
  process.on("SIGINT", onCancel);
  process.on("SIGTERM", onCancel);
  let mayHaveContainer = false;
  let containerRemoved = false;
  let containerID;
  let capture;
  let stage = "image-preflight";
  try {
    await preflightLinuxCanary({ spawnImpl: options.spawnImpl });
    if (!cancelled) {
      stage = "container-create";
      mayHaveContainer = true;
      const created = controlText(await run(containerArgs(name, nonce)));
      if (!CONTAINER_ID.test(created)) {
        throw new Error("Docker did not report a valid canary container ID.");
      }
      containerID = created;
      await inspectContainer(run, containerID, name, nonce);
      controlText(await run(["container", "start", containerID]));
      stage = "container-isolation";
      await requireIsolation(run, containerID, name, nonce);
      stage = "editor-identity";
      const fingerprint = controlText(await run([
        "exec", containerID, "/bin/sh", "-c", VERIFY_EDITOR
      ], { timeout: EDITOR_IDENTITY_TIMEOUT_MS }));
      if (fingerprint !== `${EDITOR_DIGEST}  ${EDITOR}`) {
        throw new Error("The Editor does not match the reviewed executable digest.");
      }
      if (!cancelled) {
        stage = "license-lifecycle";
        capture = await run(["exec", "-i", containerID, "/bin/sh", "-c", LIFECYCLE, "unity-license-canary", nonce], {
          input, timeout: LIFECYCLE_TIMEOUT_MS, limit: EVIDENCE_BYTES
        });
      }
    }
  } catch {
    capture = undefined;
  } finally {
    input.fill(0);
    try {
      containerRemoved = !mayHaveContainer || await removeContainer(run, name, nonce, containerID);
    } catch {
      containerRemoved = false;
    } finally {
      process.removeListener("SIGINT", onCancel);
      process.removeListener("SIGTERM", onCancel);
    }
  }

  const activationEvidence = capture ? protectEvidence(capture.stderr, values, nonce) : undefined;
  const evidence = capture ? protectEvidence(capture.stdout, values) : undefined;
  const phases = phaseOutcomes(capture?.stderr.bytes, nonce);
  const captureComplete = Boolean(capture && reliable(capture) && evidence && activationEvidence);
  const commandCompleted = Boolean(captureComplete && phases && capture.code === phases.returnExitCode &&
    phases.returnExitCode < 124 && !cancelled && !phases.cancelled && containerRemoved);
  const exitCode = phases?.returnExitCode ?? 1;
  return {
    evidence,
    activationEvidence,
    returnLogDigest: evidence ? crypto.createHash("sha256").update(evidence).digest("hex") : "",
    commandCompleted,
    captureComplete,
    exitCode,
    canarySucceeded: commandCompleted && phases.activated,
    containerRemoved,
    cancelled: cancelled || phases?.cancelled === true,
    activationExitCode: phases?.activationExitCode ?? null,
    activationReceipt: phases?.activationReceipt ?? false,
    timedOut: capture?.timedOut === true || phases?.returnExitCode === 124 || phases?.activationExitCode === 124,
    stage: !containerRemoved ? "container-cleanup" : stage
  };
}

module.exports = { executeLinuxCanary, preflightLinuxCanary };
