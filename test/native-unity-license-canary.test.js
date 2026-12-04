"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { classifyCapturedReturn } = require("../.github/dist/classify-unity-cleanup-evidence");
const {
  DARWIN_EDITOR,
  executeMacosCanary,
  preflightNativeCanary,
  requireNativeResult,
  runNativeCanary
} = require("../.github/dist/native-unity-license-canary");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-unity-canary-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    RUNNER_TEMP: root,
    GITHUB_OUTPUT: path.join(root, "outputs"),
    "INPUT_UNITY-EMAIL": "account@example.invalid",
    "INPUT_UNITY-PASSWORD": "synthetic-password",
    "INPUT_UNITY-SERIAL": "synthetic-serial"
  };
}

function proof(text) {
  const evidence = Buffer.from(text);
  return {
    evidence,
    returnLogDigest: crypto.createHash("sha256").update(evidence).digest("hex"),
    captureComplete: true,
    commandCompleted: true,
    exitCode: 0,
    canarySucceeded: true
  };
}

const RETURN_PROOF = [
  "[Licensing::Module] Successfully returned the entitlement license",
  "[Licensing::Client] Successfully returned ULF license with serial number: [REDACTED]"
].join("\n");

test("preflight accepts only the fixed signed macOS editor context", async (t) => {
  const env = fixture(t);
  const calls = [];
  const verify = async (editor, context) => calls.push([editor, context.platform]);
  const licenseState = () => ({ present: false, issuedSerial: false });
  await preflightNativeCanary({ env, platform: "darwin", verify, licenseState, log() {} });
  assert.deepEqual(calls, [[DARWIN_EDITOR, "darwin"]]);
  await assert.rejects(
    preflightNativeCanary({ env, platform: "win32", verify }),
    /requires macOS or Linux/
  );
  assert.equal(calls.length, 1);
});

test("macOS attempts a return from the same signed context after an activation error", async (t) => {
  const env = fixture(t);
  const calls = [];
  const verification = [];
  const result = await executeMacosCanary({
    env,
    verify: async (editor) => verification.push(editor),
    licenseState: () => ({ present: false, issuedSerial: false }),
    capture: async (command) => {
      calls.push(command);
      if (calls.length === 1) {
        throw new Error("synthetic activation error");
      }
      return proof(RETURN_PROOF);
    }
  });
  assert.deepEqual(verification, [DARWIN_EDITOR, DARWIN_EDITOR]);
  assert.equal(calls[0].executable, calls[1].executable);
  assert.deepEqual(calls[0].childEnvironment, calls[1].childEnvironment);
  assert.ok(calls[0].argumentsList.includes("-serial"));
  assert.ok(calls[1].argumentsList.includes("-returnlicense"));
  assert.equal(result.canarySucceeded, false);
  assert.equal(result.commandCompleted, true);
});

test("macOS refuses to touch a previously active license", async (t) => {
  const env = fixture(t);
  const licenseState = () => ({ present: true, issuedSerial: true });
  let invoked = false;
  await assert.rejects(executeMacosCanary({
    env,
    verify: async () => {},
    licenseState,
    capture: async () => { invoked = true; }
  }), /already has a local Unity activation/);
  assert.equal(invoked, false);
});

test("macOS needs a new serial artifact and its absence after return", async (t) => {
  for (const [name, issued, removed, qualified] of [
    ["fresh and removed", true, true, true],
    ["activation noop", false, true, false],
    ["residual activation", true, false, false]
  ]) {
    await t.test(name, async (t) => {
      const env = fixture(t);
      const states = [
        { present: false, issuedSerial: false },
        { present: issued, issuedSerial: issued },
        { present: !removed, issuedSerial: !removed }
      ];
      const actual = await executeMacosCanary({
        env,
        verify: async () => {},
        licenseState: () => states.shift(),
        capture: async ({ argumentsList }) => proof(argumentsList.includes("-serial") ? "" : RETURN_PROOF)
      });
      assert.equal(actual.canarySucceeded, qualified);
      assert.equal(states.length, 0);
    });
  }
});

test("residual or unreadable macOS licensing state leaves cleanup unknown", async (t) => {
  for (const [name, finalState] of [
    ["residual", () => ({ present: true, issuedSerial: true })],
    ["unreadable", () => { throw new Error("synthetic stat error"); }]
  ]) {
    await t.test(name, async (t) => {
      const env = fixture(t);
      let probes = 0;
      const capture = await executeMacosCanary({
        env,
        verify: async () => {},
        licenseState: () => {
          probes += 1;
          if (probes === 3) {
            return finalState();
          }
          return { present: probes === 2, issuedSerial: probes === 2 };
        },
        capture: async ({ argumentsList }) => proof(argumentsList.includes("-serial") ? "" : RETURN_PROOF)
      });
      await assert.rejects(runNativeCanary({
        env,
        platform: "darwin",
        runMacos: async () => capture,
        log() {}
      }), /did not pass/);
      const outputs = fs.readFileSync(env.GITHUB_OUTPUT, "utf8");
      assert.match(outputs, /^resource-cleanup-status=unknown$/m);
      assert.match(outputs, /^evidence-capture-complete=true$/m);
      assert.doesNotMatch(outputs, /^resource-safe=true$/m);
    });
  }
});

test("macOS runs the owned BrowserStorage probe between activation and return", async (t) => {
  const env = fixture(t);
  const probeParent = path.join(env.RUNNER_TEMP, "probe-parent");
  fs.mkdirSync(probeParent);
  const states = [
    { present: false, issuedSerial: false },
    { present: true, issuedSerial: true },
    { present: false, issuedSerial: false }
  ];
  const probe = {
    driver: Buffer.from("driver"),
    managed: Buffer.from("managed"),
    source: Buffer.from("source"),
    linuxSource: Buffer.from("linux source"),
    macSource: Buffer.from("mac source")
  };
  const calls = [];
  let bundleChecked = false;
  const actual = await executeMacosCanary({
    env,
    probeTemp: probeParent,
    verify: async () => {},
    verifyBundle: async (editor, options) => {
      assert.match(editor, /Unity\.app\/Contents\/MacOS\/Unity$/);
      assert.equal(options.platform, "darwin");
      assert.equal(calls.length, 1);
      bundleChecked = true;
    },
    licenseState: () => states.shift(),
    browserStorageProbe: probe,
    preferenceRoot: env.RUNNER_TEMP,
    log() {},
    capture: async (options) => {
      calls.push(options);
      if (calls.length === 1) {
        assert.ok(options.argumentsList.includes("-serial"));
        return proof("");
      }
      if (calls.length === 2) {
        assert.equal(bundleChecked, true);
        assert.equal(options.executable, "/usr/bin/python3");
        assert.equal(options.childEnvironment.WUH_NATIVE_EDITOR_LICENSE_ACQUIRED, "true");
        assert.equal(options.childEnvironment["INPUT_UNITY-PASSWORD"], undefined);
        const folder = path.dirname(options.argumentsList[0]);
        assert.equal(path.dirname(folder), probeParent);
        assert.equal(options.childEnvironment.TMPDIR, folder);
        assert.equal(fs.readFileSync(path.join(folder, "BrowserStorage.cs"), "utf8"), "source");
        assert.equal(fs.readFileSync(path.join(folder, "LinuxEditorPlayerPrefs.cs"), "utf8"), "linux source");
        assert.equal(fs.readFileSync(path.join(folder, "MacEditorPlayerPrefs.cs"), "utf8"), "mac source");
        return proof('{"probe":"test receipt"}');
      }
      assert.ok(options.argumentsList.includes("-returnlicense"));
      return proof(RETURN_PROOF);
    }
  });
  assert.equal(calls.length, 3);
  assert.equal(actual.browserStorageEvidence, '{"probe":"test receipt"}');
  assert.equal(actual.evidence.toString("utf8"), RETURN_PROOF);
  assert.equal(actual.canarySucceeded, true);
  assert.deepEqual(fs.readdirSync(probeParent), []);
});

test("macOS refuses the optional compiler without a verified seal and still returns the license", async (t) => {
  const env = fixture(t);
  const states = [
    { present: false, issuedSerial: false },
    { present: true, issuedSerial: true },
    { present: false, issuedSerial: false }
  ];
  const calls = [];
  const actual = await executeMacosCanary({
    env,
    verify: async () => {},
    verifyBundle: async () => {
      calls.push("bundle");
      throw new Error("synthetic invalid app seal");
    },
    licenseState: () => states.shift(),
    browserStorageProbe: {
      driver: Buffer.alloc(1), managed: Buffer.alloc(1), source: Buffer.alloc(1), linuxSource: Buffer.alloc(1),
      macSource: Buffer.alloc(1)
    },
    capture: async ({ argumentsList }) => {
      if (argumentsList.includes("-serial")) {
        calls.push("activation");
        return proof("");
      }
      assert.ok(argumentsList.includes("-returnlicense"));
      calls.push("return");
      return proof(RETURN_PROOF);
    }
  });
  assert.deepEqual(calls, ["activation", "bundle", "return"]);
  assert.equal(actual.canarySucceeded, true);
  assert.equal(actual.browserStorageEvidence, undefined);
  assert.equal(actual.evidence.toString("utf8"), RETURN_PROOF);
});

test("macOS removes owned probe preferences after an interrupted controller before returning", async (t) => {
  const env = fixture(t);
  const preferenceRoot = path.join(env.RUNNER_TEMP, "Preferences");
  fs.mkdirSync(preferenceRoot);
  const unrelated = "com.unrelated.plist";
  fs.writeFileSync(path.join(preferenceRoot, unrelated), "keep");
  const states = [
    { present: false, issuedSerial: false },
    { present: true, issuedSerial: true },
    { present: false, issuedSerial: false }
  ];
  const probe = {
    driver: Buffer.from("driver"),
    managed: Buffer.from("managed"),
    source: Buffer.from("source"),
    linuxSource: Buffer.from("linux source"),
    macSource: Buffer.from("mac source")
  };
  let scratch;
  const log = [];
  const actual = await executeMacosCanary({
    env,
    probeTemp: env.RUNNER_TEMP,
    verify: async () => {},
    verifyBundle: async () => {},
    licenseState: () => states.shift(),
    browserStorageProbe: probe,
    preferenceRoot,
    log: (message) => log.push(message),
    capture: async ({ executable, argumentsList, childEnvironment }) => {
      if (argumentsList.includes("-serial")) {
        return proof("");
      }
      if (executable === "/usr/bin/python3") {
        const company = argumentsList[argumentsList.indexOf("--company") + 1];
        assert.match(company, /^WuhBrowserStorage1134[a-f0-9]{32}$/);
        scratch = childEnvironment.TMPDIR;
        fs.mkdirSync(path.join(scratch, "retained-project"));
        fs.writeFileSync(path.join(preferenceRoot, `com.${company}.Readable.plist`), "readable");
        fs.writeFileSync(path.join(preferenceRoot, `com.${company}.Denied.plist`), "denied", { mode: 0 });
        fs.writeFileSync(path.join(preferenceRoot, `unity.${company}.Denied.plist`), "other layout", { mode: 0 });
        return { ...proof("ignored raw text"), commandCompleted: false, terminatedBySignal: true };
      }
      assert.ok(argumentsList.includes("-returnlicense"));
      assert.equal(fs.existsSync(scratch), false);
      assert.deepEqual(fs.readdirSync(preferenceRoot), [unrelated]);
      return proof(RETURN_PROOF);
    }
  });
  assert.equal(actual.browserStorageEvidence, undefined);
  assert.equal(actual.canarySucceeded, true);
  assert.equal(actual.evidence.toString("utf8"), RETURN_PROOF);
  assert.equal(states.length, 0);
  assert.ok(log.includes("BrowserStorage probe transport: completed=false capture=true timed-out=false " +
    "terminated=true overflow=false exit=0 receipt=receipt-unavailable"));
  assert.equal(log.some((line) => line.includes("ignored raw text")), false);
});

test("macOS sweeps the other probe file when one owned name changes type", async (t) => {
  const env = fixture(t);
  const target = path.join(env.RUNNER_TEMP, "unrelated");
  fs.writeFileSync(target, "keep");
  const states = [
    { present: false, issuedSerial: false },
    { present: true, issuedSerial: true },
    { present: false, issuedSerial: false }
  ];
  let denied;
  const result = await executeMacosCanary({
    env,
    probeTemp: env.RUNNER_TEMP,
    verify: async () => {},
    verifyBundle: async () => {},
    licenseState: () => states.shift(),
    browserStorageProbe: {
      driver: Buffer.alloc(1), managed: Buffer.alloc(1), source: Buffer.alloc(1), linuxSource: Buffer.alloc(1),
      macSource: Buffer.alloc(1)
    },
    preferenceRoot: env.RUNNER_TEMP,
    log() {},
    capture: async ({ executable, argumentsList }) => {
      if (argumentsList.includes("-serial")) {
        return proof("");
      }
      if (executable === "/usr/bin/python3") {
        const company = argumentsList[argumentsList.indexOf("--company") + 1];
        fs.mkdirSync(path.join(env.RUNNER_TEMP, `com.${company}.Readable.plist`));
        denied = path.join(env.RUNNER_TEMP, `com.${company}.Denied.plist`);
        fs.writeFileSync(denied, "denied", { mode: 0 });
        return proof("{}");
      }
      assert.equal(fs.existsSync(denied), false);
      assert.equal(fs.readFileSync(target, "utf8"), "keep");
      return proof(RETURN_PROOF);
    }
  });
  assert.equal(result.browserStorageEvidence, undefined);
  assert.equal(result.canarySucceeded, true);
});

test("native canary verifies the exact digest and leaves only typed action outputs", async (t) => {
  const env = fixture(t);
  const log = [];
  const capture = proof(RETURN_PROOF);
  const result = await runNativeCanary({
    env,
    platform: "darwin",
    runMacos: async () => capture,
    log: (message) => log.push(message)
  });
  assert.equal(result.resourceSafe, true);
  assert.equal(result.evidenceDigest, crypto.createHash("sha256")
    .update("return\0").update(capture.evidence).update("\0").digest("hex"));
  const outputs = fs.readFileSync(env.GITHUB_OUTPUT, "utf8");
  assert.ok(outputs.includes(`return-log-digest=${capture.returnLogDigest}`));
  assert.match(outputs, /^classification-complete=true$/m);
  assert.doesNotMatch(outputs, /return-log-path|Successfully returned/);
  assert.doesNotMatch(log.join("\n"), /Successfully returned|synthetic/);
  assert.deepEqual(fs.readdirSync(env.RUNNER_TEMP), ["outputs"]);
});

test("native canary keeps confirmed cleanup when activation failed", async (t) => {
  const env = fixture(t);
  await assert.rejects(runNativeCanary({
    env,
    platform: "darwin",
    runMacos: async () => ({ ...proof(RETURN_PROOF), canarySucceeded: false }),
    log() {}
  }), /did not pass/);
  const outputs = fs.readFileSync(env.GITHUB_OUTPUT, "utf8");
  assert.match(outputs, /^resource-cleanup-status=confirmed$/m);
});

test("a benign shared-seat handoff releases safely but cannot qualify a new runner", async (t) => {
  const env = fixture(t);
  const capture = proof("400006\n" + RETURN_PROOF.split("\n")[1]);
  await assert.rejects(runNativeCanary({
    env,
    platform: "darwin",
    runMacos: async () => capture,
    log() {}
  }), /did not pass/);
  assert.match(fs.readFileSync(env.GITHUB_OUTPUT, "utf8"), /^resource-cleanup-status=confirmed$/m);
});

test("invalid or interrupted in-memory evidence cannot confirm cleanup", async (t) => {
  const result = proof(RETURN_PROOF);
  for (const [name, capture, error] of [
    ["wrong digest", { ...result, returnLogDigest: "0".repeat(64) }, /bounded digest/],
    ["missing exit", { ...result, exitCode: undefined }, /requires a signed integer/],
    ["incomplete", { ...result, captureComplete: false }],
    ["terminated", { ...result, commandCompleted: false }],
    ["timeout", { ...result, exitCode: 124 }]
  ]) {
    await t.test(name, (t) => {
      const env = fixture(t);
      if (error) {
        assert.throws(() => classifyCapturedReturn(capture, env.GITHUB_OUTPUT, () => {}), error);
      } else {
        assert.equal(classifyCapturedReturn(capture, env.GITHUB_OUTPUT, () => {}).resourceSafe, false);
      }
      assert.doesNotMatch(fs.readFileSync(env.GITHUB_OUTPUT, "utf8"), /^resource-safe=true$/m);
    });
  }
});

test("activation can block the account even without a return capture", (t) => {
  const env = fixture(t);
  const result = classifyCapturedReturn({
    activationEvidence: Buffer.from("License server returned code 20111"),
    captureComplete: false
  }, env.GITHUB_OUTPUT, () => {});
  assert.equal(result.classificationComplete, false);
  assert.equal(result.resourceSafe, false);
  assert.equal(result.health, "blocked");
  assert.equal(result.reason, "unity-account-limit-20111");
});

test("aggregate requires exact main, one passing platform, and a noop fallback", () => {
  const env = {
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: "9".repeat(40),
    EXPECTED_HEAD: "9".repeat(40),
    REQUESTED: "macos",
    MACOS_RESULT: "success",
    LINUX_RESULT: "skipped",
    FALLBACK_RESULT: "success",
    CLEANUP_RESULT: "noop"
  };
  assert.doesNotThrow(() => requireNativeResult({ env }));
  for (const deviation of [
    { GITHUB_REF: "refs/heads/another" },
    { EXPECTED_HEAD: "8".repeat(40) },
    { LINUX_RESULT: "success" },
    { REQUESTED: "linux" },
    { MACOS_RESULT: "cancelled" },
    { FALLBACK_RESULT: "failure" },
    { CLEANUP_RESULT: "quarantined" }
  ]) {
    assert.throws(() => requireNativeResult({ env: { ...env, ...deviation } }));
  }
});
