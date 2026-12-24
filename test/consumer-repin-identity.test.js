"use strict";

const test = require("node:test");
const {
  assert, childProcess, fs, path, scriptsRoot, writeExecutable,
  gitRun, consumerRepinHarness, repinEventLog, repinOldSha
} = require("./workflow-scripts-support.js");

const name = "DxTerminal";
const repository = "Ambiguous-Interactive/" + name;
const prFile = (h, file) => path.join(h.root, "pr-state", name, file);
const read = (h, file) => fs.readFileSync(prFile(h, file), "utf8").trim();

// Intercept only the selected call. Every other command uses the local shim.
function interceptGh(h, command, action) {
  const shim = path.join(h.root, "shims", "gh");
  fs.renameSync(shim, shim + "-fixture");
  writeExecutable(shim, [
    "#!/usr/bin/env bash", "set -euo pipefail", 'if [[ "$1 $2" == "' + command + '" ]]; then',
    action, "  exit 0", "fi", 'exec "$0-fixture" "$@"'
  ].join("\n"));
}

test("repin refuses to rewrite an enrolled branch that is no longer the default", (t) => {
  const h = consumerRepinHarness(t, { [name]: {} });
  const remote = h.remotePath(name);
  gitRun(remote, "branch", "changed", "master");
  gitRun(remote, "symbolic-ref", "HEAD", "refs/heads/changed");
  const result = h.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /default branch/);
  assert.deepEqual(repinEventLog(h), ["clone " + repository]);
  assert.equal(gitRun(path.join(h.root, "workspace", "consumers", name), "status", "--porcelain"), "");
});

test("a matching tag cannot mask an orphan repin branch with different content", (t) => {
  const h = consumerRepinHarness(t, { [name]: { automation: true } });
  const remote = h.remotePath(name);
  gitRun(remote, "update-ref", "refs/tags/" + h.branchName, h.branches.get(name));
  gitRun(remote, "update-ref", "refs/heads/" + h.branchName, gitRun(remote, "rev-parse", "master"));
  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(repinEventLog(h), ["clone " + repository]);
  assert.match(result.stderr, /stale repin branch untouched/);
});

test("a moved orphan tip is refused even when the trees still match", (t) => {
  const h = consumerRepinHarness(t, { [name]: { automation: true } });
  const seed = path.join(h.root, "seed", name);
  gitRun(seed, "checkout", "-q", h.branchName);
  gitRun(seed, "commit", "--allow-empty", "-m", "race");
  gitRun(seed, "push", "-q", "origin", "HEAD:refs/heads/raced");
  const realGit = childProcess.execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeExecutable(path.join(h.root, "shims", "git"), [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "git=" + JSON.stringify(realGit),
    '"$git" "$@"',
    'if [[ "$*" == *" ls-remote "*"refs/heads/automation/repin-lock-"* ]]; then',
    '  "$git" -C "' + h.remotePath(name) + '" update-ref refs/heads/' + h.branchName + " refs/heads/raced",
    "fi"
  ].join("\n"));
  const result = h.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /branch changed/);
  assert.deepEqual(repinEventLog(h), ["clone " + repository]);
});

for (const [history, scope] of [
  ["independent changes", "all"], ["reverted changes", repository],
  ["a merge commit", "all"], ["a root commit", repository]
]) {
  test("a matching orphan tree cannot hide " + history, (t) => {
    const h = consumerRepinHarness(t, { [name]: { automation: true, mergeMethodsMergeOnly: true } });
    const seed = path.join(h.root, "seed", name);
    const remote = h.remotePath(name);
    const branch = "refs/heads/" + h.branchName;
    if (history === "independent changes" || history === "reverted changes") {
      const otherChange = () => {
        fs.writeFileSync(path.join(seed, "other.txt"), "outside the repin\n");
        gitRun(seed, "add", "other.txt");
        gitRun(seed, "commit", "-qm", "other work");
      };
      if (history === "independent changes") otherChange();
      gitRun(seed, "checkout", "-q", h.branchName);
      otherChange();
      if (history === "reverted changes") gitRun(seed, "revert", "--no-edit", "HEAD");
      gitRun(seed, "push", "-q", "origin", "master", h.branchName);
    } else {
      // A merge may have the exact base as its first parent. A root
      // commit can also put an apparent parent line in its message.
      const base = gitRun(seed, "rev-parse", "master");
      const parents = history === "a merge commit" ? ["-p", base, "-p", h.branchName] : [];
      const tip = gitRun(seed, "commit-tree", h.branchName + "^{tree}", ...parents, "-m", "parent " + base);
      gitRun(seed, "push", "-q", "origin", tip + ":refs/heads/candidate");
      gitRun(remote, "update-ref", branch, tip);
    }
    const before = gitRun(remote, "rev-parse", branch);
    const result = h.run(scope);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /single commit on the reviewed base/);
    assert.deepEqual(repinEventLog(h), ["clone " + repository]);
    assert.equal(gitRun(remote, "rev-parse", branch), before);
  });
}

function unrelated(offer) {
  return [
    { isCrossRepository: true },
    { baseRefName: "other" },
    { author: { login: "app/other", is_bot: true } },
    { author: { ...offer.author, is_bot: false } },
    { url: "https://github.com/Other/" + name + "/pull/714" }
  ].map((overrides, i) => ({
    ...offer, number: 710 + i, url: "https://github.com/" + repository + "/pull/" + (710 + i), ...overrides
  }));
}

test("repin closes only its own same-repository offers to the enrolled base", (t) => {
  const h = consumerRepinHarness(t, { [name]: { atTarget: true, openPrs: 1 } });
  const [offer] = JSON.parse(read(h, "open.json"));
  fs.writeFileSync(prFile(h, "open.json"), JSON.stringify([offer, ...unrelated(offer)]));
  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(repinEventLog(h), ["clone " + repository, "prid Ambiguous-Interactive " + name + " 700",
    "close " + name + " 700", "prid Ambiguous-Interactive " + name + " 700"]);
  assert.match(result.stderr, /closed superseded repin offer #700/);
  assert.match(fs.readFileSync(h.summaryPath, "utf8"), /closed superseded repin offer #700/);
});

for (const [problem, command, action] of [
  ["lost response", "pr close", '"$0-fixture" "$@"\necho PRIVATE-DETAIL >&2\nexit 1'],
  ["open readback", "api graphql", '"$0-fixture" "$@" | jq \'.data.repository.pullRequest.state = "OPEN"\''],
  ["wrong identity", "api graphql", '"$0-fixture" "$@" | jq \'if .data.repository.pullRequest.state == "CLOSED" then .data.repository.pullRequest.id = "PR_other" else . end\''],
  ["unreadable state", "api graphql", '"$0-fixture" "$@" | jq \'select(.data.repository.pullRequest.state != "CLOSED")\'']
]) {
  test("report an unconfirmed close after " + problem, (t) => {
    const h = consumerRepinHarness(t, { [name]: { atTarget: true, openPrs: 1 } });
    interceptGh(h, command, action);
    const result = h.run();
    assert.notEqual(result.status, 0);
    assert.equal(repinEventLog(h).filter((event) => event.startsWith("close ")).length, 1);
    const summary = fs.readFileSync(h.summaryPath, "utf8");
    assert.match(result.stderr, /::warning::.*close of repin offer #700 is unconfirmed/);
    assert.match(summary, /close of repin offer #700 is unconfirmed/);
    assert.doesNotMatch(result.stdout + result.stderr + summary, /PRIVATE-DETAIL|closed superseded repin offer #700/);
  });
}

for (const [moment, command, change] of [
  ["after the list", "pr list", "base"],
  ["between closes", "pr close", "base"],
  ["after identity read", "api graphql", "base"],
  ["after identity read", "api graphql", "head"]
]) {
  test("refuse a superseded close on a changed " + change + " " + moment, (t) => {
    const h = consumerRepinHarness(t, { [name]: { atTarget: true, openOffers: [
      { number: 700 }, { number: 701, head: "automation/repin-lock-300501e" }
    ] } });
    const seed = path.join(h.root, "seed", name);
    const file = path.join(seed, ".github", "workflows", "unity.yml");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(h.releaseSha, repinOldSha).replace("v1.14.0", "v1.13.0"));
    gitRun(seed, "commit", "-am", "revert adoption");
    gitRun(seed, "push", "origin", "HEAD:refs/heads/race");
    const ref = "refs/heads/" + (change === "base" ? "master" : h.branchName);
    interceptGh(h, command, '"$0-fixture" "$@"\ngit -C "' + h.remotePath(name) + '" update-ref ' + ref + ' refs/heads/race');
    const result = h.run();
    assert.notEqual(result.status, 0);
    assert.equal(gitRun(h.remotePath(name), "rev-parse", ref), gitRun(h.remotePath(name), "rev-parse", "race"));
    assert.deepEqual(repinEventLog(h).filter((event) => event.startsWith("close ")),
      command === "pr close" ? ["close " + name + " 700"] : []);
    if (command === "pr close") {
      const summary = fs.readFileSync(h.summaryPath, "utf8");
      assert.match(result.stderr, /closed superseded repin offer #700/);
      assert.match(summary, /closed superseded repin offer #700/);
      assert.doesNotMatch(summary, /closed superseded repin offer #701/);
    }
  });
}

for (const [problem, filter] of Object.entries({
  "a different owner": '.data.repository.nameWithOwner = "Other/DxTerminal"',
  "another author": '.data.repository.pullRequest.author.login = "other"',
  "a closed offer": '.data.repository.pullRequest.state = "CLOSED"',
  "a retargeted base": '.data.repository.pullRequest.baseRefName = "other"',
  "an unrelated head": '.data.repository.pullRequest.headRefName = "automation/repin-lock-0000000"',
  "a changed head commit": '.data.repository.pullRequest.headRefOid = ("b" * 40)',
  "a missing base commit": 'del(.data.repository.pullRequest.baseRefOid)',
  "a partial error": '.errors = [{message:"unavailable"}]',
  "two replies": '., .'
})) {
  test("refuse a superseded close after reading " + problem, (t) => {
    const h = consumerRepinHarness(t, { [name]: { atTarget: true, openPrs: 1 } });
    interceptGh(h, "api graphql", '"$0-fixture" "$@" | jq \'' + filter + "'");
    const result = h.run();
    assert.notEqual(result.status, 0);
    assert.ok(repinEventLog(h).some((event) => event.startsWith("prid ")));
    assert.ok(!repinEventLog(h).some((event) => event.startsWith("close ")));
  });
}

for (const field of ["state", "baseRefOid", "headRefOid"]) {
  test("refuse a superseded close without a listed " + field, (t) => {
    const h = consumerRepinHarness(t, { [name]: { atTarget: true, openPrs: 1 } });
    const [offer] = JSON.parse(read(h, "open.json"));
    delete offer[field];
    fs.writeFileSync(prFile(h, "open.json"), JSON.stringify([offer]));
    const result = h.run();
    assert.notEqual(result.status, 0);
    assert.deepEqual(repinEventLog(h), ["clone " + repository]);
  });
}

for (const [problem, command, action] of [
  ["duplicate offer rows", "pr list", '"$0-fixture" "$@" | jq ". + ."'],
  ["a failed list", "pr list", '"$0-fixture" "$@"\nexit 1'],
  ["a failed identity read", "api graphql", '"$0-fixture" "$@"\nexit 1']
]) {
  test("refuse a superseded close after " + problem, (t) => {
    const h = consumerRepinHarness(t, { [name]: { atTarget: true, openPrs: 1 } });
    interceptGh(h, command, action);
    const result = h.run();
    assert.notEqual(result.status, 0);
    assert.ok(!repinEventLog(h).some((event) => event.startsWith("close ")));
  });
}

for (const state of ["open", "closed"]) {
  test("unrelated " + state + " pull requests do not suppress a new repin offer", (t) => {
    const h = consumerRepinHarness(t, { [name]: { [state + "Prs"]: 1 } });
    const file = state + ".json";
    const [offer] = JSON.parse(read(h, file));
    fs.writeFileSync(prFile(h, file), JSON.stringify(unrelated(offer)));
    const result = h.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repinEventLog(h).filter((event) => event.startsWith("create ")).length, 1);
  });
}

for (const automation of [false, true]) {
  test("repin targets the enrolled base and pins auto-merge to the " +
      (automation ? "recovered" : "pushed") + " commit", (t) => {
    const h = consumerRepinHarness(t, { [name]: { automation } });
    const base = automation ? "master" : "main";
    if (base !== "master") {
      const remote = h.remotePath(name);
      gitRun(remote, "branch", base, "master");
      gitRun(remote, "symbolic-ref", "HEAD", "refs/heads/" + base);
      const policy = path.join(h.root, "unity-enrollment-policy.json");
      const enrollment = JSON.parse(fs.readFileSync(policy, "utf8"));
      enrollment.repositories[0].defaultBranch = base;
      fs.writeFileSync(policy, JSON.stringify(enrollment));
      const identity = JSON.parse(read(h, "identity.json"));
      identity.pullRequest.baseRefName = base;
      fs.writeFileSync(prFile(h, "identity.json"), JSON.stringify(identity));
    }
    const result = h.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(read(h, "last-base"), base);
    assert.equal(read(h, "expected-head"), gitRun(h.remotePath(name), "rev-parse", "refs/heads/" + h.branchName));
    assert.match(read(h, "mutation"), /\$expectedHeadOid: GitObjectID!/);
    assert.match(read(h, "mutation"), /expectedHeadOid: \$expectedHeadOid/);
    const query = read(h, "identity-query");
    for (const field of ["nameWithOwner", "number", "state", "headRefName", "headRefOid",
      "baseRefName", "baseRefOid", "isCrossRepository", "author", "login", "__typename"]) {
      assert.match(query, new RegExp("\\b" + field + "\\b"));
    }
  });
}

for (const [problem, overrides] of Object.entries({
  "wrong URL repository": { url: "https://github.com/Other/" + name + "/pull/900" },
  "wrong URL host": { url: "https://githubXcom/" + repository + "/pull/900" },
  "wrong repository": { nameWithOwner: "Other/" + name },
  "wrong number": { number: 901 },
  "another head": { headRefName: "feature" },
  "another base": { baseRefName: "other" },
  "moved base": { baseRefOid: "b".repeat(40) },
  "missing base commit": { baseRefOid: null },
  "fork": { isCrossRepository: true },
  "closed": { state: "CLOSED" },
  "other author": { author: { login: "other", __typename: "Bot" } },
  "human author": { author: { login: "ambiguous-build-lock-automation", __typename: "User" } },
  "moved head": { headRefOid: "a".repeat(40) }
})) {
  function offerWithMismatch(t) {
    const h = consumerRepinHarness(t, { [name]: {} });
    if (overrides.url) {
      fs.writeFileSync(prFile(h, "url"), overrides.url);
    } else {
      const identity = JSON.parse(read(h, "identity.json"));
      Object.assign(overrides.nameWithOwner ? identity : identity.pullRequest, overrides);
      fs.writeFileSync(prFile(h, "identity.json"), JSON.stringify(identity));
    }
    return h;
  }
  test("a targeted offer fails confirmation on " + problem, (t) => {
    const h = offerWithMismatch(t);
    const result = h.run(repository);
    assert.notEqual(result.status, 0);
    const ref = "refs/heads/" + h.branchName;
    assert.ok(result.stderr.includes(ref));
    assert.ok(result.stderr.includes(gitRun(h.remotePath(name), "rev-parse", ref)));
    const events = repinEventLog(h);
    assert.ok(events.some((event) => event.startsWith("create ")));
    assert.equal(events.some((event) => event.startsWith("prid ")), !overrides.url);
    assert.ok(!events.some((event) => event.startsWith("automerge")));
    assert.doesNotMatch(fs.readFileSync(h.summaryPath, "utf8"), /opened repin|manual merge/);
  });
  test("daily repin reports an unconfirmed offer on " + problem, (t) => {
    const h = offerWithMismatch(t);
    const result = h.run();
    assert.equal(result.status, 0, result.stderr);
    const events = repinEventLog(h);
    assert.ok(events.some((event) => event.startsWith("create ")));
    assert.equal(events.some((event) => event.startsWith("prid ")), !overrides.url);
    assert.ok(!events.some((event) => event.startsWith("automerge ")));
    const summary = fs.readFileSync(h.summaryPath, "utf8");
    assert.match(summary, /repin offer.*is unconfirmed.*auto-merge was not requested/);
    assert.match(result.stderr, /::warning::.*repin offer.*is unconfirmed/);
    assert.doesNotMatch(summary + result.stderr, /is open|opened (the )?repin/);
  });
}

test("an unreadable creation query keeps the daily offer unconfirmed", (t) => {
  const h = consumerRepinHarness(t, { [name]: { automation: true } });
  interceptGh(h, "api graphql", '"$0-fixture" "$@"\nexit 1');
  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!repinEventLog(h).some((event) => event.startsWith("automerge ")));
  const summary = fs.readFileSync(h.summaryPath, "utf8");
  assert.match(summary, /repin offer #900 is unconfirmed/);
  assert.doesNotMatch(summary + result.stderr, /is open|opened (the )?repin/);
});

test("manual review can confirm a PR without an allowed auto-merge method", (t) => {
  const h = consumerRepinHarness(t, { [name]: { noMergeMethods: true } });
  const result = h.run(repository);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(repinEventLog(h).at(-1), "prid Ambiguous-Interactive " + name + " 900");
});

test("the daily run can recover a failed manual offer and request auto-merge once", (t) => {
  const h = consumerRepinHarness(t, { [name]: {} });
  interceptGh(h, "pr create", "exit 1");
  assert.notEqual(h.run(repository).status, 0);
  const ref = "refs/heads/" + h.branchName;
  const tip = gitRun(h.remotePath(name), "rev-parse", ref);
  const shim = path.join(h.root, "shims", "gh");
  fs.renameSync(shim + "-fixture", shim);
  const retry = h.run();
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(gitRun(h.remotePath(name), "rev-parse", ref), tip);
  assert.equal(read(h, "expected-head"), tip);
  assert.equal(repinEventLog(h).filter((event) => event.startsWith("automerge ")).length, 1);
  assert.doesNotMatch(retry.stderr, /unconfirmed/);
});

for (const outcome of ["refusal", "lost receipt", "malformed URL"]) {
  test("report the exact offer after a PR " + outcome, (t) => {
    const h = consumerRepinHarness(t, { [name]: { automation: outcome === "refusal", malformedPrUrl: true } });
    if (outcome !== "malformed URL") {
      interceptGh(h, "pr create", [
        outcome === "lost receipt" ? '  "$0-fixture" "$@"' : "",
        "  echo PRIVATE-DETAIL >&2", "  exit 1"
      ].join("\n"));
    }
    const result = h.run(outcome === "refusal" ? "all" : repository);
    const ref = "refs/heads/" + h.branchName;
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes(ref));
    assert.ok(result.stderr.includes(gitRun(h.remotePath(name), "rev-parse", ref)));
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE-DETAIL|test-consumer-token/);
    assert.ok(!repinEventLog(h).some((event) => /^(automerge|close|prid)/.test(event)));
  });
}

for (const [problem, filter] of Object.entries({
  "wrong number": ".data.enablePullRequestAutoMerge.pullRequest.number = 901",
  "null": "null",
  "incomplete result": "del(.data.enablePullRequestAutoMerge.pullRequest.number)",
  "partial error": '.errors = [{message:"PRIVATE-DETAIL"}]',
  "no result": "empty",
  "multiple results": "., .",
  "failed command": "."
})) {
  test("warn once on an unconfirmed auto-merge receipt with " + problem, (t) => {
    const h = consumerRepinHarness(t, { [name]: {} });
    fs.writeFileSync(prFile(h, "receipt.jq"), filter);
    if (problem === "failed command") {
      interceptGh(h, "api graphql", '"$0-fixture" "$@"\nif [[ "$*" == *enablePullRequestAutoMerge* ]]; then exit 1; fi');
    }
    const result = h.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repinEventLog(h).filter((event) => event.startsWith("automerge ")).length, 1);
    assert.match(result.stderr, /::warning::.*#900.*auto-merge is unconfirmed/);
    assert.match(fs.readFileSync(h.summaryPath, "utf8"), /#900.*auto-merge is unconfirmed/);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE-DETAIL/);
  });
}

for (const [problem, overrides] of Object.entries({
  "inconsistent total": { uses: 1, files: [{ path: ".github/workflows/unity.yml", lines: 1 }] },
  "inconsistent file count": { files: [{ path: ".github/workflows/unity.yml", lines: 1 }] },
  "unexpected companion change": { companions: [{ path: "policy.json", lines: 1 }] },
  "unexpected blob changes": { blobs: [{ path: ".github/workflows/unity.yml" }] },
  "negative line count": { companions: [{ lines: -1 }, { lines: 1 }] },
  "nonnumeric line count": { companions: [{ lines: "0" }] }
})) {
  test("invalid rewrite report prevents closure on " + problem, (t) => {
    const reportOverride = JSON.stringify({
      changed: 0, uses: 0, refs: 0, files: [], companions: [],
      skipped: [], unmatched: [], unmatchedCompanions: [], ...overrides
    });
    const h = consumerRepinHarness(t, { [name]: { atTarget: true, openPrs: 1 }, reportOverride });
    const result = h.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /rewrite/);
    assert.deepEqual(repinEventLog(h), ["clone " + repository]);
  });
}

test("an unwritable auto-merge fallback summary cannot report success", (t) => {
  const h = consumerRepinHarness(t, { [name]: {} });
  const script = fs.readFileSync(path.join(scriptsRoot, "repin-consumer-locks.sh"), "utf8");
  // Invoke the fallback alone. A later successful summary append cannot make
  // up for losing the warning that the offer still needs a manual merge.
  const body = script.slice(script.indexOf("confirm_repin_offer() {"), script.indexOf("close_superseded_offers() {"));
  const result = childProcess.spawnSync("bash", ["-c", body +
    '\nif confirm_repin_offer "$@" ; then exit 0; else exit 1; fi',
    "test", repository, "test", "bad-url", "master", h.branchName, h.releaseSha, h.releaseSha, "confirmed"
  ], { env: { REPIN_REPOSITORY: "all", GITHUB_STEP_SUMMARY: h.root }, encoding: "utf8" });
  assert.match(result.stderr, /auto-merge was not requested/);
  assert.notEqual(result.status, 0);
});
