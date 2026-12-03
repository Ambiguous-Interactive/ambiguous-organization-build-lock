"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const test = require("node:test");
const { executeLinuxCanary, preflightLinuxCanary } = require("../.github/dist/linux-unity-license-canary");

const IMAGE_DIGEST = "unityci/editor@sha256:e37aa292de0904f01120e7cfb421e8f17b1788de6dc9ba3807b2dffc0abcb9be";
const IMAGE_ID = "sha256:4ecb5f1f6a44b14994074021cd8c2e23f3156a902e1fb3b83f311732692ab37c";
const EDITOR_PATH = "/opt/unity/Editor/Unity";
const EDITOR_DIGEST = "712e905a817313acd730e6c054d72b9b83585fba9bd5ddbb3c22046bf54f045f";
const CID = "a".repeat(64);
const OWNER_LABEL = "org.ambiguous.unity-license-canary";
const EMAIL = "contact@example.invalid";
const PASSWORD = "synthetic $password; 'quoted'";
const SERIAL = "SC-MOCK-ONLY-0001-0002-0003";
const ENV = {
  "INPUT_UNITY-EMAIL": EMAIL,
  "INPUT_UNITY-PASSWORD": PASSWORD,
  "INPUT_UNITY-SERIAL": SERIAL,
  DOCKER_HOST: "tcp://untrusted.invalid:2376",
  DOCKER_CONTEXT: "untrusted",
  DOCKER_CONFIG: "/untrusted",
  NODE_OPTIONS: "--require=/untrusted",
  HOME: "/untrusted"
};

function dockerFixture(config = {}) {
  const calls = [];
  let exists = false;
  let running = false;
  let name;
  let nonce;
  const spawnImpl = (binary, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    assert.equal(binary, "/usr/bin/docker");
    assert.deepEqual(args.slice(0, 4), ["--config", "/nonexistent", "--host", "unix:///var/run/docker.sock"]);
    assert.equal(options.shell, false);
    assert.equal(options.cwd, "/");
    assert.deepEqual(options.env, { PATH: "/usr/bin:/bin", LC_ALL: "C" });
    const command = args.slice(4);
    const call = { command, input: "" };
    calls.push(call);
    child.stdin.on("data", (data) => { call.input += data.toString("utf8"); });
    child.stdin.on("finish", () => {
      process.nextTick(() => {
        let stdout = "";
        let stderr = "";
        let code = 0;
        if (command[0] === "image") {
          assert.equal(command[1], "inspect");
          assert.equal(command.at(-1), IMAGE_DIGEST);
          stdout = JSON.stringify({
            id: IMAGE_ID, os: "linux", architecture: "amd64", digests: [IMAGE_DIGEST], config: {},
            ...config.image
          });
        } else if (command[0] === "container") {
          switch (command[1]) {
            case "create":
              name = command[command.indexOf("--name") + 1];
              nonce = name.slice("unity-license-canary-".length);
              assert.match(nonce, /^[0-9a-f]{32}$/);
              exists = true;
              stdout = config.invalidCreate ? "invalid" : CID;
              break;
            case "inspect":
              assert.equal(command.at(-1), CID);
              stdout = JSON.stringify({
                id: CID,
                image: IMAGE_ID,
                name: `/${name}`,
                labels: { [OWNER_LABEL]: nonce },
                readOnly: true,
                running,
                mounts: [],
                tmpfs: {
                  "/root": "rw,nosuid,nodev,mode=0700,size=128m",
                  "/tmp": "rw,exec,nosuid,nodev,mode=1777,size=512m",
                  "/var/tmp": "rw,nosuid,nodev,mode=1777,size=64m"
                },
                ...config.container
              });
              break;
            case "start":
              assert.equal(command.at(-1), CID);
              running = true;
              stdout = CID;
              break;
            case "ls":
              assert.ok(command.includes(`label=${OWNER_LABEL}=${nonce}`) || command.includes(`id=${CID}`));
              stdout = exists && !(config.hideLabel && command.includes(`label=${OWNER_LABEL}=${nonce}`)) ? CID : "";
              break;
            case "rm":
              assert.deepEqual(command, ["container", "rm", "--force", CID]);
              exists = config.removeFails === true;
              running = exists;
              break;
            default:
              assert.fail(`unexpected command ${command[1]}`);
          }
        } else if (command[0] === "exec" && command[1] === CID) {
          assert.equal(command[2], "/bin/sh");
          assert.match(command.at(-1), /\/usr\/bin\/sha256sum/);
          stdout = `${config.editorDigest || EDITOR_DIGEST}  ${EDITOR_PATH}`;
        } else if (command[0] === "exec") {
          assert.equal(command[1], "-i");
          assert.equal(command[2], CID);
          assert.equal(command[3], "/bin/sh");
          assert.equal(command.at(-1), nonce);
          code = config.engineExit ?? config.returnExit ?? 0;
          stdout = config.returnEvidence ?? "synthetic Editor return";
          const activationLine = `${nonce} activation ${config.activationExit ?? 0} ${config.activationReceipt ?? 1}`;
          const returnLine = `${nonce} return ${config.returnExit ?? 0} ${config.cancelled ?? 0}`;
          const phases = config.extraMarker ? `${activationLine}\n${returnLine}\n${returnLine}` :
            `${activationLine}\n${returnLine}`;
          stderr = `${config.activationEvidence ?? "synthetic Editor activation"}\n${phases}\n`;
        } else {
          assert.fail(`unexpected command ${command[0]}`);
        }
        child.stdout.end(stdout);
        child.stderr.end(stderr);
        child.emit("close", code, null);
      });
    });
    return child;
  };
  return { calls, spawnImpl };
}

function paidCalls(fixture) {
  return fixture.calls.filter(({ command }) => command[0] === "exec" && command[1] === "-i");
}

function execute(fixture) {
  return executeLinuxCanary({ env: ENV, spawnImpl: fixture.spawnImpl });
}

test("Linux preflight only inspects the exact cached local image", async () => {
  const fixture = dockerFixture();
  await preflightLinuxCanary({ env: ENV, spawnImpl: fixture.spawnImpl, input: "not a public option" });
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.calls[0].input, "");
  assert.equal(fixture.calls[0].command[0], "image");
});

for (const [name, image] of [
  ["digest", { digests: ["unityci/editor@sha256:" + "b".repeat(64)] }],
  ["image identity", { id: "sha256:" + "b".repeat(64) }],
  ["architecture", { architecture: "arm64" }],
  ["volume declaration", { config: { Volumes: { "/opt/unity": {} } } }]
]) {
  test(`Linux preflight refuses a substituted ${name}`, async () => {
    const fixture = dockerFixture({ image });
    await assert.rejects(preflightLinuxCanary({ spawnImpl: fixture.spawnImpl }), /reviewed image identity/);
    assert.equal(fixture.calls.length, 1);
  });
}

test("one private Linux container owns activation, return, and verified removal", async () => {
  const fixture = dockerFixture({
    returnEvidence: `return echoed ${EMAIL}, ${PASSWORD}, ${SERIAL}`,
    activationEvidence: `activation echoed ${PASSWORD}`,
    returnExit: 7
  });
  const result = await execute(fixture);
  const create = fixture.calls.find(({ command }) => command[1] === "create").command;
  assert.ok(create.includes(IMAGE_ID));
  for (const flag of ["--pull=never", "--read-only", "--rm", "--init", "--tmpfs", "--cap-drop"]) {
    assert.ok(create.includes(flag));
  }
  for (const flag of ["--mount", "--volume", "-v", "--privileged"]) {
    assert.ok(!create.includes(flag));
  }
  assert.deepEqual(create.slice(create.indexOf("--log-driver"), create.indexOf("--log-driver") + 2),
    ["--log-driver", "none"]);
  const [paid] = paidCalls(fixture);
  assert.equal(paidCalls(fixture).length, 1);
  assert.equal(paid.input, `${EMAIL}\n${PASSWORD}\n${SERIAL}\n`);
  const shell = paid.command[5];
  assert.ok(shell.indexOf('-serial "$serial"') < shell.indexOf("-returnlicense"));
  assert.equal(shell.match(/-projectPath "\$project"/g).length, 2);
  assert.equal(shell.match(/\/usr\/bin\/timeout --kill-after=5s 120s/g).length, 2);
  assert.ok(fixture.calls.every(({ command }) =>
    [EMAIL, PASSWORD, SERIAL].every((secret) => command.every((part) => !part.includes(secret)))));
  assert.ok(fixture.calls.filter((item) => item !== paid).every(({ input }) => input === ""));
  assert.deepEqual(fixture.calls.slice(-3).map(({ command }) => command[1]), ["rm", "ls", "ls"]);
  assert.equal(result.evidence.toString(), "return echoed [REDACTED], [REDACTED], [REDACTED]");
  assert.ok(!result.activationEvidence.includes(PASSWORD));
  assert.equal(result.returnLogDigest, crypto.createHash("sha256").update(result.evidence).digest("hex"));
  assert.equal(result.exitCode, 7);
  assert.equal(result.captureComplete, true);
  assert.equal(result.commandCompleted, true);
  assert.equal(result.canarySucceeded, true);
  assert.equal(result.containerRemoved, true);
});

for (const [name, config] of [
  ["bind mount", { container: { mounts: [{ Type: "bind", Destination: "/root" }] } }],
  ["Editor hash", { editorDigest: "b".repeat(64) }],
  ["malformed creation receipt", { invalidCreate: true }]
]) {
  test(`Linux canary cleans up before credentials on a ${name} failure`, async () => {
    const fixture = dockerFixture(config);
    const result = await execute(fixture);
    assert.equal(paidCalls(fixture).length, 0);
    assert.equal(result.containerRemoved, true);
    assert.equal(result.canarySucceeded, false);
    assert.equal(result.evidence, undefined);
    assert.deepEqual(fixture.calls.slice(-3).map(({ command }) => command[1]), ["rm", "ls", "ls"]);
  });
}

test("Linux canary leaves a substituted container alone", async () => {
  const fixture = dockerFixture({ container: { labels: { [OWNER_LABEL]: "foreign" } } });
  const result = await execute(fixture);
  assert.equal(paidCalls(fixture).length, 0);
  assert.ok(!fixture.calls.some(({ command }) => command[1] === "rm"));
  assert.equal(result.containerRemoved, false);
  assert.equal(result.canarySucceeded, false);
});

test("activation incidents remain available when activation fails", async () => {
  const fixture = dockerFixture({ activationExit: 1, activationReceipt: 0, activationEvidence: "Unity error 20111" });
  const result = await execute(fixture);
  assert.equal(result.canarySucceeded, false);
  assert.equal(result.captureComplete, true);
  assert.equal(result.containerRemoved, true);
  assert.match(result.activationEvidence.toString(), /20111/);
  assert.doesNotMatch(result.evidence.toString(), /20111/);
});

test("phase-control rows never count as Unity account-limit evidence", async () => {
  const fixture = dockerFixture();
  const nonce = "a20111b".padEnd(32, "a");
  const result = await executeLinuxCanary({
    env: ENV,
    spawnImpl: fixture.spawnImpl,
    randomBytes: () => Buffer.from(nonce, "hex")
  });
  assert.equal(result.canarySucceeded, true);
  assert.doesNotMatch(result.activationEvidence.toString(), /20111/);
});

for (const [name, config] of [
  ["aborted return", { cancelled: 1 }],
  ["timed-out return", { returnExit: 124 }],
  ["signalled return", { returnExit: 130 }],
  ["contradictory phase exit", { engineExit: 3 }],
  ["duplicate phase marker", { extraMarker: true }],
  ["missing label with the container ID still listed", { hideLabel: true }],
  ["unremoved container", { removeFails: true }],
  ["truncated return", { returnEvidence: "x".repeat(8 * 1024 * 1024 + 1) }]
]) {
  test(`Linux canary cannot attest cleanup after a ${name}`, async () => {
    const fixture = dockerFixture(config);
    const result = await execute(fixture);
    assert.equal(result.commandCompleted, false);
    assert.equal(result.canarySucceeded, false);
    assert.equal(result.containerRemoved, config.removeFails !== true && config.hideLabel !== true);
  });
}

test("newline-delimited Linux credentials are rejected before Docker state changes", async () => {
  const fixture = dockerFixture();
  await assert.rejects(executeLinuxCanary({
    env: { ...ENV, "INPUT_UNITY-PASSWORD": "synthetic\ninvalid" },
    spawnImpl: fixture.spawnImpl
  }), /valid email, password, and serial/);
  assert.equal(fixture.calls.length, 0);
});
