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
const DOCKER_TERMINATION_GRACE_MS = 1_000;
const EDITOR_IDENTITY_TIMEOUT_MS = 45_000;
const LIFECYCLE_TIMEOUT_MS = 260_000;
const CONTROL_BYTES = 64 * 1024;
const EVIDENCE_BYTES = 8 * 1024 * 1024;
const PROBE_FILE_BYTES = 512 * 1024;
const PROBE_RECEIPT_BYTES = 32 * 1024;
const PROBE_TIMEOUT_SECONDS = 660;
const PROBE_DRAIN_SECONDS = 5;
const PROBE_GUARD_START_SECONDS = 5;
const PROBE_WATCHDOG_SECONDS = PROBE_TIMEOUT_SECONDS + PROBE_DRAIN_SECONDS + PROBE_GUARD_START_SECONDS;
const PROBE_TERMINATION_SECONDS = 5;
const PROBE_LIFECYCLE_TIMEOUT_MS = LIFECYCLE_TIMEOUT_MS + (PROBE_WATCHDOG_SECONDS + PROBE_TERMINATION_SECONDS) * 1_000;
const PROBE_CONTAINER_SLACK_MS = 90_000;
const PROBE_DIRECTORY = "/tmp/browser-storage-probe";
const PROBE_RECEIPT = `${PROBE_DIRECTORY}/receipt.json`;
const TMPFS = {
  "/root": "rw,nosuid,nodev,mode=0700,size=128m",
  "/tmp": "rw,exec,nosuid,nodev,mode=1777,size=512m",
  "/var/tmp": "rw,nosuid,nodev,mode=1777,size=64m"
};
const PROBE_TMPFS = {
  ...TMPFS,
  "/root": "rw,nosuid,nodev,mode=0700,size=512m",
  "/tmp": "rw,exec,nosuid,nodev,mode=1777,size=4g"
};
const IMAGE_FORMAT = '{"id":{{json .Id}},"os":{{json .Os}},"architecture":{{json .Architecture}},"digests":{{json .RepoDigests}},"config":{{json .Config}}}';
const CONTAINER_FORMAT = '{"id":{{json .Id}},"image":{{json .Image}},"name":{{json .Name}},"labels":{{json .Config.Labels}},"readOnly":{{json .HostConfig.ReadonlyRootfs}},"running":{{json .State.Running}},"mounts":{{json .Mounts}},"tmpfs":{{json .HostConfig.Tmpfs}}}';
const VERIFY_EDITOR = `test "$(/usr/bin/readlink -f -- '${EDITOR}')" = '${EDITOR}' &&
test -x /usr/bin/timeout && exec /usr/bin/sha256sum -- '${EDITOR}'`;

const PROBE_PROCESS_GUARD = `
import ctypes
import os
import signal
import subprocess
import sys
import time

UNCONFIRMED_DRAIN = 70
DRAINED_WITHOUT_RECEIPT = 78
PR_SET_CHILD_SUBREAPER = 36
CHILDREN_PATH = f"/proc/self/task/{os.getpid()}/children"

def drain_children(seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            reaped, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return True
        if reaped:
            continue
        with open(CHILDREN_PATH, encoding="ascii") as children:
            listed = children.read(65537)
        if len(listed) > 65536:
            return False
        # These direct children cannot recycle a PID before this process reaps it.
        # Killing a parent makes this subreaper adopt its remaining descendants.
        for entry in listed.split():
            pid = int(entry)
            if pid <= 1:
                return False
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        time.sleep(0.025)
    return False

def main():
    libc = ctypes.CDLL(None)
    libc.prctl.argtypes = [ctypes.c_int] + [ctypes.c_ulong] * 4
    libc.prctl.restype = ctypes.c_int
    if libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
        return UNCONFIRMED_DRAIN
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    with open(CHILDREN_PATH, encoding="ascii") as children:
        children.read(1)
    if sys.argv[1:] == ["preflight"]:
        return 0

    interrupted = False
    def interrupt(signum, frame):
        nonlocal interrupted
        interrupted = True

    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, interrupt)
    driver_timeout, drain_timeout = map(float, sys.argv[1:3])
    driver_code = None
    try:
        driver = subprocess.Popen([sys.executable, *sys.argv[3:]])
        deadline = time.monotonic() + driver_timeout
        while not interrupted and time.monotonic() < deadline:
            driver_code = driver.poll()
            if driver_code is not None:
                break
            time.sleep(0.025)
    except OSError:
        pass
    if not drain_children(drain_timeout):
        return UNCONFIRMED_DRAIN
    if interrupted or driver_code not in (0, 1):
        return DRAINED_WITHOUT_RECEIPT
    return 0

try:
    raise SystemExit(main())
except (OSError, ValueError):
    raise SystemExit(UNCONFIRMED_DRAIN)
`;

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
for directory in /root/.local/share/unity3d/Unity /root/.config/unity3d/Unity "$XDG_CONFIG_HOME/unity3d/Unity"; do
  for file in Unity_lic.ulf UnityEntitlementLicense.xml; do
    receipt_path="$directory/$file"
    if [ -f "$receipt_path" ] && [ -s "$receipt_path" ] &&
      [ "$(/usr/bin/readlink -f -- "$receipt_path")" = "$receipt_path" ]; then
      receipt=1
    fi
  done
done
printf '\\n%s activation %s %s\\n' "$1" "$activation" "$receipt" >&2
if [ "$2" = "probe" ] && [ "$activation" -eq 0 ] && [ "$receipt" -eq 1 ] && [ "$cancelled" -eq 0 ]; then
  WUH_NATIVE_EDITOR_LICENSE_ACQUIRED=true /usr/bin/timeout --kill-after=${PROBE_TERMINATION_SECONDS}s ${PROBE_WATCHDOG_SECONDS}s \
    /usr/bin/python3 -c "$3" ${PROBE_TIMEOUT_SECONDS} ${PROBE_DRAIN_SECONDS} \
    '${PROBE_DIRECTORY}/run_browser_storage_probe.py' --editor "$editor" </dev/null \
    >'${PROBE_RECEIPT}.partial' 2>/dev/null
  case "$?" in
    0) /usr/bin/mv -- '${PROBE_RECEIPT}.partial' '${PROBE_RECEIPT}' 2>/dev/null ;;
    78) ;;
    *) printf '\\n%s probe-drain-unconfirmed\\n' "$1" >&2; exit 125 ;;
  esac
fi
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
        }, DOCKER_TERMINATION_GRACE_MS);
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

function containerArgs(name, nonce, tmpfs, lifeSeconds, configHome) {
  const tmpfsArgs = Object.entries(tmpfs).flatMap(([target, value]) => ["--tmpfs", `${target}:${value}`]);
  return [
    "container", "create", "--pull=never", "--platform", "linux/amd64",
    "--name", name, "--label", `${OWNER_LABEL}=${nonce}`,
    "--rm", "--init", "--read-only", "--network", "bridge", "--ipc", "private",
    "--user", "0:0", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--log-driver", "none", "--workdir", "/tmp",
    "--env", "HOME=/root",
    "--env", `XDG_CONFIG_HOME=${configHome}`,
    "--env", "XDG_CACHE_HOME=/root/.cache",
    "--env", "XDG_DATA_HOME=/root/.local/share",
    "--env", "TMPDIR=/tmp", ...tmpfsArgs,
    "--entrypoint", "/bin/sleep", IMAGE_ID, lifeSeconds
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

async function requireIsolation(run, id, name, nonce, tmpfs) {
  const container = await inspectContainer(run, id, name, nonce);
  if (container.readOnly !== true || container.running !== true ||
    !Array.isArray(container.mounts) ||
    container.mounts.some((mount) => mount.Type !== "tmpfs" || !(mount.Destination in tmpfs)) ||
    Object.keys(container.tmpfs || {}).length !== Object.keys(tmpfs).length ||
    Object.entries(tmpfs).some(([target, value]) => container.tmpfs?.[target] !== value)) {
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

function browserStorageInputs(probe) {
  if (probe === undefined) {
    return null;
  }
  return [
    ["run_browser_storage_probe.py", probe?.driver],
    ["BrowserStorageProbe.cs", probe?.managed],
    ["BrowserStorage.cs", probe?.source],
    ["LinuxEditorPlayerPrefs.cs", probe?.linuxSource],
    ["MacEditorPlayerPrefs.cs", probe?.macSource]
  ].map(([name, bytes]) => {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > PROBE_FILE_BYTES) {
      throw new Error("Linux BrowserStorage probe requires five bounded source files.");
    }
    return { path: `${PROBE_DIRECTORY}/${name}`, bytes: Buffer.from(bytes) };
  });
}

async function stageBrowserStorageInputs(run, id, files) {
  controlText(await run([
    "exec", id, "/bin/sh", "-c",
    'test -x /usr/bin/python3 && /usr/bin/python3 -c "$1" preflight && /usr/bin/mkdir -m 0700 -- "$2"',
    "unity-browser-storage", PROBE_PROCESS_GUARD, PROBE_DIRECTORY
  ]));
  for (const { path, bytes } of files) {
    controlText(await run([
      "exec", "-i", id, "/bin/sh", "-c", 'umask 077; set -C; exec /usr/bin/cat >"$1"',
      "unity-browser-storage", path
    ], { input: bytes }));
  }
  const hashes = controlText(await run(["exec", id, "/usr/bin/sha256sum", "--", ...files.map((file) => file.path)]));
  const expected = files.map(({ path, bytes }) =>
    `${crypto.createHash("sha256").update(bytes).digest("hex")}  ${path}`
  ).join("\n");
  if (hashes !== expected) {
    throw new Error("Linux BrowserStorage probe source bytes changed during staging.");
  }
}

async function readBrowserStorageReceipt(run, id) {
  try {
    const captured = await run([
      "exec", id, "/bin/sh", "-c",
      'test -f "$1" && test "$(/usr/bin/readlink -f -- "$1")" = "$1" && exec /usr/bin/head -c "$2" -- "$1"',
      "unity-browser-storage", PROBE_RECEIPT, String(PROBE_RECEIPT_BYTES + 1)
    ], { limit: PROBE_RECEIPT_BYTES });
    if (!reliable(captured) || captured.code !== 0) {
      return undefined;
    }
    const receipt = new TextDecoder("utf-8", { fatal: true }).decode(captured.stdout.bytes).trim();
    const data = JSON.parse(receipt);
    return data && typeof data === "object" && !Array.isArray(data) ? receipt : undefined;
  } catch {
    return undefined;
  }
}

function browserStorageContainerLifetimeSeconds(fileCount) {
  // PID 1 can start before Docker reports start. Isolation, mkdir, file hashes,
  // and the receipt read also run under the default Docker command bound.
  const controlCount = fileCount + 5;
  const dockerTail = (controlCount + 2) * DOCKER_TERMINATION_GRACE_MS;
  const totalMs = controlCount * DOCKER_TIMEOUT_MS + EDITOR_IDENTITY_TIMEOUT_MS +
    PROBE_LIFECYCLE_TIMEOUT_MS + dockerTail + PROBE_CONTAINER_SLACK_MS;
  return Math.ceil(totalMs / 1_000);
}

async function executeLinuxCanary(options = {}) {
  const probe = browserStorageInputs(options.browserStorageProbe);
  const tmpfs = probe ? PROBE_TMPFS : TMPFS;
  const lifecycleTimeout = probe ? PROBE_LIFECYCLE_TIMEOUT_MS : LIFECYCLE_TIMEOUT_MS;
  const containerLifetime = probe ? browserStorageContainerLifetimeSeconds(probe.length) : 360;
  const configHome = probe ? "/root/.browser-storage-config" : "/root/.config";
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
  let browserStorageEvidence;
  let stage = "image-preflight";
  try {
    await preflightLinuxCanary({ spawnImpl: options.spawnImpl });
    if (!cancelled) {
      stage = "container-create";
      mayHaveContainer = true;
      const created = controlText(await run(containerArgs(name, nonce, tmpfs, String(containerLifetime), configHome)));
      if (!CONTAINER_ID.test(created)) {
        throw new Error("Docker did not report a valid canary container ID.");
      }
      containerID = created;
      await inspectContainer(run, containerID, name, nonce);
      controlText(await run(["container", "start", containerID]));
      stage = "container-isolation";
      await requireIsolation(run, containerID, name, nonce, tmpfs);
      stage = "editor-identity";
      const fingerprint = controlText(await run([
        "exec", containerID, "/bin/sh", "-c", VERIFY_EDITOR
      ], { timeout: EDITOR_IDENTITY_TIMEOUT_MS }));
      if (fingerprint !== `${EDITOR_DIGEST}  ${EDITOR}`) {
        throw new Error("The Editor does not match the reviewed executable digest.");
      }
      if (probe && !cancelled) {
        stage = "browser-storage-staging";
        await stageBrowserStorageInputs(run, containerID, probe);
      }
      if (!cancelled) {
        stage = "license-lifecycle";
        const command = ["exec", "-i", containerID, "/bin/sh", "-c", LIFECYCLE, "unity-license-canary", nonce];
        if (probe) {
          command.push("probe", PROBE_PROCESS_GUARD);
        }
        capture = await run(command, { input, timeout: lifecycleTimeout, limit: EVIDENCE_BYTES });
        const phases = probe && phaseOutcomes(capture.stderr.bytes, nonce);
        if (phases?.activated && !phases.cancelled && !cancelled &&
          reliable(capture) && capture.code === phases.returnExitCode) {
          browserStorageEvidence = await readBrowserStorageReceipt(run, containerID);
        }
        if (probe && capture.code === 125 &&
          capture.stderr.bytes.toString("utf8").split("\n").includes(`${nonce} probe-drain-unconfirmed`)) {
          stage = "browser-storage-drain";
        }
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
    browserStorageEvidence,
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
