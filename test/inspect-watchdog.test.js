const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");

test("the watchdog report encrypts a sanitized script without invoking it", (t) => {
  const result = spawnSync("pwsh", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-File", path.join(__dirname, "inspect-watchdog.ps1")
  ], { encoding: "utf8", timeout: 30000 });
  if (result.error?.code === "ENOENT" && process.platform !== "win32" && !process.env.GITHUB_ACTIONS) {
    t.skip("The Windows CI job requires PowerShell 7.4 or later.");
    return;
  }
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "");
});

test("watchdog preflight rejects unrelated hosts before publishing or selecting a label set", () => {
  const { targetLabels } = require("../.github/dist/watchdog-runners.js");
  const base = ["self-hosted", "Windows", "RAM-64GB"];
  const runner = (name, extra = []) => ({ name, labels: [...base, ...extra].map((label) => ({ name: label })) });
  const eli = runner("ELI-MACHINE", ["fast"]);
  const dad = runner("DAD-MACHINE", ["DAD-MACHINE"]);
  const unrelated = runner("not-approved", ["FAST", "dad-machine"]);
  for (const [target, labels] of [
    ["ELI-MACHINE", [...base, "fast"]],
    ["DAD-MACHINE", [...base, "DAD-MACHINE"]],
    ["Windows-pool", base]
  ]) {
    assert.deepEqual(targetLabels(target, [eli, dad]), labels);
    for (const inventory of [[], [eli, dad, unrelated], [unrelated], [eli, dad, { name: "missing" }]]) {
      assert.throws(() => targetLabels(target, inventory), (error) => {
        assert.doesNotMatch(error.message, /not-approved|missing/);
        return true;
      });
    }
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
  for (const scenario of ["service outage", "extra runner", "approved"]) {
    await withTempFile((file) => withEnvironment({
      GITHUB_REPOSITORY: "Ambiguous-Interactive/ambiguous-organization-build-lock",
      GITHUB_OUTPUT: file, BUILD_LOCK_READER_APP_ID: "123", BUILD_LOCK_READER_APP_PRIVATE_KEY: testAppPrivateKey,
      TARGET: "Windows-pool"
    }, () => withImmediateTimers(() => withMockedFetch(async (url, request) => {
      const { pathname } = new URL(url);
      if (pathname.endsWith("/installation")) return jsonResponse(200, { id: 1 });
      if (pathname.endsWith("/access_tokens")) {
        assert.deepEqual(JSON.parse(request.body), { permissions: { organization_self_hosted_runners: "read" } });
        return jsonResponse(201, { token: "reader", expires_at: "2099-01-01T00:00:00Z" });
      }
      if (pathname.endsWith("/runner-groups")) {
        return jsonResponse(200, { total_count: 1, runner_groups: [{ id: 42 }] });
      }
      assert.ok(pathname.endsWith("/runner-groups/42/runners"));
      if (scenario === "service outage") return jsonResponse(503, { message: "unrelated-runner-fixture" });
      const labels = ["self-hosted", "Windows", "RAM-64GB"].map((name) => ({ name }));
      const runners = [{ id: 1, name: "ELI-MACHINE", labels }];
      if (scenario === "extra runner") runners.push({ id: 2, name: "unrelated-runner-fixture", labels });
      return jsonResponse(200, { total_count: runners.length, runners });
    }, async (logs) => {
      if (scenario === "approved") {
        await preflight();
        assert.equal(fs.readFileSync(file, "utf8"), 'labels=["self-hosted","Windows","RAM-64GB"]\n');
      } else {
        await assert.rejects(preflight);
        assert.equal(fs.readFileSync(file, "utf8"), "");
      }
      assert.doesNotMatch(logs.join("\n"), /runner-groups|unrelated-runner-fixture|access_tokens/);
    }))));
  }
});
