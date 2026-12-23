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

test("the schedule report limits task history and never exports raw data", (t) => {
  verifyPowerShellFixture(t, "inspect-watchdog-schedule.ps1");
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
  const { targetLabels } = require("../.github/dist/watchdog-runners.js");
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
  assert.throws(() => targetLabels("ELI-MACHINE", [runner("DAD-MACHINE", ["fast"])]));
});

test("the inspection guard never logs a runner group, API error or unexpected runner", async () => {
  const { preflight } = require("../.github/dist/watchdog-runners.js");
  const {
    fs, jsonResponse, testAppPrivateKey, withEnvironment, withTempFile, withImmediateTimers, withMockedFetch
  } = require("./build-lock-support.js");
  for (const scenario of ["service outage", "extra runner", "unmatched runner", "other group", "inherited", "ambiguous",
    "duplicate runner", "wrong ref", "group count", "runner count", "partial group", "partial runner",
    "group id", "fixed mixed group", "approved"]) {
    let inventoryReads = 0;
    await withTempFile((file) => withEnvironment({
      GITHUB_REPOSITORY: "Ambiguous-Interactive/ambiguous-organization-build-lock",
      GITHUB_REF: scenario === "wrong ref" ? "refs/heads/Main" : "refs/heads/main",
      GITHUB_OUTPUT: file, BUILD_LOCK_READER_APP_ID: "123", BUILD_LOCK_READER_APP_PRIVATE_KEY: testAppPrivateKey,
      TARGET: "Windows-pool"
    }, () => withImmediateTimers(() => withMockedFetch(async (url, request) => {
      inventoryReads += 1;
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith("/installation")) return jsonResponse(200, { id: 1 });
      if (pathname.endsWith("/access_tokens")) {
        assert.deepEqual(JSON.parse(request.body), { permissions: { organization_self_hosted_runners: "read" } });
        return jsonResponse(201, { token: "reader", expires_at: "2099-01-01T00:00:00Z" });
      }
      if (pathname.endsWith("/runner-groups")) {
        const groups = [{
          id: 42, name: scenario === "other group" ? "other" : "Default", default: true, inherited: scenario === "inherited"
        }];
        if (scenario === "ambiguous") groups.push({ ...groups[0], id: 47, name: "default" });
        if (scenario === "group id") groups.push({ ...groups[0], name: "other", default: false });
        if (searchParams.get("page") !== "1") return jsonResponse(200, { total_count: 1, runner_groups: [] });
        const count = scenario === "group count" ? 0 : scenario === "partial group" ? 2 : groups.length;
        return jsonResponse(200, { total_count: count, runner_groups: groups });
      }
      assert.ok(pathname.endsWith("/runner-groups/42/runners"));
      if (scenario === "service outage") return jsonResponse(503, { message: "unrelated-runner-fixture" });
      const labels = ["self-hosted", "Windows", "RAM-64GB"].map((name) => ({ name }));
      const runners = [{ id: 1, name: "ELI-MACHINE", os: "Windows", labels }];
      if (scenario === "fixed mixed group") runners.push({
        id: 2, name: "unrelated-runner-fixture", os: "linux", labels: [{ name: "Linux" }]
      });
      if (scenario === "extra runner") runners.push({ id: 2, name: "unrelated-runner-fixture", labels });
      if (scenario === "unmatched runner") runners.push({
        id: 2, name: "unrelated-runner-fixture", labels: [{ name: "Linux" }]
      });
      if (scenario === "duplicate runner") runners.push({ id: 1, name: "DAD-MACHINE", labels });
      if (searchParams.get("page") !== "1") return jsonResponse(200, { total_count: 1, runners: [] });
      const count = scenario === "runner count" ? 0 : scenario === "partial runner" ? 2 : runners.length;
      return jsonResponse(200, { total_count: count, runners });
    }, async (logs) => {
      if (scenario === "approved" || scenario === "fixed mixed group") {
        await preflight();
        assert.equal(fs.readFileSync(file, "utf8"), 'labels=["self-hosted","Windows","RAM-64GB"]\n');
      } else {
        await assert.rejects(preflight);
        assert.equal(fs.readFileSync(file, "utf8"), "");
      }
      if (scenario === "wrong ref") assert.equal(inventoryReads, 0);
      if (scenario === "partial group") assert.equal(inventoryReads, 3);
      if (scenario === "partial runner") assert.equal(inventoryReads, 4);
      assert.doesNotMatch(logs.join("\n"), /runner-groups|unrelated-runner-fixture|access_tokens/);
    }))));
  }
});
