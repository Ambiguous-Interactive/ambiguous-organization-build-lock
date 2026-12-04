"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { execFileSync, spawn } = require("node:child_process");
const { EventEmitter, once } = require("node:events");
const { PassThrough } = require("node:stream");
const { setTimeout: delay } = require("node:timers/promises");

const {
  DARWIN_CODESIGN_PATH,
  darwinDesignatedRequirement,
  editorEnvironment,
  editorPath,
  executeReturn,
  MAX_EVIDENCE_BYTES,
  redactedEvidence,
  requiredInputs,
  run,
  systemPowerShell,
  terminateProcess,
  UNITY_DARWIN_TEAM_IDS,
  verifyDarwinUnityBundle,
  verifyUnityEditor,
  workflowCommandData
} = require("../.github/dist/return-unity-license.js");
const { classifyEvidence } = require("../.github/dist/classify-unity-cleanup-evidence.js");

// `editorPath` defaults to the Windows layout while `executeReturn` defaults to
// `process.platform`, so every case below names the platform it means: the
// fixture plants the executable for the platform passed here, and the case
// passes the same one to the action. A bare default agrees with the action only
// on the host the file was written on.
function fixture(t, script, platform = "win32") {
  // Resolve the root before anything is built under it. On macOS `os.tmpdir()`
  // is `/var/folders/...` and `/var` is a symlink, so the action's
  // `assertNoReparsePath` walk would refuse the fixture itself (issue #241).
  // Production resolves under `runner.tool_cache`, which has no symlinked
  // ancestor; the fixture has to stand where the real editor stands.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unity-return-action-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const toolCache = path.join(root, "tool-cache");
  const runnerTemp = path.join(root, "runner-temp");
  const output = path.join(root, "outputs.txt");
  const executable = editorPath(toolCache, "6000.5.2f1", "canonical", platform);
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.mkdirSync(runnerTemp);
  fs.writeFileSync(executable, script, { mode: 0o700 });
  return {
    env: {
      GITHUB_OUTPUT: output,
      GITHUB_RUN_ATTEMPT: "2",
      GITHUB_RUN_ID: "12345",
      "INPUT_EVIDENCE-SUFFIX": "qora",
      "INPUT_TOOL-CACHE": toolCache,
      "INPUT_UNITY-EMAIL": "account@example.invalid",
      "INPUT_UNITY-PASSWORD": "private-password",
      "INPUT_UNITY-VERSION": "6000.5.2f1",
      RUNNER_TEMP: runnerTemp
    },
    output,
    runnerTemp
  };
}

test("editor path matches the established CI-managed u6-v3 install root", () => {
  const toolCache = path.join(path.parse(process.cwd()).root, "actions-runner", "_tool");
  assert.equal(
    editorPath(toolCache, "6000.5.2f1"),
    path.join(toolCache, "u6-v3", "6000.5.2f1", "Editor", "Unity.exe")
  );
});

test("editor path selects only the reviewed CI-managed alternate layout", () => {
  const toolCache = path.join(path.parse(process.cwd()).root, "actions-runner", "_tool");
  assert.equal(
    editorPath(toolCache, "6000.5.2f1", "ci-managed-alternate"),
    path.join(
      toolCache,
      "u6-v3",
      "_ci-managed-editors",
      "6000.5.2f1",
      "Editor",
      "Unity.exe"
    )
  );
});

test("central return executes the selected CI-managed alternate editor", async (t) => {
  const item = fixture(t, "#!/bin/sh\nexit 0\n");
  const canonical = editorPath(
    item.env["INPUT_TOOL-CACHE"],
    item.env["INPUT_UNITY-VERSION"]
  );
  const alternate = editorPath(
    item.env["INPUT_TOOL-CACHE"],
    item.env["INPUT_UNITY-VERSION"],
    "ci-managed-alternate"
  );
  fs.mkdirSync(path.dirname(alternate), { recursive: true });
  fs.renameSync(canonical, alternate);
  item.env["INPUT_EDITOR-LAYOUT"] = "ci-managed-alternate";

  const result = await run({
    env: item.env,
    platform: "linux",
    verifyEditor: async (executable) => assert.equal(executable, alternate)
  });
  assert.equal(result.exitCode, 0);
});

test("central return invokes only the CI-managed editor and emits bounded evidence", async (t) => {
  const item = fixture(t, "#!/bin/sh\nprintf 'returned:%s:%s\\n' \"$7\" \"$9\"\nexit 0\n");
  const result = await run({
    env: item.env,
    platform: "linux",
    verifyEditor: async () => {}
  });

  assert.equal(result.commandCompleted, true);
  assert.equal(result.captureComplete, true);
  assert.equal(result.exitCode, 0);
  assert.equal(
    result.returnLogPath,
    path.join(item.runnerTemp, "unity-return-12345-2-qora", "return-license.log")
  );
  assert.equal(
    fs.readFileSync(result.returnLogPath, "utf8"),
    "returned:[REDACTED]:[REDACTED]\n"
  );
  const digest = crypto
    .createHash("sha256")
    .update("returned:[REDACTED]:[REDACTED]\n")
    .digest("hex");
  assert.equal(result.returnLogDigest, digest);
  assert.equal(
    fs.readFileSync(item.output, "utf8"),
    [
      `return-log-path=${result.returnLogPath}`,
      "return-command-completed=false",
      "evidence-capture-complete=false",
      "return-command-completed=true",
      "return-exit-code=0",
      `return-log-digest=${digest}`,
      "evidence-capture-complete=true",
      ""
    ].join("\n")
  );
});

test("nonzero Unity exit leaves cleanup success to the separate classifier", async (t) => {
  const cases = [
    {
      name: "complete return proof",
      log: [
        "[Licensing::Module] Successfully returned the entitlement license",
        "[Licensing::Client] Successfully returned ULF license with serial number : " +
          "SC-ABCD-EFGH-IJKL-MNOP-QRST"
      ].join("\n") + "\n",
      wantSafe: true
    },
    {
      name: "missing return proof",
      log: "return failed\n",
      wantSafe: false
    }
  ];

  for (const item of cases) {
    await t.test(item.name, async (subtest) => {
      const fixtureResult = fixture(
        subtest,
        `#!/bin/sh\nprintf '%s' '${item.log}'\nexit 7\n`,
        "linux"
      );
      const result = await run({
        env: fixtureResult.env,
        platform: "linux",
        verifyEditor: async () => {},
        log() {},
        warn() {}
      });
      assert.equal(result.exitCode, 7);
      assert.equal(result.commandCompleted, true);
      assert.equal(result.captureComplete, true);

      const verdict = classifyEvidence({
        exitCode: result.exitCode,
        returnLog: fs.readFileSync(result.returnLogPath),
        supplemental: [],
        commandCompleted: result.commandCompleted,
        captureComplete: result.captureComplete
      });
      assert.equal(verdict.resourceSafe, item.wantSafe);
      assert.equal(verdict.cleanupStatus, item.wantSafe ? "confirmed" : "unknown");
    });
  }
});

test("a signaled Unity return stays failed even when its capture has positive proof", async (t) => {
  const item = fixture(t, "#!/bin/sh\nexit 0\n", "linux");
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.pid = 12345;
    child.kill = () => true;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      child.stdout.end(
        [
          "[Licensing::Module] Successfully returned the entitlement license",
          "[Licensing::Client] Successfully returned ULF license with serial number : " +
            "SC-ABCD-EFGH-IJKL-MNOP-QRST"
        ].join("\n") + "\n"
      );
      child.emit("close", null, "SIGTERM");
    });
    return child;
  };

  await assert.rejects(run({
    env: item.env,
    platform: "linux",
    spawnImpl,
    verifyEditor: async () => {},
    log() {},
    warn() {}
  }), /did not complete/);
});

test("digest output is committed before capture completion", async (t) => {
  const item = fixture(t, "#!/bin/sh\nprintf 'return complete\\n'\nexit 0\n");
  const writes = [];
  await assert.rejects(executeReturn({
    appendFile(_file, value) {
      if (value.startsWith("return-log-digest=")) {
        throw new Error("injected output failure");
      }
      writes.push(value);
    },
    env: item.env,
    platform: "linux",
    verifyEditor: async () => {}
  }), /injected output failure/);
  assert.ok(writes.includes("evidence-capture-complete=false\n"));
  assert.ok(!writes.includes("evidence-capture-complete=true\n"));
});

for (const [name, email, password] of [
  ["email is a password prefix", "abc", "abcSECRET"],
  ["password is an email prefix", "abcSECRET", "abc"]
]) {
test(`credential redaction is complete when ${name}`, () => {
    const evidence = redactedEvidence(
      [Buffer.from(`${email}|${password}\n`)],
      [email, password]
    );
    assert.equal(evidence.toString("utf8"), "[REDACTED]|[REDACTED]\n");
  });
}

test("return evidence redacts Unity serials that were not action inputs", () => {
  const evidence = redactedEvidence(
    [Buffer.from("Returned serial SC-ABCD-EFGH-IJKL-MNOP-QRST\n")],
    ["account@example.invalid", "private-password"]
  );
  assert.equal(evidence.toString("utf8"), "Returned serial [REDACTED]\n");
  assert.ok(!evidence.includes(Buffer.from("SC-")));
});

test("invalid caller-controlled resolution inputs fail closed", () => {
  const base = {
    "INPUT_EVIDENCE-SUFFIX": "default",
    "INPUT_TOOL-CACHE": path.resolve("cache"),
    "INPUT_UNITY-EMAIL": "account@example.invalid",
    "INPUT_UNITY-PASSWORD": "private",
    "INPUT_UNITY-VERSION": "6000.5.2f1"
  };
  assert.equal(requiredInputs(base).editorLayout, "canonical");
  for (const mutation of [
    { "INPUT_TOOL-CACHE": "relative" },
    { "INPUT_UNITY-VERSION": "../Unity.exe" },
    { "INPUT_EDITOR-LAYOUT": "consumer/path" },
    { "INPUT_EDITOR-LAYOUT": "${{ env.EDITOR_LAYOUT }}" },
    { "INPUT_EVIDENCE-SUFFIX": "../escape" },
    { "INPUT_UNITY-EMAIL": "" },
    { "INPUT_UNITY-PASSWORD": "" }
  ]) {
    assert.throws(() => requiredInputs({ ...base, ...mutation }));
  }
});

test("Unity child environment excludes action inputs and workflow execution controls", () => {
  const result = editorEnvironment({
    APPDATA: "appdata",
    GITHUB_TOKEN: "github-token",
    "INPUT_UNITY-PASSWORD": "private",
    NODE_OPTIONS: "--require=./consumer.js",
    SystemRoot: "C:\\Windows"
  }, "C:\\runner-temp");
  assert.deepEqual(result, {
    APPDATA: "appdata",
    SystemDrive: "C:",
    SystemRoot: "C:\\Windows",
    TEMP: "C:\\runner-temp",
    TMP: "C:\\runner-temp",
    windir: "C:\\Windows"
  });
});

test("top-level action diagnostics escape workflow commands", () => {
  assert.equal(workflowCommandData("bad%\r\n::warning::value"), "bad%25%0D%0A::warning::value");
});

test("Authenticode verification uses absolute system PowerShell and the central signer allowlist", async () => {
  const calls = [];
  const spawnImpl = (command, argumentsList, options) => {
    calls.push({ command, argumentsList, options });
    const child = new EventEmitter();
    process.nextTick(() => child.emit("close", 0));
    return child;
  };
  await verifyUnityEditor("E:\\tool-cache\\Unity.exe", {
    environment: { SystemRoot: "attacker-controlled", TEMP: "E:\\temp" },
    platform: "win32",
    spawnImpl
  });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].command,
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
  );
  assert.deepEqual(calls[0].options.env, {
    CENTRAL_UNITY_EDITOR_PATH: "E:\\tool-cache\\Unity.exe",
    SystemDrive: "C:",
    SystemRoot: "C:\\Windows",
    TEMP: "E:\\temp",
    windir: "C:\\Windows"
  });
  assert.equal(calls[0].options.cwd, "C:\\Windows\\System32");
  assert.ok(!calls[0].argumentsList.includes("E:\\tool-cache\\Unity.exe"));
  assert.match(calls[0].argumentsList.join(" "), /CENTRAL_UNITY_EDITOR_PATH/);
  assert.match(calls[0].argumentsList.join(" "), /228FB6411B0A144478C86AAA3CD9473C43A8ABA7/);
  assert.match(calls[0].argumentsList.join(" "), /BFFD800651947878FCD0DC749C16D57B0D5E397D/);
  assert.match(calls[0].argumentsList.join(" "), /1\.3\.6\.1\.5\.5\.7\.3\.3/);
  assert.equal(systemPowerShell(), calls[0].command);
});

test("Authenticode verification is bounded and terminates a hung verifier", async () => {
  let killed = 0;
  const verifier = new EventEmitter();
  verifier.exitCode = null;
  verifier.kill = () => {
    killed++;
  };
  const verification = verifyUnityEditor("E:\\tool cache\\Unity.exe", {
    environment: {},
    platform: "win32",
    spawnImpl: () => verifier,
    timeoutMs: 1
  });
  let outcome = null;
  verification.then(
    () => {
      outcome = "resolved";
    },
    (error) => {
      outcome = error;
    }
  );
  // The verification timeout timer does not keep the loop alive. This ref'd delay does.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(String(outcome), /timed out/);
  assert.equal(killed, 1);
});

test("nonzero Windows tree termination falls back to the direct child kill", async () => {
  let killed = 0;
  const child = {
    exitCode: null,
    pid: 42,
    kill() {
      killed++;
    }
  };
  const terminator = new EventEmitter();
  terminator.unref = () => {};
  const calls = [];
  terminateProcess(child, "win32", (command, argumentsList, options) => {
    calls.push({ command, argumentsList, options });
    return terminator;
  }, { TEMP: "E:\\temp" });
  terminator.emit("close", 1);
  assert.equal(killed, 1);
  assert.equal(calls[0].command, "C:\\Windows\\System32\\taskkill.exe");
  assert.deepEqual(calls[0].options.env, { TEMP: "E:\\temp" });
});

test("evidence overflow requests process termination only once", async (t) => {
  const item = fixture(t, "#!/bin/sh\nexit 0\n");
  let killed = 0;
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      killed++;
    };
    process.nextTick(() => {
      const oversized = Buffer.alloc(MAX_EVIDENCE_BYTES + 1);
      child.stdout.emit("data", oversized);
      child.stderr.emit("data", oversized);
      child.exitCode = 1;
      child.emit("close", 1, null);
    });
    return child;
  };
  const result = await executeReturn({
    env: item.env,
    platform: "linux",
    spawnImpl,
    verifyEditor: async () => {}
  });
  assert.equal(result.captureComplete, false);
  assert.equal(result.evidenceOverflow, true);
  assert.equal(killed, 1);
});

test("an evidence overflow names its cause before the generic failure", async (t) => {
  const item = fixture(t, "#!/bin/sh\nexit 0\n");
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    process.nextTick(() => {
      child.stdout.emit("data", Buffer.alloc(MAX_EVIDENCE_BYTES + 1));
      child.exitCode = 0;
      child.emit("close", 0, null);
    });
    return child;
  };
  const warnings = [];
  await assert.rejects(run({
    env: item.env,
    platform: "linux",
    spawnImpl,
    verifyEditor: async () => {},
    log() {},
    warn: (message) => warnings.push(message)
  }), /did not complete/);
  assert.match(warnings.join("\n"), /title=Unity return log exceeded capture limit/);
});

test("symlinked editor is rejected without exposing credentials", async (t) => {
  if (process.platform === "win32") {
    t.skip("symlink setup requires elevated Windows privileges");
    return;
  }
  const item = fixture(t, "#!/bin/sh\nexit 0\n");
  const executable = editorPath(item.env["INPUT_TOOL-CACHE"], item.env["INPUT_UNITY-VERSION"]);
  const target = `${executable}.target`;
  fs.renameSync(executable, target);
  fs.symlinkSync(target, executable);
  // The fixture planted the Windows layout, so the action has to resolve that
  // same path. Inheriting the host here is what made this case resolve the
  // bundle Mach-O on macOS and fail with ENOENT instead of the rejection it
  // asserts (issue #241).
  await assert.rejects(executeReturn({ env: item.env, platform: "win32" }), /not a regular file/);
  const outputs = fs.readFileSync(item.output, "utf8");
  assert.match(outputs, /return-command-completed=false/);
  assert.ok(!outputs.includes(item.env["INPUT_UNITY-EMAIL"]));
  assert.ok(!outputs.includes(item.env["INPUT_UNITY-PASSWORD"]));
});

test("a reparse point in the editor ancestry is rejected", async (t) => {
  if (process.platform === "win32") {
    t.skip("junction setup requires a Windows-specific fixture");
    return;
  }
  const item = fixture(t, "#!/bin/sh\nexit 0\n");
  const executable = editorPath(item.env["INPUT_TOOL-CACHE"], item.env["INPUT_UNITY-VERSION"]);
  const editorDirectory = path.dirname(executable);
  const targetDirectory = `${editorDirectory}.target`;
  fs.renameSync(editorDirectory, targetDirectory);
  fs.symlinkSync(targetDirectory, editorDirectory, "dir");
  await assert.rejects(executeReturn({
    env: item.env,
    platform: "linux",
    verifyEditor: async () => {}
  }), /reparse point/);
});

/*
  Darwin trusted return (#153). Every case below is the Windows control's
  counterpart, so a reviewer can read the two halves side by side, and each one
  is red against a specific way the Darwin path could be wrong rather than
  against "it does not work".
*/

const REVIEWED_TEAM = new Set(["ABCDE12345"]);

test("darwin editor path resolves the Mach-O inside the reviewed bundle", () => {
  assert.equal(
    editorPath("/opt/tool-cache", "6000.5.2f1", "canonical", "darwin"),
    "/opt/tool-cache/u6-v3/6000.5.2f1/Editor/Unity.app/Contents/MacOS/Unity"
  );
  assert.equal(
    editorPath("/opt/tool-cache", "6000.5.2f1", "ci-managed-alternate", "darwin"),
    "/opt/tool-cache/u6-v3/_ci-managed-editors/6000.5.2f1/Editor/Unity.app/Contents/MacOS/Unity"
  );
});

test("the darwin requirement pins the anchor, the Developer ID chain and the team", () => {
  const requirement = darwinDesignatedRequirement(REVIEWED_TEAM);
  assert.match(requirement, /^anchor apple generic and /);
  assert.match(requirement, /certificate 1\[field\.1\.2\.840\.113635\.100\.6\.2\.6\] exists/);
  assert.match(requirement, /certificate leaf\[field\.1\.2\.840\.113635\.100\.6\.1\.13\] exists/);
  assert.match(requirement, /certificate leaf\[subject\.OU\] = "ABCDE12345"/);
});

test("an unpinned or malformed darwin identity fails closed rather than verifying", () => {
  assert.throws(
    () => darwinDesignatedRequirement(new Set()),
    /No reviewed Unity Developer ID team is configured/
  );
  for (const malformed of ["abcde12345", "ABCDE1234", "ABCDE123456", "ABCDE-1234", ""]) {
    assert.throws(
      () => darwinDesignatedRequirement(new Set([malformed])),
      /malformed/,
      `expected ${JSON.stringify(malformed)} to be refused`
    );
  }
});

test("the shipped darwin team is the one measured off Unity's signed editor package", () => {
  /*
    Read from the signing chain in the xar table of contents of
    MacEditorInstaller/Unity.pkg at revision eb73d3b415a1: OU, UID and the common
    name all carry 9QW8UQUTAA for Unity Technologies SF, issued under Apple's
    Developer ID Certification Authority. Pinned as one value, so a second team
    appearing here is a review decision rather than a drift.
  */
  assert.deepEqual([...UNITY_DARWIN_TEAM_IDS], ["9QW8UQUTAA"]);
  assert.match(
    darwinDesignatedRequirement(UNITY_DARWIN_TEAM_IDS),
    /certificate leaf\[subject\.OU\] = "9QW8UQUTAA"/
  );
});

test("darwin verification runs absolute codesign against the designated requirement", async () => {
  const calls = [];
  const spawnImpl = (command, argumentsList, options) => {
    calls.push({ command, argumentsList, options });
    const child = new EventEmitter();
    process.nextTick(() => child.emit("close", 0));
    return child;
  };
  await verifyUnityEditor("/opt/tool-cache/Unity.app/Contents/MacOS/Unity", {
    allowedTeamIDs: REVIEWED_TEAM,
    environment: { PATH: "/usr/bin:/bin", TMPDIR: "/runner/temp" },
    platform: "darwin",
    spawnImpl
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "/usr/bin/codesign");
  assert.equal(calls[0].command, DARWIN_CODESIGN_PATH);
  assert.ok(path.isAbsolute(calls[0].command));
  assert.equal(calls[0].options.shell, false);
  assert.notEqual(calls[0].options.detached, true);
  assert.deepEqual(calls[0].options.env, { PATH: "/usr/bin:/bin", TMPDIR: "/runner/temp" });
  assert.ok(calls[0].argumentsList.includes("--verify"));
  assert.ok(calls[0].argumentsList.includes("--strict"));
  // `--` before the path, so an executable whose name begins with a dash is an
  // operand rather than a flag.
  const separator = calls[0].argumentsList.indexOf("--");
  assert.ok(separator >= 0);
  assert.equal(
    calls[0].argumentsList[separator + 1],
    "/opt/tool-cache/Unity.app/Contents/MacOS/Unity"
  );
  assert.match(calls[0].argumentsList.join(" "), /=anchor apple generic and /);
  assert.match(calls[0].argumentsList.join(" "), /subject\.OU\] = "ABCDE12345"/);
});

function bundleSignatureFixture(t, exitCodes) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unity-app-signature-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bundle = path.join(root, "Unity.app");
  const executable = path.join(bundle, "Contents/MacOS/Unity");
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(executable, "synthetic");
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const verifier = new EventEmitter();
    const exitCode = exitCodes.shift();
    process.nextTick(() => verifier.emit("close", exitCode));
    return verifier;
  };
  return { bundle, executable, calls, spawnImpl };
}

test("the macOS probe verifies the full resource seal and applies the Unity requirement only to the app", async (t) => {
  const item = bundleSignatureFixture(t, [0, 0]);
  const childEnvironment = { PATH: "/usr/bin:/bin" };
  await verifyDarwinUnityBundle(item.executable, {
    spawnImpl: item.spawnImpl, childEnvironment, allowedTeamIDs: new Set(["ABCDE12345"])
  });
  assert.deepEqual(item.calls.map(({ command, args }) => [command, args]), [
    ["/usr/bin/codesign", ["--verify", "--strict", "--deep", "--", item.bundle]],
    ["/usr/bin/codesign", [
      "--verify", "--strict", "-R", `=${darwinDesignatedRequirement(UNITY_DARWIN_TEAM_IDS)}`, "--", item.bundle
    ]]
  ]);
  assert.ok(item.calls.every(({ options }) =>
    options.env === childEnvironment && options.stdio === "ignore" && options.shell === false));
});

test("the macOS probe refuses either an unsealed bundle or a different publisher", async (t) => {
  const unsealed = bundleSignatureFixture(t, [1]);
  await assert.rejects(verifyDarwinUnityBundle(unsealed.executable, { spawnImpl: unsealed.spawnImpl }),
    /resource seal verification failed/);
  assert.equal(unsealed.calls.length, 1);
  const wrongPublisher = bundleSignatureFixture(t, [0, 1]);
  await assert.rejects(verifyDarwinUnityBundle(wrongPublisher.executable, { spawnImpl: wrongPublisher.spawnImpl }),
    /signature verification failed/);
  assert.equal(wrongPublisher.calls.length, 2);
});

test("a codesign identity mismatch fails the darwin return", async () => {
  const spawnImpl = () => {
    const child = new EventEmitter();
    // codesign exits nonzero when the signature does not satisfy -R, which is
    // the image-substitution case: correctly signed, wrong team.
    process.nextTick(() => child.emit("close", 3));
    return child;
  };
  await assert.rejects(
    verifyUnityEditor("/opt/tool-cache/Unity.app/Contents/MacOS/Unity", {
      allowedTeamIDs: REVIEWED_TEAM,
      platform: "darwin",
      spawnImpl
    }),
    /signature verification failed/
  );
});

test("darwin verification is bounded and terminates a hung codesign", async () => {
  const terminated = [];
  const verifier = new EventEmitter();
  verifier.pid = 4321;
  verifier.exitCode = null;
  verifier.kill = (signal) => {
    terminated.push(signal);
    return true;
  };
  /*
    The action's bound is unref'd on purpose -- a verification timer must never
    be the reason a runner stays alive -- so it only fires while something else
    holds the loop open. `delay` is that something, and awaiting it before the
    assertion makes the outcome settled rather than raced: at 50 ms the 5 ms
    bound has fired, so the check below reads a decided verdict.
  */
  const verification = verifyUnityEditor("/opt/tool-cache/Unity.app/Contents/MacOS/Unity", {
    allowedTeamIDs: REVIEWED_TEAM,
    platform: "darwin",
    spawnImpl: () => verifier,
    timeoutMs: 5
  });
  const outcome = verification.then(
    () => new Error("a hung codesign must not verify the editor."),
    (error) => error
  );
  await delay(50);
  assert.match((await outcome).message, /signature verification timed out/);
  assert.deepEqual(terminated, ["SIGKILL"]);
});

test("a codesign that cannot start fails the darwin return closed", async () => {
  const spawnImpl = () => {
    const child = new EventEmitter();
    process.nextTick(() => child.emit("error", new Error("ENOENT")));
    return child;
  };
  await assert.rejects(
    verifyUnityEditor("/opt/tool-cache/Unity.app/Contents/MacOS/Unity", {
      allowedTeamIDs: REVIEWED_TEAM,
      platform: "darwin",
      spawnImpl
    }),
    /could not start/
  );
});

function processIsRunning(pid) {
  try {
    const state = execFileSync("/bin/ps", ["-p", String(pid), "-o", "stat="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    return state !== "" && !state.startsWith("Z");
  } catch (error) {
    if (error.status === 1 && !error.stdout?.trim()) {
      return false;
    }
    throw error;
  }
}

async function waitFor(finished, failure) {
  const deadline = Date.now() + 2_000;
  while (!finished()) {
    assert.ok(Date.now() < deadline, failure);
    await delay(10);
  }
}

function fixturePID(file) {
  const pid = Number(fs.readFileSync(file, "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  return pid;
}

for (const { description, redirect } of [
  { description: "with open output pipes", redirect: "" },
  { description: "with closed output pipes", redirect: " >/dev/null 2>&1" }
]) {
  test(`darwin return terminates a real orphan ${description}`, async (t) => {
    if (process.platform === "win32") {
      t.skip("Requires a POSIX process group");
      return;
    }

    const item = fixture(t, `#!/bin/sh
sleep 10${redirect} &
echo "$!" > descendant.pid
exit 0
`, "darwin");
    const result = await executeReturn({
      env: item.env,
      platform: "darwin",
      verifyEditor: async () => {},
      timeoutMs: 2_000,
      terminationGraceMs: 1_000
    });
    const descendant = fixturePID(path.join(item.runnerTemp, "descendant.pid"));
    await waitFor(() => !processIsRunning(descendant), "The Editor's descendant survived cleanup");
    assert.equal(result.timedOut, false);
    assert.equal(result.commandCompleted, false);
    const outputs = fs.readFileSync(item.output, "utf8");
    assert.ok(!outputs.includes("return-command-completed=true"));
    assert.ok(!outputs.includes("return-exit-code="));
  });
}

test("a closed darwin group preserves the completed return evidence", async (t) => {
  if (process.platform === "win32") {
    t.skip("Requires a POSIX process group");
    return;
  }
  const item = fixture(t, "#!/bin/sh\nprintf 'synthetic return evidence\\n'\n", "darwin");
  const result = await run({
    env: item.env,
    platform: "darwin",
    verifyEditor: async () => {},
    log() {}
  });
  assert.equal(result.commandCompleted, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.captureComplete, true);
  const evidence = fs.readFileSync(result.returnLogPath);
  assert.equal(result.returnLogDigest, crypto.createHash("sha256").update(evidence).digest("hex"));
});

test("the darwin child environment is an allowlist that drops workflow control", () => {
  const environment = editorEnvironment(
    {
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      GITHUB_TOKEN: "secret",
      HOME: "/Users/runner",
      "INPUT_UNITY-PASSWORD": "private-password",
      PATH: "/usr/bin:/bin",
      TMPDIR: "/attacker/temp",
      USER: "runner"
    },
    "/runner/temp",
    "darwin"
  );
  assert.deepEqual(environment, {
    HOME: "/Users/runner",
    PATH: "/usr/bin:/bin",
    TMPDIR: "/runner/temp",
    USER: "runner"
  });
  // The loader-injection variable is the macOS counterpart of a hijacked
  // SystemRoot, and neither reaches the editor.
  assert.equal(environment.DYLD_INSERT_LIBRARIES, undefined);
  assert.equal(environment["INPUT_UNITY-PASSWORD"], undefined);
  assert.equal(environment.GITHUB_TOKEN, undefined);
});

test("an unsupported platform is refused rather than verified by another platform's rule", async () => {
  for (const platform of ["linux", "aix", "freebsd"]) {
    await assert.rejects(
      verifyUnityEditor("/opt/tool-cache/Unity", {
        allowedTeamIDs: REVIEWED_TEAM,
        platform,
        spawnImpl: () => {
          throw new Error("no verifier may run on an unsupported platform.");
        }
      }),
      /supports Windows and Darwin only/
    );
  }
});

for (const { outcome, signal } of [
  { outcome: "runner cancellation", signal: "SIGTERM" },
  { outcome: "action death", signal: "SIGKILL" },
  { outcome: "timeout", signal: null }
]) {
  test(`a real darwin Editor group terminates on ${outcome}`, async (t) => {
    if (process.platform === "win32") {
      t.skip("Requires a POSIX process group");
      return;
    }
    const item = fixture(t, `#!/bin/sh
sleep 10 &
echo "$!" > descendant.pid
wait
`, "darwin");
    const descendantFile = path.join(item.runnerTemp, "descendant.pid");
    const actionScript = `
      const { executeReturn } = require(process.argv[1]);
      executeReturn({
        platform: "darwin",
        verifyEditor: async () => {},
        timeoutMs: Number(process.argv[2]),
        terminationGraceMs: 1_000
      }).then((result) => process.send(result), () => { process.exitCode = 1; });
    `;
    const action = spawn(process.execPath, [
      "-e", actionScript, require.resolve("../.github/dist/return-unity-license.js"),
      signal === null ? "2500" : "5000"
    ], {
      env: item.env,
      shell: false,
      stdio: ["ignore", "ignore", "ignore", "ipc"]
    });
    let result;
    action.once("message", (message) => {
      result = message;
    });
    const closed = once(action, "close");
    try {
      await waitFor(() => fs.existsSync(descendantFile) && fs.statSync(descendantFile).size > 0,
        "The descendant never started");
      const descendant = fixturePID(descendantFile);
      assert.equal(processIsRunning(descendant), true);
      if (signal !== null) {
        assert.equal(action.kill(signal), true);
      }
      const [actionExit, actionSignal] = await closed;
      await waitFor(() => !processIsRunning(descendant), "The Editor's descendant survived cleanup");
      if (signal === "SIGKILL") {
        assert.equal(actionSignal, "SIGKILL");
        assert.equal(result, undefined);
      } else {
        assert.equal(actionExit, 0);
        assert.equal(actionSignal, null);
        assert.equal(result.timedOut, signal === null);
        assert.equal(result.commandCompleted, false);
        assert.equal(result.exitCode, signal === null ? 124 : 1);
      }
      const outputs = fs.readFileSync(item.output, "utf8");
      assert.ok(!outputs.includes("return-command-completed=true"));
      assert.ok(!outputs.includes("return-exit-code="));
    } finally {
      if (action.exitCode === null && action.signalCode === null) {
        action.kill("SIGKILL");
      }
    }
  });
}

for (const { label, lines, blocked } of [
  {
    label: "account incident",
    lines: ["Unity error 20111"],
    blocked: true
  },
  {
    label: "positive return",
    lines: [
      "[Licensing::Module] Successfully returned the entitlement license",
      "[Licensing::Client] Successfully returned ULF license with serial number : SC-ABCD-EFGH-IJKL-MNOP-QRST"
    ],
    blocked: false
  }
]) {
  test(`signalled darwin Editor preserves ${label} evidence without completing`, async (t) => {
    if (process.platform === "win32") {
      t.skip("Requires a POSIX process group");
      return;
    }
    const item = fixture(t, `#!/bin/sh
printf '%s\\n' '${lines.join("\n")}'
kill -TERM "$$"
`, "darwin");
    const result = await executeReturn({
      env: item.env,
      platform: "darwin",
      verifyEditor: async () => {}
    });
    assert.equal(result.captureComplete, true);
    assert.equal(result.commandCompleted, false);
    assert.equal(result.terminatedBySignal, true);
    const returnLog = fs.readFileSync(result.returnLogPath);
    assert.equal(result.returnLogDigest, crypto.createHash("sha256").update(returnLog).digest("hex"));
    const verdict = classifyEvidence({
      exitCode: null,
      returnLog,
      supplemental: [],
      commandCompleted: result.commandCompleted,
      captureComplete: result.captureComplete
    });
    assert.equal(verdict.resourceSafe, false);
    assert.equal(verdict.health, blocked ? "blocked" : "healthy");
    if (blocked) {
      assert.equal(verdict.reason, "unity-account-limit-20111");
    }
  });
}

test("the windows return installs no signal handler, because its child is in the tree", async (t) => {
  const item = fixture(t, "@echo off\r\n");
  const child = new EventEmitter();
  child.pid = 6200;
  child.exitCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => true;

  const before = process.listenerCount("SIGTERM");
  const pending = executeReturn({
    env: item.env,
    platform: "win32",
    spawnImpl: () => child,
    verifyEditor: async () => {}
  });
  await delay(20);
  assert.equal(
    process.listenerCount("SIGTERM"),
    before,
    "windows is not detached, so the runner's tree kill already reaches the editor"
  );
  child.emit("close", 0, null);
  await pending;
});

test("a darwin supervisor error aborts the group and removes the signal handlers", async (t) => {
  const item = fixture(t, "#!/bin/sh\nexit 0\n", "darwin");
  const child = new EventEmitter();
  child.connected = true;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const requests = [];
  child.send = (request, callback) => {
    requests.push(request);
    callback();
    if (request === "abort") {
      process.nextTick(() => child.emit("close", null, "SIGKILL"));
    } else {
      process.nextTick(() => child.emit("error", new Error("supervisor failed")));
    }
  };
  const listenersBefore = process.listenerCount("SIGTERM");
  await assert.rejects(executeReturn({
    env: item.env,
    platform: "darwin",
    spawnImpl: () => child,
    verifyEditor: async () => {}
  }), /supervisor failed/);
  assert.equal(requests.length, 2);
  assert.equal(requests[1], "abort");
  assert.equal(process.listenerCount("SIGTERM"), listenersBefore);
});

test("darwin return abandons an unfinished capture after the termination grace", async (t) => {
  const item = fixture(t, "#!/bin/sh\nexit 0\n", "darwin");
  const child = new EventEmitter();
  child.connected = true;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.disconnect = () => {
    child.connected = false;
  };
  let aborts = 0;
  let unrefs = 0;
  child.send = (request, callback) => {
    if (request === "abort") {
      aborts++;
    }
    callback();
  };
  child.unref = () => {
    unrefs++;
  };

  const pending = executeReturn({
    env: item.env,
    platform: "darwin",
    spawnImpl: () => child,
    verifyEditor: async () => {},
    timeoutMs: 5,
    terminationGraceMs: 5
  });
  await delay(50);
  const result = await pending;
  assert.equal(result.timedOut, true);
  assert.equal(result.captureComplete, false);
  assert.equal(result.commandCompleted, false);
  assert.equal(aborts, 1);
  assert.equal(child.connected, false);
  assert.equal(child.stdout.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
  assert.equal(unrefs, 1);
});
