const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");

function verifyPowerShellFixture(t, file) {
  const result = spawnSync("pwsh", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-File", path.join(__dirname, file)
  ], { encoding: "utf8", timeout: 30000 });
  if (result.error?.code === "ENOENT" && process.platform !== "win32" && !process.env.GITHUB_ACTIONS) {
    t.skip("The Windows CI job requires PowerShell 7.4 or later.");
    return;
  }
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "");
}

test("the watchdog report encrypts a sanitized script without invoking it", (t) => {
  verifyPowerShellFixture(t, "inspect-watchdog.ps1");
});

test("the service report bounds incident records and omits raw data", (t) => {
  verifyPowerShellFixture(t, "inspect-watchdog-schedule.ps1");
});

test("the event reader uses strict local queries without opening a live log in tests", () => {
  const source = require("node:fs").readFileSync(
    path.join(__dirname, "../tools/workflows/read-watchdog-schedule.ps1"), "utf8"
  );
  assert.doesNotMatch(source, /Get-WinEvent|Get-ScheduledTask|\.Message\b|\.FormatDescription\b|\.ToXml\b|\.Get(?:Log|Provider)Names\b/i);
  assert.match(source, /EventLogQuery\]::new\(/);
  assert.match(source, /PathType\]::LogName/);
  assert.match(source, /\.ReverseDirection\s*=\s*\$true/);
  assert.match(source, /\.TolerateQueryErrors\s*=\s*\$false/);
  assert.match(source, /EventLogReader\]::new\(/);
  assert.match(source, /EventLogPropertySelector\]::new\(\s*\[string\[\]\]@\("Event\/EventData\/Data\[@Name='TaskName'\]"\)\)/);
});

test("the documented expiry and pinned digest identify the same public certificate", () => {
  const { X509Certificate } = require("node:crypto");
  const read = (file) => require("node:fs").readFileSync(path.join(__dirname, "..", file), "utf8");
  const cert = new X509Certificate(Buffer.from(read("tools/workflows/watchdog-recipient.b64"), "base64"));
  const digest = cert.fingerprint256.replaceAll(":", "").toLowerCase();
  const stamp = cert.validToDate.toISOString().replace("T", " ").replace(".000Z", " UTC");
  assert.ok(read("tools/workflows/inspect-watchdog.ps1").includes(`-ne '${digest}'`));
  assert.ok(read("docs/operations-runbook.md").includes(stamp));
});

test("watchdog preflight rejects unrelated hosts before publishing or selecting a label set", () => {
  const { targetLabels, preflightMessage } = require("../.github/dist/watchdog-runners.js");
  const base = ["self-hosted", "Windows", "RAM-64GB"];
  const runner = (name, extra = []) => ({ name, os: "windows", labels: [...base, ...extra].map((label) => ({ name: label })) });
  const eli = runner("ELI-MACHINE", ["fast"]);
  const dad = runner("DAD-MACHINE", ["DAD-MACHINE"]);
  const unrelated = runner("not-approved", ["FAST", "dad-machine"]);
  const linux = { name: "unrelated-runner-fixture", os: "Linux", labels: [{ name: "Linux" }] };
  const mac = { name: "other", os: "osx", labels: [{ name: "macOS" }] };
  for (const [target, labels] of [
    ["ELI-MACHINE", [...base, "fast"]],
    ["DAD-MACHINE", [...base, "DAD-MACHINE"]],
    ["Windows-pool", base]
  ]) {
    assert.deepEqual(targetLabels(target, [eli, dad]), labels);
    assert.deepEqual(targetLabels(target, [eli, dad, linux, mac]), labels);
    for (const inventory of [[], [eli, dad, unrelated], [unrelated], [eli, dad, { name: "missing" }]]) {
      assert.throws(() => targetLabels(target, inventory), (error) => {
        assert.doesNotMatch(error.message, /not-approved|missing/);
        return true;
      });
    }
  }
  for (const inventory of [
    [eli, dad, { name: "unrelated-runner-fixture", labels: [{ name: "Linux" }] }],
    [eli, dad, { ...linux, labels: [{ name: "Linux" }, { name: "WINDOWS" }] }],
    [eli, dad, { ...linux, os: "windows" }],
    [eli, dad, { ...linux, labels: [] }],
    [eli, dad, { ...linux, os: "unknown" }],
    [eli, dad, { ...linux, name: "eli-machine" }],
    [eli, dad, { ...linux, labels: [{ name: "Linux" }, { name: " Windows " }] }],
    [eli, { ...dad, os: "Linux" }],
    [eli, dad, { name: "ELI-MACHINE", labels: [] }],
    [eli, dad, { name: "DAD-MACHINE", labels: [] }]
  ]) {
    assert.throws(() => targetLabels("ELI-MACHINE", inventory), (error) => {
      assert.doesNotMatch(error.message, /unrelated-runner-fixture|Linux|ELI-MACHINE|DAD-MACHINE/);
      return true;
    });
  }
  assert.throws(() => targetLabels("unapproved", [eli, dad]));
  assert.throws(() => targetLabels("ELI-MACHINE", [dad]));
  assert.throws(() => targetLabels("DAD-MACHINE", [eli, runner("DAD-MACHINE")]));
  const wrong = runner("DAD-MACHINE", ["fast"]);
  const reasons = [];
  for (const inventory of [
    [wrong], [eli, wrong],
    [eli, dad, { ...linux, labels: [{ name: "Linux" }, { name: "Windows" }] }]
  ]) {
    assert.throws(() => targetLabels("ELI-MACHINE", inventory), (error) => {
      reasons.push(preflightMessage(error));
      return true;
    });
  }
  const prefix = "Cannot verify the approved runner set. ";
  assert.deepEqual(reasons, [
    prefix + "The requested labels match a different runner.",
    prefix + "The requested labels match a different runner.",
    prefix + "A platform label is missing or inconsistent."
  ]);
});

test("inspection checks every Windows member against the full requested label set", () => {
  const { targetLabels, preflightMessage } = require("../.github/dist/watchdog-runners.js");
  const base = ["self-hosted", "Windows", "RAM-64GB"];
  const member = (name, names) => ({
    name, os: "Windows", labels: names.map((label) => ({ name: label }))
  });
  const eli = member("ELI-MACHINE", [...base, "fast"]);
  const dad = member("DAD-MACHINE", [...base, "DAD-MACHINE"]);
  let combinations = [[]];
  for (const label of ["SELF-HOSTED", "ram-64gb", "FAST", "dad-machine"]) {
    combinations = combinations.flatMap((names) => [names, [...names, label]]);
  }
  for (const names of combinations) {
    const inPool = names.includes("SELF-HOSTED") && names.includes("ram-64gb");
    const other = member("unrelated-runner-fixture", ["WINDOWS", ...names]);
    // Busy and offline members can still take a job later.
    other.status = "offline";
    other.busy = true;
    for (const [target, labels, alsoEligible] of [
      ["DAD-MACHINE", [...base, "DAD-MACHINE"], inPool && names.includes("dad-machine")],
      ["ELI-MACHINE", [...base, "fast"], inPool && names.includes("FAST")],
      ["Windows-pool", base, inPool]
    ]) {
      const inventory = [other, dad, eli];
      if (alsoEligible) {
        assert.throws(() => targetLabels(target, inventory), (error) => {
          assert.equal(preflightMessage(error),
            "Cannot verify the approved runner set. The requested labels match a different runner.");
          return true;
        });
      } else {
        assert.deepEqual(targetLabels(target, inventory), labels);
      }
    }
  }
});

test("inspection rejects ambiguous platform and label spellings", () => {
  const { targetLabels, preflightMessage } = require("../.github/dist/watchdog-runners.js");
  const host = (name, label) => ({
    name, os: "windows", labels: ["Windows", "self-hosted", "RAM-64GB", label].map((item) => ({ name: item }))
  });
  const eli = host("ELI-MACHINE", "fast");
  for (const other of [
    host("other", "fa\u017ft"),
    host("other", "fast\u200b"),
    host("dad-machine", "DAD-MACHINE"),
    host("other", "Linux"),
    host("other", "macOS")
  ]) {
    assert.throws(() => targetLabels("ELI-MACHINE", [eli, other]), (error) => {
      assert.doesNotMatch(preflightMessage(error), /other|dad-machine/);
      return true;
    });
  }
});

test("the inspection guard never logs a runner group, API error or unexpected runner", async () => {
  const { preflight, preflightMessage } = require("../.github/dist/watchdog-runners.js");
  const {
    fs, jsonResponse, testAppPrivateKey, withEnvironment, withTempFile, withImmediateTimers, withMockedFetch
  } = require("./build-lock-support.js");
  const otherGroup = {
    "inherited sibling": { inherited: true },
    "null sibling origin": { inherited: null },
    "missing sibling origin": {},
    "string sibling origin": { inherited: "false" },
    "padded sibling": { name: " dEfAuLt ", inherited: false },
    "unrelated group": { name: "other", default: false }
  };
  const cases = {
    "service outage": "Could not read group members.",
    "extra runner": "The requested labels match a different runner.",
    "ineligible Windows": null,
    "shared fast": "The requested labels match a different runner.",
    "own fast": null,
    "ambiguous fold": "A member has invalid labels.",
    "unmatched runner": "A member platform is missing.",
    "invalid labels": "A member has invalid labels.",
    "blank name": "A member record is incomplete.",
    "nonwindows label": "A platform label is missing or inconsistent.",
    "unknown os": "A member platform is unsupported.",
    "windows mismatch": "A platform label is missing or inconsistent.",
    "duplicate name": "Member names are not unique.",
    "missing label": "No approved runner matches the requested labels.",
    "ambiguous label": "The requested labels match a different runner.",
    "other group": "The default group is not visible.",
    "inherited": "The default group has an unverified origin.",
    "missing origin": "The default group has an unverified origin.",
    "inherited sibling": null,
    "null sibling origin": "The default group has an unverified origin.",
    "missing sibling origin": "The default group has an unverified origin.",
    "string sibling origin": "The default group has an unverified origin.",
    "padded sibling": "The group list is incomplete or inconsistent.",
    "unrelated group": null,
    "not default": "The default group flag is absent or incorrect.",
    "ambiguous": "The default group name is ambiguous.",
    "duplicate runner": "The member list is incomplete or inconsistent.",
    "wrong ref": "The inspection context is invalid.",
    "auth denied": "Could not obtain reader access.",
    "token denied": "Could not obtain reader access.",
    "invalid app id": "The inspection context is invalid.",
    "group unauthorized": "The reader cannot access the group list.",
    "member unauthorized": "The reader cannot access group members.",
    "member missing": "The reader cannot access group members.",
    "target invalid": "The target is invalid.",
    "expired token": null,
    "bad key": "Could not obtain reader access.",
    "group denied": "The reader cannot access the group list.",
    "group outage": "Could not read the group list.",
    "member denied": "The reader cannot access group members.",
    "group count": "The group list is incomplete or inconsistent.",
    "runner count": "The member list is incomplete or inconsistent.",
    "partial group": "The group list is incomplete or inconsistent.",
    "partial runner": "The member list is incomplete or inconsistent.",
    "group id": "The group list is incomplete or inconsistent.",
    "fixed mixed group": null,
    "approved": null
  };
  for (const [scenario, expected] of Object.entries(cases)) {
    let inventoryReads = 0;
    let tokens = 0;
    await withTempFile((file) => withEnvironment({
      GITHUB_REPOSITORY: "Ambiguous-Interactive/ambiguous-organization-build-lock",
      GITHUB_REF: scenario === "wrong ref" ? "refs/heads/Main" : "refs/heads/main",
      GITHUB_OUTPUT: file, BUILD_LOCK_READER_APP_ID: scenario === "invalid app id" ? "private-fixture" : "123",
      BUILD_LOCK_READER_APP_PRIVATE_KEY: scenario === "bad key" ? "private-fixture" : testAppPrivateKey,
      TARGET: scenario === "target invalid" ? "private-fixture" :
        ["ambiguous label", "own fast", "shared fast", "ambiguous fold"].includes(scenario)
          ? "ELI-MACHINE" : "Windows-pool"
    }, () => withImmediateTimers(() => withMockedFetch(async (url, request) => {
      inventoryReads += 1;
      const { pathname, searchParams } = new URL(url);
      const denied = () => jsonResponse(403, { message: "unrelated-runner-fixture\n::notice::private-fixture" });
      if (pathname.endsWith("/installation")) return scenario === "auth denied" ? denied() : jsonResponse(200, { id: 1 });
      if (pathname.endsWith("/access_tokens")) {
        assert.deepEqual(JSON.parse(request.body), { permissions: { organization_self_hosted_runners: "read" } });
        if (scenario === "token denied") return denied();
        tokens++;
        return jsonResponse(201, { token: "reader-" + tokens, expires_at: "2099-01-01T00:00:00Z" });
      }
      if (pathname.endsWith("/runner-groups")) {
        if (scenario === "group denied") return denied();
        if (scenario === "group unauthorized" || (scenario === "expired token" && tokens === 1)) {
          return jsonResponse(401, { message: "private-fixture" });
        }
        if (scenario === "group outage") return jsonResponse(503, { message: "private-fixture" });
        const groups = [{
          id: 42, name: scenario === "other group" ? "other" : "Default", default: true, inherited: scenario === "inherited"
        }];
        if (scenario === "missing origin") delete groups[0].inherited;
        if (otherGroup[scenario]) groups.push({ id: 43, name: "default", default: true, ...otherGroup[scenario] });
        if (scenario === "not default") groups[0].default = false;
        if (scenario === "ambiguous") groups.push({ ...groups[0], id: 47, name: "default" });
        if (scenario === "group id") groups.push({ ...groups[0], name: "other", default: false });
        if (searchParams.get("page") !== "1") return jsonResponse(200, { total_count: 1, runner_groups: [] });
        const count = scenario === "group count" ? 0 : scenario === "partial group" ? 2 : groups.length;
        return jsonResponse(200, { total_count: count, runner_groups: groups });
      }
      assert.ok(pathname.endsWith("/runner-groups/42/runners"));
      if (scenario === "member unauthorized") return jsonResponse(401, { message: "private-fixture" });
      if (scenario === "member denied") return denied();
      if (scenario === "member missing") return jsonResponse(404, { message: "private-fixture" });
      if (scenario === "service outage") return jsonResponse(503, { message: "unrelated-runner-fixture" });
      const labels = ["self-hosted", "Windows", "RAM-64GB"].map((name) => ({ name }));
      const runners = [{ id: 1, name: "ELI-MACHINE", os: "Windows", labels }];
      if (scenario === "fixed mixed group") runners.push({
        id: 2, name: "unrelated-runner-fixture", os: "linux", labels: [{ name: "Linux" }]
      });
      if (["own fast", "shared fast", "ambiguous fold"].includes(scenario)) {
        const extra = [...labels];
        if (scenario === "shared fast") extra.push({ name: "FAST" });
        if (scenario === "ambiguous fold") extra.push({ name: "fa\u017ft" });
        labels.push({ name: "fast" });
        runners.push({ id: 2, name: "unrelated-runner-fixture", os: "windows", labels: extra });
      }
      if (scenario === "ineligible Windows") runners.push({
        id: 2, name: "unrelated-runner-fixture", os: "Windows", labels: labels.slice(0, 2)
      });
      if (scenario === "extra runner") runners.push({ id: 2, name: "unrelated-runner-fixture", os: "Windows", labels });
      if (scenario === "duplicate name") runners.push({ ...runners[0], id: 2 });
      if (scenario === "missing label") labels.pop();
      if (scenario === "invalid labels") labels.push({ name: "private-fixture\n" });
      if (scenario === "blank name") runners[0].name = " ";
      if (scenario === "ambiguous label") {
        labels.push({ name: "fast" });
        runners.push({ id: 2, name: "DAD-MACHINE", os: "windows", labels });
      }
      if (scenario === "windows mismatch") runners[0].os = "linux";
      if (scenario === "nonwindows label" || scenario === "unknown os") runners.push({
        id: 2, name: "unrelated-runner-fixture", os: scenario === "unknown os" ? "other" : "linux", labels: []
      });
      if (scenario === "unmatched runner") runners.push({
        id: 2, name: "unrelated-runner-fixture", labels: [{ name: "Linux" }]
      });
      if (scenario === "duplicate runner") runners.push({ id: 1, name: "DAD-MACHINE", labels });
      if (searchParams.get("page") !== "1") return jsonResponse(200, { total_count: 1, runners: [] });
      const count = scenario === "runner count" ? 0 : scenario === "partial runner" ? 2 : runners.length;
      return jsonResponse(200, { total_count: count, runners });
    }, async (logs) => {
      if (expected === null) {
        await preflight();
        const output = scenario === "own fast"
          ? 'labels=["self-hosted","Windows","RAM-64GB","fast"]\n'
          : 'labels=["self-hosted","Windows","RAM-64GB"]\n';
        assert.equal(fs.readFileSync(file, "utf8"), output);
      } else {
        await assert.rejects(preflight, (error) => {
          assert.equal(preflightMessage(error), "Cannot verify the approved runner set. " + expected, scenario);
          return true;
        }, scenario);
        assert.equal(fs.readFileSync(file, "utf8"), "");
      }
      if (["wrong ref", "invalid app id", "bad key"].includes(scenario)) assert.equal(inventoryReads, 0);
      if (scenario === "partial group") assert.equal(inventoryReads, 3);
      if (otherGroup[scenario] && expected !== null) assert.equal(inventoryReads, 3, scenario);
      if (scenario === "partial runner") assert.equal(inventoryReads, 4);
      if (["group unauthorized", "member unauthorized", "expired token"].includes(scenario)) assert.equal(tokens, 2);
      if (expected === null) assert.equal(inventoryReads, scenario === "expired token" ? 6 : 4);
      assert.doesNotMatch(logs.join("\n"), /runner-groups|unrelated-runner-fixture|private-fixture|access_tokens/);
    }))));
  }
});

test("inspection distinguishes failed token refreshes and rate limits", async (t) => {
  const { preflight, preflightMessage } = require("../.github/dist/watchdog-runners.js");
  const { fs, jsonResponse, testAppPrivateKey, withEnvironment, withTempFile, withMockedFetch } =
    require("./build-lock-support.js");
  const organization = "/orgs/Ambiguous-Interactive";
  const installation = organization + "/installation";
  const mint = "/app/installations/1/access_tokens";
  const groups = organization + "/actions/runner-groups";
  const members = groups + "/42/runners";
  const scope = { permissions: { organization_self_hosted_runners: "read" } };
  for (const endpoint of [groups, members]) {
    const limited = endpoint === groups ? "GitHub limited group list requests." : "GitHub limited member list requests.";
    for (const [name, status, headers, refresh, reason] of [
      ["refresh HTTP 403", 403, {}, true, "Could not obtain reader access."],
      ["refresh HTTP 500", 500, {}, true, "Could not obtain reader access."],
      ["refresh limited", 429, {}, true, "GitHub limited reader authentication requests."],
      ["HTTP 403 with Retry-After", 403, { "Retry-After": "60" }, false, limited],
      ["HTTP 403 with no quota", 403, { "X-RateLimit-Remaining": "0" }, false, limited],
      ["HTTP 429", 429, {}, false, limited]
    ]) {
      await t.test((endpoint === groups ? "groups " : "members ") + name, async () => {
        const calls = [];
        const scopes = [];
        await withTempFile((file) => withEnvironment({
          GITHUB_REPOSITORY: "Ambiguous-Interactive/ambiguous-organization-build-lock",
          GITHUB_REF: "refs/heads/main",
          GITHUB_OUTPUT: file,
          BUILD_LOCK_READER_APP_ID: "123",
          BUILD_LOCK_READER_APP_PRIVATE_KEY: testAppPrivateKey,
          TARGET: "Windows-pool"
        }, () => withMockedFetch(async (url, request) => {
          const { pathname } = new URL(url);
          calls.push(request.method + " " + pathname);
          if (pathname === installation) return jsonResponse(200, { id: 1 });
          if (pathname === mint) {
            scopes.push(JSON.parse(request.body));
            if (scopes.length === 1) return jsonResponse(201, { token: "reader", expires_at: "2099-01-01T00:00:00Z" });
            return jsonResponse(status, { message: "private-refresh-fixture" }, headers);
          }
          if (pathname === endpoint) {
            return jsonResponse(refresh ? 401 : status, { message: "private-inventory-fixture" }, refresh ? {} : headers);
          }
          if (pathname === groups) return jsonResponse(200, {
            total_count: 1, runner_groups: [{ id: 42, name: "Default", inherited: false, default: true }]
          });
          return jsonResponse(422, { message: "unexpected request" });
        }, async (logs) => {
          await assert.rejects(preflight, (error) => {
            assert.equal(preflightMessage(error), "Cannot verify the approved runner set. " + reason);
            return true;
          });
          assert.equal(fs.readFileSync(file, "utf8"), "");
          assert.doesNotMatch(logs.join("\n"), /private-|runner-groups|access_tokens|::warning::/);
        })));
        assert.deepEqual(calls, [
          "GET " + installation, "POST " + mint, "GET " + groups,
          ...(endpoint === members ? ["GET " + members] : []), ...(refresh ? ["POST " + mint] : [])
        ]);
        assert.deepEqual(scopes, refresh ? [scope, scope] : [scope]);
      });
    }
  }
});

test("the hosted guard emits one fixed reason and exits before an unapproved invocation", () => {
  const program = path.resolve(__dirname, "../.github/dist/watchdog-runners.js");
  const result = spawnSync(process.execPath, [program], {
    encoding: "utf8", env: { GITHUB_REF: "refs/heads/private-fixture" }, timeout: 10000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.trim(), "Cannot verify the approved runner set. The inspection context is invalid.");
});

test("a dependency cannot supply its own public inspection error", () => {
  const { preflightMessage } = require("../.github/dist/watchdog-runners.js");
  for (const value of [null, "private-fixture", new Error("private-fixture"), {
    get message() { throw new Error("must not evaluate the message"); }
  }]) {
    assert.equal(preflightMessage(value), "Cannot verify the approved runner set. Unexpected inspection failure.");
  }
});
