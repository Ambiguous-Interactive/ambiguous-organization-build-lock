"use strict";

const test = require("node:test");
const {
  assert, childProcess, fs, path, writeExecutable, repoRoot, runScript, gitRun,
  consumerRepinHarness, repinEventLog, repinOldSha
} = require("./workflow-scripts-support.js");

const script = "repin-consumer-locks.sh";
const prefix = "Ambiguous-Interactive/";
const selected = prefix + "DxTerminal";
const seed = () => ({ DxTerminal: {}, IshoBoy: {} });
const body = (harness, consumer) => fs.readFileSync(
  path.join(harness.root, "pr-state", consumer, "last-body.md"), "utf8"
);

test("manual selection narrows the App token and refuses invalid selectors before minting", (t) => {
  const directory = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "scope-test-"));
  t.after(() => fs.rmSync(directory, { force: true, recursive: true }));
  const output = path.join(directory, "output");
  const policy = JSON.parse(fs.readFileSync(path.join(repoRoot, "unity-enrollment-policy.json")));
  const enrolled = policy.repositories.map((row) => row.repository.split("/")[1]).sort().join(",");
  const head = gitRun(repoRoot, "rev-parse", "HEAD");
  for (const [selector, expected, sha = head] of [
    ["all", enrolled], [selected, "DxTerminal"], ["all", null, "0".repeat(40)],
    [prefix + "dxterminal"], ["DxTerminal"], ["*"], ["all "], [""], [selected + "\nall"], [selected + ",IshoBoy"]
  ]) {
    fs.writeFileSync(output, "");
    const result = runScript(script, "resolve-scope", {
      REPIN_REPOSITORY: selector, GITHUB_OUTPUT: output, GITHUB_SHA: sha
    });
    const value = fs.readFileSync(output, "utf8");
    if (expected) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(value, "repositories=" + expected + "\n");
    } else {
      assert.notEqual(result.status, 0, "scope accepted " + JSON.stringify(selector));
      assert.equal(value, "");
    }
  }
});

test("a targeted offer touches only the selected consumer and leaves merge to a reviewer", (t) => {
  for (const automation of [false, true]) {
    const harness = consumerRepinHarness(t, { ...seed(), DxTerminal: { automation } });
    const result = harness.run(selected);
    assert.equal(result.status, 0, result.stderr);
    const events = repinEventLog(harness);
    assert.deepEqual(events, ["clone " + selected,
      "create " + harness.branchName + " ci: repin the build lock to v1.14.0",
      "prid Ambiguous-Interactive DxTerminal 900"]);
    const text = body(harness, "DxTerminal");
    assert.match(text, /manual merge/i);
    assert.doesNotMatch(text, /auto-merge/);
    assert.match(fs.readFileSync(harness.summaryPath, "utf8"), /manual merge/i);
  }
});

test("no consumer is contacted for a missing or unregistered selection", (t) => {
  const harness = consumerRepinHarness(t, seed());
  for (const selector of ["", "all\n", "DxTerminal", prefix + "dxterminal", selected + ",IshoBoy", prefix + "missing"]) {
    const result = harness.run(selector);
    assert.notEqual(result.status, 0, "accepted " + JSON.stringify(selector));
    assert.deepEqual(repinEventLog(harness), []);
  }
});

test("the offer uses the consumer's review format and names the actual changes", (t) => {
  const harness = consumerRepinHarness(t, { ...seed(), DoxReloaded: {} });
  const result = harness.run();
  assert.equal(result.status, 0, result.stderr);
  for (const name of ["DxTerminal", "IshoBoy", "DoxReloaded"]) {
    const text = body(harness, name);
    assert.ok(text.startsWith("DISCLOSURE: LLM-GENERATED TEXT\n"));
    assert.ok(text.includes(harness.releaseSha));
    assert.ok(text.includes("v1.14.0"));
    assert.match(text, /1 .*uses/);
    assert.match(text, /auto-merge/);
    assert.ok(text.includes("/actions/runs/123456789"));
    if (name === "DoxReloaded") {
      assert.match(text, /## Tasks\n[\s\S]+## Why\n[\s\S]+## Result\n[\s\S]+## Open\n/);
      continue;
    }
    assert.ok(text.includes("**Why:**"));
    assert.ok(text.includes(name === "IshoBoy" ? "**What changed:**" : "**What:**"));
    const lines = text.split("\n").filter(Boolean);
    const bullets = lines.filter((line) => line.startsWith("- "));
    assert.ok(lines.length <= 14);
    assert.ok(bullets.length >= 3 && bullets.length <= 6);
    assert.ok(bullets.every((line) => line.length <= 100));
  }
});

// Invoke the real command for every unrelated operation, including local
// clones and branches. Inject the failure at the production call site.
function failCommand(harness, tool, condition, action) {
  const executable = childProcess.execFileSync("bash", ["-c", 'command -v "$1"', "_", tool],
    { encoding: "utf8" }).trim();
  writeExecutable(path.join(harness.root, "shims", tool), [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "if " + condition + "; then",
    '  echo hit >> "$TEST_PR_STATE/injected"',
    "  " + action,
    "fi",
    "exec " + JSON.stringify(executable) + ' "$@"', ""
  ].join("\n"));
}

test("a failed producer or incomplete stage cannot publish a partial update", async (t) => {
  for (const [name, tool, condition, action] of [
    ["consumer list", "jq", `[[ "$*" == *'.repositories[]'* && "$*" == *'@tsv'* ]]`,
      "printf 'Ambiguous-Interactive/DxTerminal\\tmaster\\n'; exit 65"],
    ["authorized commits", "jq", `[[ "$*" == *'.approvedLockShas[]'* ]]`,
      'printf "%s\\n" "$TEST_TARGET"; exit 65'],
    ["release tags", "git", `[[ "$1" == tag ]]`, "echo v1.14.0; exit 74"],
    ["identity", "git", `[[ "$*" == *'config user.email '* ]]`, "exit 74"],
    ["stage workflows", "git", `[[ "$*" == *' add .github' ]]`, "exit 74"],
    ["silently omitted workflows", "git", `[[ "$*" == *' add .github' ]]`, "exit 0"],
    ["index read", "git", `[[ "$*" == *' diff --cached --quiet'* ]]`, "exit 74"],
    ["index tree", "git", `[[ "$*" == *' write-tree' ]]`, "exit 74"],
    ["late index change", "git", `[[ "$*" == *' write-tree' ]]`,
      'echo extra > "$2/extra.txt"; git -C "$2" add extra.txt'],
    ["file list", "jq", `[[ "$*" == *'.files[]'* && "$*" == *'.path'* ]]`, "exit 65"],
    ["temporary file", "mktemp", `[[ "$*" == *'repin-consumer-locks.'* ]]`, "exit 74"],
    ["write body", "cat", `[[ "$#" == 0 ]]`, "exit 74"]
  ]) {
    await t.test(name, (t) => {
      const harness = consumerRepinHarness(t, { DxTerminal: {
        companionFiles: { "policy.json": "{}\n" },
        companions: [{ repository: selected, path: "policy.json", mode: "policy-snapshot" }]
      } });
      failCommand(harness, tool, condition, action.replace("$TEST_TARGET", harness.releaseSha));
      const result = harness.run();
      assert.ok(fs.existsSync(path.join(harness.root, "pr-state", "injected")), "fault not exercised: " + result.stderr);
      assert.notEqual(result.status, 0, name + " was ignored");
      assert.ok(repinEventLog(harness).every((event) => event.startsWith("clone ")));
      assert.equal(gitRun(harness.remotePath("DxTerminal"), "branch", "--list", harness.branchName), "");
    });
  }
});

for (const change of ["tree", "parent"]) {
  test("reject a commit hook that changed the repin " + change, (t) => {
    const h = consumerRepinHarness(t, { DxTerminal: {} });
    const hook = change === "tree" ? "pre-commit" : "post-commit";
    const body = change === "tree" ? "echo extra > extra.txt\ngit add extra.txt" :
      'git update-ref HEAD "$(git commit-tree HEAD^{tree} -p HEAD -m extra)"';
    failCommand(h, "git", `[[ "$*" == *' commit -m '* ]]`,
      `cat > "$2/.git/hooks/${hook}" <<'HOOK'\n#!/bin/sh\nset -e\n${body}\nHOOK\nchmod +x "$2/.git/hooks/${hook}"`);
    const result = h.run(selected);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /reviewed (index|base)/);
    assert.deepEqual(repinEventLog(h), ["clone " + selected]);
    assert.equal(gitRun(h.remotePath("DxTerminal"), "branch", "--list", h.branchName), "");
  });
}

test("an offer branch created just before push cannot be fast-forwarded", (t) => {
  const h = consumerRepinHarness(t, { DxTerminal: {} });
  const remote = h.remotePath("DxTerminal");
  const branch = "refs/heads/" + h.branchName;
  failCommand(h, "git", `[[ "$*" == *' push '* ]]`,
    `git -C "${remote}" update-ref "${branch}" refs/heads/master`);
  const result = h.run();
  assert.notEqual(result.status, 0);
  assert.equal(gitRun(remote, "rev-parse", branch), gitRun(remote, "rev-parse", "master"));
  assert.deepEqual(repinEventLog(h), ["clone " + selected]);
});

for (const automation of [false, true]) {
  for (const move of ["base", "head"]) {
    test(`check the ${automation ? "recovered" : "new"} offer's ${move} immediately before PR creation`, (t) => {
      const h = consumerRepinHarness(t, { DxTerminal: { automation } });
      const seedDir = path.join(h.root, "seed", "DxTerminal");
      gitRun(seedDir, "commit", "--allow-empty", "-m", "race");
      gitRun(seedDir, "push", "origin", "HEAD:refs/heads/race");
      const remote = h.remotePath("DxTerminal");
      const ref = "refs/heads/" + (move === "base" ? "master" : h.branchName);
      const match = automation ? " fetch --depth 1 " : " push ";
      failCommand(h, "git", `[[ "$*" == *'${match}'* ]]`, [
        'export PATH="${PATH#*:}"', 'git "$@"',
        `git -C "${remote}" update-ref "${ref}" refs/heads/race`, "exit 0"
      ].join("\n"));
      const result = h.run(automation ? selected : "all");
      assert.equal(gitRun(remote, "rev-parse", ref), gitRun(remote, "rev-parse", "race"));
      assert.notEqual(result.status, 0);
      assert.deepEqual(repinEventLog(h), ["clone " + selected]);
    });
  }
}

test("a targeted check cannot dispose of an earlier offer", (t) => {
  const harness = consumerRepinHarness(t, {
    DxTerminal: { atTarget: true, openOffers: [{ number: 901, head: "automation/repin-lock-1000000" }] }
  });
  const result = harness.run(selected);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(repinEventLog(harness), ["clone " + selected]);
  assert.match(fs.readFileSync(harness.summaryPath, "utf8"), /no permitted change/);
});

for (const kind of ["nested tag", "tree", "annotated blob"]) {
  test("reject a stable release tag on a " + kind + " before accessing consumers", (t) => {
    const h = consumerRepinHarness(t, { DxTerminal: {} });
    const seedDir = path.join(h.root, "target-seed");
    // A lower alias still has to name a commit directly or through one tag.
    if (kind === "nested tag") {
      gitRun(seedDir, "tag", "-a", "inner", "-m", "inner");
      gitRun(seedDir, "tag", "-a", "v1.13.0", "-m", "nested", "refs/tags/inner");
    } else if (kind === "tree") gitRun(seedDir, "tag", "v1.13.0", "HEAD^{tree}");
    else gitRun(seedDir, "tag", "-a", "v1.13.0", "-m", "blob", "HEAD:README.md");
    gitRun(seedDir, "push", "origin", "refs/tags/v1.13.0");
    const result = h.run(selected);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /release tag.*commit/);
    assert.deepEqual(repinEventLog(h), []);
  });
}

test("newer unapproved tags do not outrank the latest approved annotated release", (t) => {
  const harness = consumerRepinHarness(t, { DxTerminal: {} });
  const seedDir = path.join(harness.root, "target-seed");
  const newTag = (name, ...extra) => {
    gitRun(seedDir, "tag", ...extra, name);
    gitRun(seedDir, "push", "-q", "origin", "refs/tags/" + name);
  };
  newTag("v1.15.0", "-a", "-m", "annotated");
  setReleaseRecord(harness, "v1.15.0");
  newTag("v1.99.0-preview");
  newTag("v1.9.0");
  gitRun(seedDir, "commit", "--allow-empty", "-m", "unapproved release");
  newTag("v1.20.0");
  const result = harness.run(selected);
  assert.equal(result.status, 0, result.stderr);
  assert.match(body(harness, "DxTerminal"), /authorized release v1\.15\.0/);
  assert.ok(body(harness, "DxTerminal").includes(harness.releaseSha));
});

test("a release missing return authorization stops before consumer access", (t) => {
  const harness = consumerRepinHarness(t, { DxTerminal: {} });
  const file = path.join(harness.root, "unity-enrollment-policy.json");
  const policy = JSON.parse(fs.readFileSync(file, "utf8"));
  policy.approvedReturnShas = [];
  fs.writeFileSync(file, JSON.stringify(policy));
  const result = harness.run(selected);
  assert.notEqual(result.status, 0, result.stderr);
  assert.match(result.stderr, /approvedReturnShas/);
  assert.deepEqual(repinEventLog(harness), []);
});

test("a companion must stay inside its own directory tree", (t) => {
  const harness = consumerRepinHarness(t, { DxTerminal: {
    companionFiles: { "actual/approved.json": "{}\n" },
    companions: [{ repository: selected, path: "reviewed/approved.json", mode: "policy-snapshot" }]
  } });
  const checkout = path.join(harness.root, "staging-fixture");
  gitRun(harness.root, "clone", harness.remotePath("DxTerminal"), checkout);
  fs.symlinkSync("actual", path.join(checkout, "reviewed"), "dir");
  gitRun(checkout, "add", "reviewed");
  gitRun(checkout, "-c", "user.name=seed", "-c", "user.email=seed@example.com", "commit", "-m", "linked directory");
  gitRun(checkout, "push", "-q", "origin", "master");
  const result = harness.run(selected);
  assert.notEqual(result.status, 0, result.stderr);
  assert.deepEqual(repinEventLog(harness), ["clone " + selected]);
  const copy = path.join(harness.root, "workspace", "consumers", "DxTerminal");
  assert.equal(fs.readFileSync(path.join(copy, "actual", "approved.json"), "utf8"), "{}\n");
  assert.equal(gitRun(copy, "status", "--porcelain"), "");
});

test("the offer and summary preserve exceptions and missing companion evidence", (t) => {
  const harness = consumerRepinHarness(t, { DxTerminal: {
    companionFiles: { ".github/workflows/preserved.yml": "# preserved\n" }
  } });
  const file = path.join(harness.root, "unity-enrollment-policy.json");
  const policy = JSON.parse(fs.readFileSync(file, "utf8"));
  policy.repinExceptions = ["preserved.yml", "absent.yml"].map((name) => ({
    repository: selected, path: ".github/workflows/" + name, reason: "Older caller",
    owner: "maintainers", expiresAt: "2099-01-01T00:00:00Z"
  }));
  policy.repinCompanions = [{ repository: selected, path: "docs/missing.md", mode: "pin-lines" }];
  fs.writeFileSync(file, JSON.stringify(policy));
  const result = harness.run(selected);
  assert.equal(result.status, 0, result.stderr);
  const text = body(harness, "DxTerminal");
  const summary = fs.readFileSync(harness.summaryPath, "utf8");
  for (const item of ["preserved.yml", "2099-01-01", "absent.yml", "docs/missing.md"]) {
    assert.ok(text.includes(item), item);
    assert.ok(summary.includes(item), item);
  }
  assert.match(summary, /maintainers/);
  assert.match(summary, /1 file, 1 preserved/);
  assert.match(text, /verified 1 file/);
});

function setReleaseRecord(harness, tag, commit = harness.releaseSha) {
  fs.writeFileSync(path.join(harness.root, "facts.json"),
    JSON.stringify({ publishedRelease: { tag, commit } }, null, 2) + "\n");
}

test("a missing or inconsistent release cannot offer an older approved version", async (t) => {
  for (const [kind, tag] of [
    ["missing newest tag", "v1.15.0"], ["retagged commit", "v1.14.0"], ["new alias", "v1.14.0"],
    ["ambiguous version", "v1.014.0"]
  ]) {
    await t.test(kind, (t) => {
      const harness = consumerRepinHarness(t, { DxTerminal: {} });
      if (kind === "new alias" || kind === "ambiguous version") {
        gitRun(path.join(harness.root, "target-repository.git"),
          "tag", kind === "new alias" ? "v1.15.0" : tag, harness.releaseSha);
      }
      setReleaseRecord(harness, tag, kind === "retagged commit" ? "1".repeat(40) : harness.releaseSha);
      const result = harness.run(selected);
      assert.notEqual(result.status, 0, result.stderr);
      assert.match(result.stderr, /release (record|tag)/i);
      assert.deepEqual(repinEventLog(harness), []);
    });
  }
});

test("consumer staging must preserve all bytes outside the rewrite", async (t) => {
  for (const [name, endings, attribute, accepted] of [
    ["ordinary CRLF", "\r\n", "-text", true],
    ["normalize other lines at stage", "\r\n", "text eol=lf", false],
    ["convert on checkout", "\n", "text eol=crlf", false]
  ]) {
    await t.test(name, (t) => {
      const harness = consumerRepinHarness(t, { DxTerminal: {} });
      const checkout = path.join(harness.root, "line-endings");
      gitRun(harness.root, "clone", harness.remotePath("DxTerminal"), checkout);
      const name = ".github/workflows/unity.yml";
      const file = path.join(checkout, name);
      const original = "# comment" + endings + "name: Unity" + endings +
        fs.readFileSync(file, "utf8").trimEnd() + endings;
      fs.writeFileSync(file, original);
      gitRun(checkout, "-c", "core.autocrlf=false", "add", name);
      fs.writeFileSync(path.join(checkout, ".gitattributes"), "*.yml " + attribute + "\n");
      gitRun(checkout, "add", ".gitattributes");
      gitRun(checkout, "-c", "user.name=seed", "-c", "user.email=seed@example.com", "commit", "-m", "line policy");
      gitRun(checkout, "push", "-q", "origin", "master");
      const result = harness.run(selected);
      if (accepted) {
        assert.equal(result.status, 0, result.stderr);
        const actual = childProcess.execFileSync("git", ["show", harness.branchName + ":" + name],
          { cwd: harness.remotePath("DxTerminal"), encoding: "utf8" });
        assert.equal(actual, original.replace(repinOldSha, harness.releaseSha).replace("v1.13.0", "v1.14.0"));
      } else {
        assert.notEqual(result.status, 0, result.stderr);
        assert.match(result.stderr, /staged bytes/);
        assert.equal(gitRun(harness.remotePath("DxTerminal"), "branch", "--list", harness.branchName), "");
      }
    });
  }
});
