"use strict";

const test = require("node:test");

const {
  assert,
  childProcess,
  fs,
  path,
  gitRun,
  writeExecutable,
  consumerRepinHarness,
  repinEventLog,
  releaseAuthorizationHarness,
  authorizationBranchOnRemote,
  defaultPublishedReleases,
  diagnosticHarness,
} = require("./workflow-scripts-support.js");


test("consumer repin fails closed when the offer scan page hits its bound", (t) => {
  // The scan proves its list is complete only while the page holds every
  // open pull request. A page at the bound could hide an offer behind the
  // cut, so the run fails closed and closes nothing.
  const openOffers = [];
  for (let index = 0; index < 100; index += 1) {
    openOffers.push({ number: 900 + index, head: `consumer/feature-${index}` });
  }
  openOffers.push({ number: 801, head: "automation/repin-lock-300501e" });
  const harness = consumerRepinHarness(t, {
    "unity-helpers": { atTarget: true, openOffers }
  });

  const result = harness.run();

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /offer list may be truncated/);
  assert.match(result.stderr, /superseded offer review is incomplete/);
  assert.equal(repinEventLog(harness).filter((event) => event.startsWith("close")).length, 0);
});


test("consumer repin fails closed when a superseded offer cannot be closed", (t) => {
  const harness = consumerRepinHarness(t, {
    "unity-helpers": {
      atTarget: true,
      openOffers: [{ number: 801, head: "automation/repin-lock-300501e" }],
      failClose: true
    }
  });

  const result = harness.run();

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /::warning::.*close of repin offer #801 is unconfirmed/);
  assert.match(result.stderr, /superseded offer review is incomplete/);
  const summary = fs.readFileSync(harness.summaryPath, "utf8");
  assert.match(summary, /close of repin offer #801 is unconfirmed/);
  assert.match(summary, /\| `Ambiguous-Interactive\/unity-helpers` \| failed; see the job log \|/);
});


test("release authorization discovery never re-offers a superseded release", (t) => {
  // v1.14.0 is the newest published release and is authorized. v1.12.1 was
  // superseded before its authorization merged and must never be offered.
  const harness = releaseAuthorizationHarness(t, {
    publishedReleases: [
      { tag_name: "v1.12.1", draft: false, prerelease: false },
      { tag_name: "v1.15.0-rc1", draft: false, prerelease: true },
      { tag_name: "v1.16.0", draft: true, prerelease: false },
      { tag_name: "v1.14.0", draft: false, prerelease: false }
    ],
    authorizedTags: ["v1.14.0"]
  });

  const result = harness.run();

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Release 1\.14\.0 \([a-f0-9]{40}\) is already authorized\./);
  assert.doesNotMatch(fs.readFileSync(harness.events, "utf8"), /--method POST/);
  assert.doesNotMatch(fs.readFileSync(harness.events, "utf8"), /gh workflow run/);
  assert.equal(authorizationBranchOnRemote(harness, "release-authorization/v1.12.1"), "");
  assert.equal(authorizationBranchOnRemote(harness, "release-authorization/v1.14.0"), "");
});


test("release authorization offers only the newest unauthorized release", (t) => {
  const harness = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(),
    authorizedTags: ["v1.14.0"]
  });

  // Only stable tags count. A different ref must not mask a release tag.
  gitRun(harness.work, "tag", "v1.14.1-rc.1", harness.shasByTag.get("v1.14.0"));
  // Neither a lower alias nor a tag on an unrelated commit changes the target.
  gitRun(harness.work, "tag", "v1.13.5", harness.shasByTag.get("v1.15.0"));
  gitRun(harness.work, "tag", "v1.099.0", harness.shasByTag.get("v1.12.1"));
  gitRun(harness.work, "push", "origin", "refs/tags/v1.13.5", "refs/tags/v1.099.0");
  gitRun(harness.work, "update-ref", "refs/v1.15.0", harness.shasByTag.get("v1.12.1"));
  const result = harness.run();

  assert.equal(result.status, 0, result.stderr);
  const events = fs.readFileSync(harness.events, "utf8");
  assert.equal(events.match(/--method POST/g)?.length, 1);
  assert.match(events, /--method POST --include --input -\ngh workflow run/);
  assert.doesNotMatch(events, /gh pr |--undo/);
  assert.equal(JSON.parse(fs.readFileSync(harness.created)).draft, true);
  const request = JSON.parse(fs.readFileSync(path.join(harness.root, "pr-state", "request.json")));
  assert.match(request.body, /mark .*ready/i);
  assert.doesNotMatch(result.stdout + result.stderr + events, /PRIVATE-API-DETAIL|test-release-token/);
  const releaseSha = harness.shasByTag.get("v1.15.0");
  const pushed = gitRun(
    harness.work,
    "show",
    "refs/remotes/origin/release-authorization/v1.15.0:unity-enrollment-policy.json"
  );
  const pushedPolicy = JSON.parse(pushed);
  assert.ok(pushedPolicy.approvedLockShas.includes(releaseSha));
  assert.ok(pushedPolicy.approvedReturnShas.includes(releaseSha));
  assert.deepEqual(pushedPolicy.approvedDarwinReturnShas, []);
  const offer = "refs/remotes/origin/release-authorization/v1.15.0";
  assert.deepEqual(gitRun(harness.work, "diff", "--name-only", "origin/main", offer).split("\n"), [
    "docs/operations-facts.json", "unity-enrollment-policy.json"
  ]);
  assert.deepEqual(JSON.parse(gitRun(harness.work, "show", offer + ":docs/operations-facts.json")), {
    publishedRelease: { tag: "v1.15.0", commit: releaseSha },
    stateSchema: 5
  });
  assert.equal(JSON.parse(gitRun(harness.work, "show", "origin/main:docs/operations-facts.json"))
    .publishedRelease.tag, "v1.14.0");
});

test("an untagged lock exception after the current approval stays outside the release decision", (t) => {
  const harness = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(),
    authorizedTags: ["v1.14.0"],
    extraUntaggedLock: true
  });

  const result = harness.run("1.15.0");

  assert.equal(result.status, 0, result.stderr);
  const offer = "origin/release-authorization/v1.15.0";
  const approved = JSON.parse(gitRun(harness.work, "show", offer + ":unity-enrollment-policy.json"));
  assert.deepEqual(approved.approvedLockShas, [
    harness.shasByTag.get("v1.14.0"),
    gitRun(harness.work, "rev-parse", "origin/main^"),
    harness.shasByTag.get("v1.15.0")
  ]);
  assert.deepEqual(approved.approvedReturnShas, [
    harness.shasByTag.get("v1.14.0"), harness.shasByTag.get("v1.15.0")
  ]);
});

test("a newer stable tag on an earlier approved SHA prevents a downgrade", (t) => {
  const harness = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(),
    authorizedTags: ["v1.12.1", "v1.14.0"]
  });
  gitRun(harness.work, "-c", "user.name=seed", "-c", "user.email=seed@example.com",
    "tag", "-a", "v1.16.0", "-m", "newer approval", harness.shasByTag.get("v1.12.1"));

  const result = harness.run();

  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /operations-facts\.json/);
  assert.equal(authorizationBranchOnRemote(harness, "release-authorization/v1.15.0"), "");
  assert.doesNotMatch(fs.readFileSync(harness.events, "utf8"), /--method POST|gh workflow run/);
});

for (const version of ["", "1.15.0"]) {
  for (const [alias, target] of [
    ["v1.16.0", "v1.15.0"],
    ["v1.016.0", "v1.12.1"],
    ["v1.015.0", "v1.15.0"]
  ]) {
    test(`${version || "discovery"} rejects alias ${alias} on ${target} before offering a repin`, (t) => {
      const harness = releaseAuthorizationHarness(t, {
        publishedReleases: defaultPublishedReleases(),
        authorizedTags: ["v1.12.1", "v1.14.0"]
      });
      gitRun(harness.work, "-c", "user.name=seed", "-c", "user.email=seed@example.com",
        "tag", "-a", alias, "-m", "second name", harness.shasByTag.get(target));
      gitRun(harness.work, "push", "origin", "refs/tags/" + alias);

      const result = harness.run(version);

      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, /operations-facts\.json/);
      assert.doesNotMatch(fs.readFileSync(harness.events, "utf8"), /--method POST|gh workflow run/);
      assert.equal(authorizationBranchOnRemote(harness, "release-authorization/v1.15.0"), "");
    });
  }
}

for (const version of ["", "1.15.0"]) {
  test(`${version || "discovery"} refuses a release tag moved to another commit after checkout`, (t) => {
    const harness = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(),
      authorizedTags: ["v1.14.0"]
    });
    gitRun(harness.remotePath, "tag", "-f", "v1.15.0", harness.shasByTag.get("v1.12.1"));

    const result = harness.run(version);

    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /release tag v1\.15\.0 changed commits/);
    assert.doesNotMatch(fs.readFileSync(harness.events, "utf8"), /--method POST|gh workflow run/);
    assert.equal(authorizationBranchOnRemote(harness, "release-authorization/v1.15.0"), "");
    assert.equal(gitRun(harness.work, "status", "--porcelain"), "");
  });

  test(`${version || "discovery"} accepts a new release tag and an updated major alias`, (t) => {
    const harness = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(),
      authorizedTags: ["v1.14.0"]
    });
    const releaseSha = harness.shasByTag.get("v1.15.0");
    assert.notEqual(gitRun(harness.work, "rev-parse", "HEAD"), releaseSha);
    gitRun(harness.work, "checkout", "--detach", "HEAD");
    gitRun(harness.work, "tag", "-d", "v1.15.0");
    gitRun(harness.work, "tag", "v1", harness.shasByTag.get("v1.14.0"));
    gitRun(harness.remotePath, "tag", "v1", releaseSha);

    const result = harness.run(version);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(gitRun(harness.work, "rev-parse", "refs/tags/v1^{commit}"), releaseSha);
    const facts = gitRun(harness.work, "show", "origin/release-authorization/v1.15.0:docs/operations-facts.json");
    assert.deepEqual(JSON.parse(facts).publishedRelease, { tag: "v1.15.0", commit: releaseSha });
  });

  test(`${version || "discovery"} refuses a locally cached release tag removed upstream`, (t) => {
    const harness = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(),
      authorizedTags: ["v1.12.1", "v1.14.0"]
    });
    gitRun(harness.remotePath, "tag", "-d", "v1.14.0");

    const result = harness.run(version);

    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /recorded release tag/);
    assert.doesNotMatch(fs.readFileSync(harness.events, "utf8"), /--method POST|gh workflow run/);
    assert.equal(authorizationBranchOnRemote(harness, "release-authorization/v1.15.0"), "");
    assert.equal(gitRun(harness.work, "rev-parse", "refs/tags/v1.14.0"), harness.shasByTag.get("v1.14.0"));
  });
}

for (const variant of ["older ancestor", "unmerged side", "merged side", "previous release on a side"]) {
  test("release retry requires ordered first-parent history even with matching tags: " + variant, (t) => {
    const h = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"]
    });
    const seed = path.join(h.root, "seed");
    let main = gitRun(seed, "rev-parse", "HEAD");
    let candidate = h.shasByTag.get("v1.12.1");
    if (variant === "previous release on a side") {
      // The candidate is on main. The approval is reachable only through the second parent.
      main = gitRun(seed, "commit-tree", "HEAD^{tree}", "-p", "v1.12.1", "-p", main, "-m", "Merge policy");
      candidate = main;
    } else if (variant !== "older ancestor") {
      candidate = gitRun(seed, "commit-tree", "v1.15.0^{tree}", "-p", "v1.14.0", "-m", "Side release");
      if (variant === "merged side") {
        main = gitRun(seed, "commit-tree", "HEAD^{tree}", "-p", main, "-p", candidate, "-m", "Merge side");
      }
    }
    gitRun(seed, "push", "origin", main + ":refs/heads/main", "+" + candidate + ":refs/tags/v1.15.0");
    gitRun(h.work, "fetch", "origin", "main", "+refs/tags/v1.15.0:refs/tags/v1.15.0");
    gitRun(h.work, "checkout", "--detach", "origin/main");
    assert.equal(gitRun(h.work, "rev-parse", "refs/tags/v1.15.0"), candidate);

    const result = h.run();

    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /first-parent history of main/);
    assert.doesNotMatch(fs.readFileSync(h.events, "utf8"), /--method POST|gh workflow run/);
    assert.equal(authorizationBranchOnRemote(h, "release-authorization/v1.15.0"), "");
    assert.equal(gitRun(h.work, "status", "--porcelain"), "");
  });
}

test("a fresh publication must match the workflow commit even if the local and remote tags agree", (t) => {
  const harness = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(),
    authorizedTags: ["v1.14.0"]
  });
  const head = gitRun(harness.work, "rev-parse", "HEAD");
  assert.notEqual(head, harness.shasByTag.get("v1.15.0"));

  const result = harness.run("1.15.0", head);

  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /does not match the publishing workflow commit/);
  assert.doesNotMatch(fs.readFileSync(harness.events, "utf8"), /--method POST|gh workflow run/);
  assert.equal(authorizationBranchOnRemote(harness, "release-authorization/v1.15.0"), "");
});

test("a fresh publication can authorize the workflow commit", (t) => {
  const harness = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(),
    authorizedTags: ["v1.14.0"]
  });
  const head = gitRun(harness.work, "rev-parse", "HEAD");
  // An annotated and a lightweight tag can identify the same commit.
  gitRun(harness.work, "-c", "user.name=seed", "-c", "user.email=seed@example.com",
    "tag", "-fa", "v1.15.0", "-m", "release", head);
  gitRun(harness.remotePath, "tag", "-f", "v1.15.0", head);

  const result = harness.run("1.15.0", head);

  assert.equal(result.status, 0, result.stderr);
  const facts = gitRun(harness.work, "show", "origin/release-authorization/v1.15.0:docs/operations-facts.json");
  assert.deepEqual(JSON.parse(facts).publishedRelease, { tag: "v1.15.0", commit: head });
});

test("the tag inventory preserves local tags even with automatic pruning configured", (t) => {
  const harness = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(),
    authorizedTags: ["v1.14.0"]
  });
  gitRun(harness.work, "config", "fetch.prune", "true");
  gitRun(harness.work, "config", "fetch.pruneTags", "true");
  gitRun(harness.work, "tag", "v-local", harness.shasByTag.get("v1.12.1"));

  const result = harness.run();

  assert.equal(result.status, 0, result.stderr);
  assert.equal(gitRun(harness.work, "rev-parse", "refs/tags/v-local"), harness.shasByTag.get("v1.12.1"));
});

test("the tag inventory includes aliases created on the remote after checkout", (t) => {
  const harness = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(),
    authorizedTags: ["v1.12.1", "v1.14.0"]
  });
  gitRun(harness.work, "config", "remote.origin.tagOpt", "--no-tags");
  gitRun(harness.remotePath, "tag", "v1.17.0", harness.shasByTag.get("v1.15.0"));

  const result = harness.run();

  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /operations-facts\.json/);
  assert.equal(authorizationBranchOnRemote(harness, "release-authorization/v1.15.0"), "");
});

for (const authorized of [false, true]) {
  for (const kind of ["tree", "annotated blob", "nested tag"]) {
    test(`a stable tag blocks authorization for object type ${kind} (already approved: ${authorized})`, (t) => {
      const h = releaseAuthorizationHarness(t, {
        publishedReleases: defaultPublishedReleases(),
        authorizedTags: authorized ? ["v1.14.0", "v1.15.0"] : ["v1.14.0"]
      });
      const annotate = (tag, target) => gitRun(h.remotePath, "-c", "user.name=seed", "-c", "user.email=seed@example.com",
        "tag", "-a", tag, "-m", "fixture", target);
      if (kind === "tree") gitRun(h.remotePath, "tag", "v1.19.2", "HEAD^{tree}");
      if (kind === "annotated blob") annotate("v1.19.2", "HEAD:unity-enrollment-policy.json");
      if (kind === "nested tag") {
        annotate("inner", "HEAD");
        annotate("v1.19.2", "refs/tags/inner");
      }

      const result = h.run();
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, /stable release tag.*commit/i);
      assert.doesNotMatch(result.stdout, /already authorized/);
      assert.doesNotMatch(fs.readFileSync(h.events, "utf8"), /--method POST|gh workflow run/);
      assert.equal(authorizationBranchOnRemote(h, h.pull.head.ref), "");
    });
  }
}

test("an annotated stable tag on a commit can still open a draft", (t) => {
  const h = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"]
  });
  gitRun(h.remotePath, "-c", "user.name=seed", "-c", "user.email=seed@example.com",
    "tag", "-fa", "v1.15.0", "-m", "release", h.shasByTag.get("v1.15.0"));
  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(h.created)).draft, true);
  assert.match(fs.readFileSync(h.events, "utf8"), /gh workflow run/);
});

test("discovered versions must obey the same stable format as explicit versions", (t) => {
  const harness = releaseAuthorizationHarness(t, {
    publishedReleases: [{ tag_name: "v1.015.0", draft: false, prerelease: false }],
    authorizedTags: ["v1.14.0"]
  });
  gitRun(harness.work, "tag", "v1.015.0", harness.shasByTag.get("v1.15.0"));
  gitRun(harness.work, "push", "origin", "refs/tags/v1.015.0");
  for (const version of ["", "1.015.0"]) {
    const result = harness.run(version);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /Expected a stable release version/);
  }
  assert.doesNotMatch(fs.readFileSync(harness.events, "utf8"), /--method POST|gh workflow run/);
  assert.equal(authorizationBranchOnRemote(harness, "release-authorization/v1.015.0"), "");
});

for (const version of ["", "1.14.0"]) {
  for (const missing of ["current facts", "return approval"]) {
    test(`${version || "discovery"} cannot report authorization without ${missing}`, (t) => {
      const harness = releaseAuthorizationHarness(t, {
        publishedReleases: [{ tag_name: "v1.14.0", draft: false, prerelease: false }],
        authorizedTags: ["v1.12.1", "v1.14.0"],
        releaseFactsError: missing === "current facts" ? "tag" : null,
        omitReturnApproval: missing === "return approval"
      });

      const result = harness.run(version);

      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, missing === "current facts" ? /operations-facts\.json/ : /approvedReturnShas/);
      assert.doesNotMatch(result.stdout, /already authorized/);
      assert.doesNotMatch(fs.readFileSync(harness.events, "utf8"), /--method POST|gh workflow run/);
      assert.equal(authorizationBranchOnRemote(harness, "release-authorization/v1.14.0"), "");
    });
  }
}

for (const problem of ["sha", "tag", "missing", "bytes", "downgrade"]) {
  test(`release authorization refuses a bad release record or downgrade (${problem})`, (t) => {
    const harness = releaseAuthorizationHarness(t, {
      publishedReleases: problem === "downgrade"
        ? [{ tag_name: "v1.12.1", draft: false, prerelease: false }]
        : defaultPublishedReleases(),
      authorizedTags: ["v1.14.0"],
      releaseFactsError: problem
    });
    const result = harness.run();
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /operations-facts\.json/);
    assert.doesNotMatch(fs.readFileSync(harness.events, "utf8"), /--method POST|gh workflow run/);
    for (const tag of ["v1.12.1", "v1.15.0"]) {
      assert.equal(authorizationBranchOnRemote(harness, "release-authorization/" + tag), "");
    }
  });
}


test("release authorization fails closed when the newest release tag cannot be examined", (t) => {
  const harness = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(),
    authorizedTags: ["v1.12.1"],
    omitTag: "v1.15.0"
  });

  const result = harness.run();

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Could not verify the published and recorded release tags on origin\. Authorization is unconfirmed\./);
  assert.equal(authorizationBranchOnRemote(harness, "release-authorization/v1.15.0"), "");
});


for (const format of ["duplicate field", "rounded number", "compact", "formatted", "custom whitespace"]) {
  test("release authorization checks a lossless policy round trip: " + format, (t) => {
    const h = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"]
    });
    const file = "unity-enrollment-policy.json";
    const policy = JSON.parse(fs.readFileSync(path.join(h.work, file)));
    policy.note = 'two  spaces and "quoted" text';
    const pretty = JSON.stringify(policy, null, 2) + "\n";
    const text = {
      "duplicate field": pretty.replace("{", `{"approvedDarwinReturnShas":["${"a".repeat(40)}"],`),
      "rounded number": pretty.replace('"schemaVersion": 1', '"schemaVersion": 1.000000000000000001'),
      compact: JSON.stringify(policy),
      formatted: pretty,
      "custom whitespace": "\t" + pretty.replaceAll("\n", "\r\n\t").replace("two", "\\u0074wo")
    }[format];
    fs.writeFileSync(path.join(h.work, file), text);
    gitRun(h.work, "-c", "user.name=seed", "-c", "user.email=seed@example.com", "commit", "-am", "Set policy");
    gitRun(h.work, "push", "origin", "main");
    h.pull.base.sha = gitRun(h.work, "rev-parse", "main");
    fs.writeFileSync(path.join(h.root, "pr-state", "template.json"), JSON.stringify(h.pull));
    const result = h.run();
    if (format === "duplicate field" || format === "rounded number") {
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, /unity-enrollment-policy\.json.*lossless/);
      assert.equal(authorizationBranchOnRemote(h, h.pull.head.ref), "");
      assert.doesNotMatch(fs.readFileSync(h.events, "utf8"), /--method POST|gh workflow run/);
    } else {
      assert.equal(result.status, 0, result.stderr);
      const offered = JSON.parse(gitRun(h.work, "show", "origin/" + h.pull.head.ref + ":" + file));
      for (const key of ["approvedLockShas", "approvedReturnShas"]) policy[key].push(h.shasByTag.get("v1.15.0"));
      assert.deepEqual(offered, policy);
    }
  });
}

// The authorization script reads the reviewed policy and writes the same file
// back, so a byte it cannot decode would be committed as U+FFFD inside a pull
// request a maintainer merges.
test("release authorization refuses a policy it cannot read as UTF-8", (t) => {
  const harness = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(),
    authorizedTags: ["v1.14.0"],
    unreadablePolicy: true
  });

  const result = harness.run();

  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /unity-enrollment-policy\.json is not valid UTF-8/);
  assert.equal(authorizationBranchOnRemote(harness, "release-authorization/v1.15.0"), "");
  assert.doesNotMatch(fs.readFileSync(harness.events, "utf8"), /--method POST/);
  // Read as bytes: the policy still carries its own byte, so any comparison
  // through a lossy decode would see the replacement character instead.
  const policyOnDefaultBranch = childProcess.spawnSync(
    "git",
    ["show", "origin/main:unity-enrollment-policy.json"],
    { cwd: harness.work }
  ).stdout;
  assert.ok(
    policyOnDefaultBranch.includes(Buffer.from([0x89])),
    "the default branch keeps the byte the reviewed policy was seeded with"
  );
  assert.ok(
    !policyOnDefaultBranch.includes(Buffer.from([0xef, 0xbf, 0xbd])),
    "the default branch never receives a U+FFFD the reviewed policy never had"
  );
});


// The script checks out the offer branch before it writes, so the working tree
// it starts from and the file it writes can be different files. A check that
// runs only before the checkout reads a policy the rewrite never sees.
test("release authorization re-checks the policy the checkout replaced", (t) => {
  const harness = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(),
    authorizedTags: ["v1.14.0"],
    unreadablePolicyOnOfferCheckout: true
  });

  // The working tree starts readable, so the first check passes.
  assert.doesNotMatch(
    gitRun(harness.work, "show", "HEAD:unity-enrollment-policy.json"),
    /�/,
    "the cloned policy is readable before the script runs"
  );

  const result = harness.run();

  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /unity-enrollment-policy\.json is not valid UTF-8/);
  assert.equal(authorizationBranchOnRemote(harness, "release-authorization/v1.15.0"), "");
  assert.doesNotMatch(fs.readFileSync(harness.events, "utf8"), /--method POST/);
});


for (const stage of ["before checkout", "after checkout"]) {
  for (const file of ["unity-enrollment-policy.json", "docs/operations-facts.json", "docs"]) {
    for (const kind of file === "docs" ? ["symlink"] : ["symlink", "hard link"]) {
      test(`release authorization rejects a ${kind} at ${file} ${stage} without editing its target`, (t) => {
        const h = releaseAuthorizationHarness(t, {
          publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"]
        });
        const original = path.join(h.root, "original");
        const target = file === "docs" ? path.join(original, "operations-facts.json") : original;
        const source = file === "docs" ? "docs/operations-facts.json" : file;
        const bytes = fs.readFileSync(path.join(h.work, source));
        const hook = path.join(h.work, ".git", "hooks", "post-checkout");
        writeExecutable(hook, `#!/bin/sh\nset -eu\nmv "${file}" "${original}"\nln ${kind === "symlink" ? "-s " : ""}"${original}" "${file}"\n`);
        if (stage === "before checkout") {
          childProcess.execFileSync(hook, { cwd: h.work });
          fs.unlinkSync(hook);
        }
        const result = h.run();
        assert.deepEqual(fs.readFileSync(target), bytes);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /regular file|link|directory/);
        assert.equal(authorizationBranchOnRemote(h, h.pull.head.ref), "");
        const events = fs.readFileSync(h.events, "utf8");
        if (stage === "before checkout") assert.equal(events, "");
        assert.doesNotMatch(events, /--method POST|gh workflow run/);
      });
    }
  }
}

test("release authorization never re-offers a declined release", (t) => {
  const harness = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(),
    authorizedTags: ["v1.14.0"],
    declinedPrs: true
  });

  const result = harness.run();

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /closed without merging/);
  assert.doesNotMatch(fs.readFileSync(harness.events, "utf8"), /--method POST/);
  assert.equal(authorizationBranchOnRemote(harness, "release-authorization/v1.15.0"), "");
});


for (const variant of ["checked-out offer", "uncommitted approval", "advanced main"]) {
  test("release authorization refuses a retry from " + variant, (t) => {
    const h = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"]
    });
    const ref = "refs/heads/release-authorization/v1.15.0";
    const initial = h.run();
    assert.equal(initial.status, 0, initial.stderr);
    const offer = gitRun(h.remotePath, "rev-parse", ref);
    if (variant !== "checked-out offer") gitRun(h.work, "checkout", "main");
    if (variant === "uncommitted approval") {
      gitRun(h.work, "checkout", offer, "--", "unity-enrollment-policy.json", "docs/operations-facts.json");
    }
    if (variant === "advanced main") {
      const seed = path.join(h.root, "seed");
      gitRun(seed, "commit", "--allow-empty", "-m", "Advance main after checkout");
      gitRun(seed, "push", "-q", "origin", "main");
    }
    fs.writeFileSync(h.events, "");
    const retry = h.run();
    assert.notEqual(retry.status, 0, retry.stdout);
    assert.match(retry.stderr, /main/);
    assert.doesNotMatch(retry.stdout, /already authorized/);
    assert.doesNotMatch(fs.readFileSync(h.events, "utf8"), /--method POST|gh workflow run/);
    assert.equal(gitRun(h.remotePath, "rev-parse", ref), offer);
  });
}

for (const stage of ["commit", "push", "PR creation"]) {
  test("release authorization stops if main changes during " + stage, (t) => {
    const h = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"],
      advanceMainOnCreate: stage === "PR creation"
    });
    const seed = path.join(h.root, "seed");
    gitRun(seed, "commit", "--allow-empty", "-m", "Advance main");
    gitRun(seed, "push", "-q", "origin", "HEAD:refs/heads/advanced-main");
    if (stage === "commit" || stage === "push") {
      const hook = stage === "commit" ? path.join(h.work, ".git", "hooks", "post-commit")
        : path.join(h.remotePath, "hooks", "post-receive");
      writeExecutable(hook, '#!/bin/sh\ngit --git-dir="' + h.remotePath +
        '" update-ref refs/heads/main refs/heads/advanced-main\n');
    }
    const result = h.run();
    assert.equal(gitRun(h.remotePath, "rev-parse", "refs/heads/main"), gitRun(seed, "rev-parse", "HEAD"));
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /main/);
    const events = fs.readFileSync(h.events, "utf8");
    const created = stage === "PR creation";
    assert.equal(events.includes("--method POST"), created);
    if (created) assert.equal(JSON.parse(fs.readFileSync(h.created)).draft, true);
    assert.doesNotMatch(events, /gh pr ready/);
    assert.doesNotMatch(events, /gh workflow run/);
    const remote = authorizationBranchOnRemote(h, "release-authorization/v1.15.0");
    assert.equal(Boolean(remote), stage !== "commit");
  });
}

function assertOfferRecovery(h, result, sha) {
  assert.notEqual(result.status, 0, result.stdout);
  assert.ok(result.stderr.includes(h.pull.head.ref));
  assert.ok(result.stderr.includes(sha));
  assert.match(result.stderr, /owner/);
  assert.match(result.stderr, /draft/);
  assert.match(result.stderr, /retry/i);
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE-API-DETAIL|test-release-token/);
}

for (const [problem, options] of [
  ["foreign receipt", { pullResponse: '.html_url = "https://github.com/another/repo/pull/123"' }],
  ["missing receipt", { pullResponse: "empty" }],
  ["wrong number", { pullResponse: ".number = 124" }],
  ["wrong URL", { pullResponse: '.html_url += "4"' }],
  ["fork", { pullResponse: '.head.repo.full_name = "other/repo"' }],
  ["wrong base", { pullResponse: '.base.ref = "develop"' }],
  ["wrong branch", { pullResponse: '.head.ref = "other"' }],
  ["stale base", { pullResponse: ".base.sha = .head.sha" }],
  ["stale tip", { pullResponse: ".head.sha = .base.sha" }],
  ["another author", { pullResponse: ".user.id = 55" }],
  ["closed PR", { pullResponse: '.state = "closed"' }],
  ["already ready", { pullResponse: ".draft = false" }],
  ["ambiguous read", { pullResponse: "., ." }],
  ["failed exit with a receipt", { prCreateStatus: "ambiguous" }],
  ["lost response and stale empty listing", { prCreateStatus: "lost" }]
]) {
  test("release authorization keeps an unverified draft untouched on " + problem, (t) => {
    const h = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"], ...options
    });
    fs.writeFileSync(h.list, "[]");
    const result = h.run();
    assertOfferRecovery(h, result, gitRun(h.work, "rev-parse", "HEAD"));
    assert.equal(JSON.parse(fs.readFileSync(h.created)).draft, true);
    assert.doesNotMatch(fs.readFileSync(h.events, "utf8"), /gh pr ready|gh pr close|gh workflow run/);
    assert.notEqual(authorizationBranchOnRemote(h, "release-authorization/v1.15.0"), "");
  });
}

for (const [status, response] of [
  ["500", "."], ["422", "."], ["409", "."], ["403", "empty"], ["401", "{}"], ["403", ".status = [403]"]
]) {
  test(`release authorization preserves the branch on uncertain HTTP ${status} creation (${response})`, (t) => {
    const h = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"],
      prCreateStatus: status, pullResponse: response
    });
    const result = h.run();
    assertOfferRecovery(h, result, gitRun(h.work, "rev-parse", "HEAD"));
    assert.match(result.stderr, /Cannot verify/);
    assert.notEqual(authorizationBranchOnRemote(h, h.pull.head.ref), "");
    assert.doesNotMatch(fs.readFileSync(h.events, "utf8"), /gh workflow run/);
  });
}

for (const status of ["401", "403"]) {
  for (const scenario of ["no PR", "visible draft", "stale empty listing"]) {
    test(`HTTP ${status} preserves the exact offer with ${scenario} and never attempts deletion`, (t) => {
      const h = releaseAuthorizationHarness(t, {
        publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"],
        prCreateStatus: status, competingDraft: scenario !== "no PR"
      });
      if (scenario === "stale empty listing") fs.writeFileSync(h.list, "[]");
      writeExecutable(path.join(h.root, "shims", "git"), [
        "#!/usr/bin/env bash", 'export PATH="${PATH#*:}"',
        'if [[ "$1" == push ]]; then printf "git %s\\n" "$*" >> "$TEST_EVENTS"; fi',
        'exec git "$@"'
      ].join("\n"));

      const result = h.run();
      const sha = gitRun(h.work, "rev-parse", "HEAD");
      const ref = "refs/heads/" + h.pull.head.ref;
      const events = fs.readFileSync(h.events, "utf8");
      assert.equal(events.match(/^git push /gm)?.length, 1, events);
      assert.ok(events.includes(`--force-with-lease=${ref}: origin ${sha}:${ref}`));
      assert.equal(authorizationBranchOnRemote(h, ref), `${sha}\t${ref}`);
      assert.equal(events.match(/--method GET/g)?.length, 1);
      assert.doesNotMatch(events, /gh workflow run/);
      assertOfferRecovery(h, result, sha);
      assert.match(result.stderr, /refused the authorization draft/);
      if (scenario !== "no PR") {
        assert.equal(JSON.parse(fs.readFileSync(h.created)).head.sha, sha);
        return;
      }

      gitRun(h.work, "checkout", "main");
      fs.writeFileSync(h.events, "");
      const retry = h.run("", "", "201");
      assert.equal(retry.status, 0, retry.stderr);
      assert.equal(JSON.parse(fs.readFileSync(h.created)).head.sha, sha);
      const retryEvents = fs.readFileSync(h.events, "utf8");
      assert.doesNotMatch(retryEvents, /git push/);
      assert.match(retryEvents, /--method POST/);
      assert.match(retryEvents, /gh workflow run/);
    });
  }
}

for (const alias of ["v1", "v1.19.0-rc.1"]) {
  test("a change to " + alias + " does not prevent CI on the verified draft", (t) => {
    const h = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"], moveTagOnCreate: alias
    });
    gitRun(h.remotePath, "tag", alias, h.shasByTag.get("v1.15.0"));
    const result = h.run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(fs.readFileSync(h.events, "utf8"), /gh workflow run/);
  });
}

for (const status of ["empty", "failed"]) {
  test("a stable tag read that is " + status + " after creation stops CI", (t) => {
    const h = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"]
    });
    // Remove the shim directory before running Git. An error can follow valid output.
    writeExecutable(path.join(h.root, "shims", "git"), [
      "#!/usr/bin/env bash", 'export PATH="${PATH#*:}"',
      'if [[ "$1" == ls-remote && "$*" == *refs/tags/* && -f "$TEST_PR_STATE/created.json" ]]; then',
      status === "empty" ? "  exit 0" : '  git "$@"; exit 1',
      'fi', 'exec git "$@"'
    ].join("\n"));
    const result = h.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /stable release tags/);
    assert.equal(JSON.parse(fs.readFileSync(h.created)).draft, true);
    assert.doesNotMatch(fs.readFileSync(h.events, "utf8"), /gh workflow run/);
  });
}

for (const change of ["new candidate alias", "new baseline alias", "moved alias", "deleted tag"]) {
  test("a stable tag inventory change during draft creation stops CI: " + change, (t) => {
    const h = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"],
      ...(change === "deleted tag" ? { deleteTagOnCreate: "v1.12.1" } : { tagObjectOnCreate: "v1.19.0" })
    });
    if (change === "moved alias") gitRun(h.remotePath, "tag", "v1.19.0", h.shasByTag.get("v1.12.1"));
    gitRun(h.remotePath, "tag", "replacement", h.shasByTag.get(change === "new baseline alias" ? "v1.14.0" : "v1.15.0"));
    const result = h.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /tag/);
    assert.equal(JSON.parse(fs.readFileSync(h.created)).draft, true);
    assert.doesNotMatch(fs.readFileSync(h.events, "utf8"), /gh workflow run/);
  });
}

test("a missing writer prevents the offer push", (t) => {
  const h = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"], missingWriter: true
  });
  const result = h.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /RELEASE_AUTHORIZATION/);
  assert.equal(authorizationBranchOnRemote(h, h.pull.head.ref), "");
  assert.doesNotMatch(fs.readFileSync(h.events, "utf8"), /--method POST/);
});

for (const tag of ["v1.14.0", "v1.15.0"]) {
  for (const change of ["moveTagOnCreate", "deleteTagOnCreate", "tagObjectOnCreate"]) {
    test(`a changed tag stops CI for the draft (${tag} ${change})`, (t) => {
      const h = releaseAuthorizationHarness(t, {
        publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"], [change]: tag
      });
      if (change === "tagObjectOnCreate") {
        // Both tag objects resolve to the same commit.
        for (const name of [tag, "replacement"]) {
          gitRun(h.remotePath, "-c", "user.name=seed", "-c", "user.email=seed@example.com",
            "tag", "-fa", name, "-m", name, h.shasByTag.get(tag));
        }
      }
      const result = h.run();
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /tag/);
      assert.equal(JSON.parse(fs.readFileSync(h.created)).draft, true);
      assert.doesNotMatch(fs.readFileSync(h.events, "utf8"), /gh workflow run|gh pr /);
    });
  }
}

for (const [problem, entries] of [
  ["missing fields", () => [{}]],
  ["foreign decline", (p) => [{ ...p, state: "closed", head: { ...p.head, repo: { full_name: "other/repo" } } }]],
  ["missing merge state", (p) => [{ ...p, state: "closed", merged_at: undefined }]],
  ["contradictory merge state", (p) => [{ ...p, state: "closed", merged: true }]],
  ["other author", (p) => [{ ...p, state: "closed", user: { ...p.user, id: 1 } }]],
  ["another base", (p) => [{ ...p, state: "closed", base: { ...p.base, ref: "other" } }]],
  ["invalid draft", (p) => [{ ...p, draft: "false" }]],
  ["two ready offers", (p) => Array(2).fill({ ...p, draft: false })],
  ["truncated listing", (p) => Array(100).fill(p)]
]) {
  test("release authorization refuses ambiguous discovery with " + problem, (t) => {
    const h = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"]
    });
    fs.writeFileSync(h.list, JSON.stringify(entries(h.pull)));
    const result = h.run();
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /closed without merging|already open/);
    assert.equal(authorizationBranchOnRemote(h, h.pull.head.ref), "");
    assert.doesNotMatch(fs.readFileSync(h.events, "utf8"), /--method POST|gh workflow run/);
  });
}

for (const problem of ["mode", "clean filter", "extra staged file"]) {
  test("release authorization verifies committed bytes and modes before push: " + problem, (t) => {
    const h = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"]
    });
    const hooks = path.join(h.work, ".git", "hooks");
    if (problem === "mode") {
      gitRun(h.work, "config", "core.fileMode", "true");
      writeExecutable(path.join(hooks, "post-checkout"), "#!/bin/sh\nchmod +x docs/operations-facts.json\n");
    } else if (problem === "clean filter") {
      gitRun(h.work, "config", "filter.change.clean", "sed 's/v1.15.0/v1.16.0/g'");
      fs.writeFileSync(path.join(h.work, ".git", "info", "attributes"), "docs/operations-facts.json filter=change\n");
    } else {
      writeExecutable(path.join(hooks, "pre-commit"), "#!/bin/sh\necho extra > extra.txt\ngit add extra.txt\n");
    }
    const result = h.run();
    assert.notEqual(result.status, 0, result.stdout);
    assert.equal(authorizationBranchOnRemote(h, h.pull.head.ref), "");
    assert.doesNotMatch(fs.readFileSync(h.events, "utf8"), /--method POST|gh workflow run/);
  });
}

for (const variant of ["draft", "ready", "stale base", "stale tip", "advanced main", "wrong mode"]) {
  test("a release retry verifies the existing PR without changing it: " + variant, (t) => {
    const h = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"]
    });
    const initial = h.run();
    assert.equal(initial.status, 0, initial.stderr);
    gitRun(h.work, "checkout", "main");
    const pr = JSON.parse(fs.readFileSync(h.created));
    if (variant === "wrong mode") {
      gitRun(h.work, "checkout", pr.head.ref);
      fs.chmodSync(path.join(h.work, "unity-enrollment-policy.json"), 0o755);
      gitRun(h.work, "update-index", "--chmod=+x", "unity-enrollment-policy.json");
      gitRun(h.work, "commit", "--amend", "--no-edit");
      gitRun(h.work, "push", "--force", "origin", pr.head.ref);
      pr.head.sha = gitRun(h.work, "rev-parse", "HEAD");
      gitRun(h.work, "checkout", "main");
    }
    const original = pr.head.sha;
    if (variant === "ready") pr.draft = false;
    if (variant === "stale base") pr.base.sha = pr.head.sha;
    if (variant === "stale tip") pr.head.sha = pr.base.sha;
    if (variant === "advanced main") {
      gitRun(h.work, "commit", "--allow-empty", "-m", "Later change");
      gitRun(h.work, "push", "origin", "main");
      pr.base.sha = gitRun(h.work, "rev-parse", "HEAD");
    }
    fs.writeFileSync(h.created, JSON.stringify(pr));
    fs.writeFileSync(h.events, "");
    const result = h.run();
    if (variant === "draft" || variant === "ready") {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /already open/);
    } else {
      assert.notEqual(result.status, 0);
    }
    assert.equal(gitRun(h.remotePath, "rev-parse", "refs/heads/" + h.pull.head.ref), original);
    assert.equal(gitRun(h.work, "symbolic-ref", "--short", "HEAD"), "main");
    assert.doesNotMatch(fs.readFileSync(h.events, "utf8"), /--method POST|gh pr |gh workflow run/);
  });
}

for (const variant of ["older tip", "unexpected commit", "extra parent commit"]) {
  test(`release authorization preserves an existing branch with an ${variant}`, (t) => {
    const h = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(),
      authorizedTags: ["v1.14.0"]
    });
    const branch = "release-authorization/v1.15.0";
    const ref = `refs/heads/${branch}`;
    let tip = h.shasByTag.get("v1.14.0");
    if (variant !== "older tip") {
      const seed = path.join(h.root, "seed");
      if (variant === "extra parent commit") {
        const first = h.run();
        assert.equal(first.status, 0, first.stderr);
        fs.unlinkSync(h.created);
        gitRun(h.work, "checkout", "main");
        gitRun(seed, "fetch", "origin", ref);
        gitRun(seed, "checkout", "--detach", "FETCH_HEAD");
      }
      gitRun(seed, "commit", "--allow-empty", "-m", "Different work");
      tip = gitRun(seed, "rev-parse", "HEAD");
      gitRun(seed, "push", "origin", `HEAD:${ref}`);
    } else {
      gitRun(h.work, "push", "origin", `${tip}:${ref}`);
    }
    fs.writeFileSync(h.events, "");
    const result = h.run();
    assert.equal(gitRun(h.remotePath, "rev-parse", ref), tip);
    assert.notEqual(result.status, 0, result.stdout);
    assert.doesNotMatch(fs.readFileSync(h.events, "utf8"), /--method POST|gh workflow run/);
  });
}

for (const status of ["201", "403"]) {
  test(`release authorization keeps changes during PR creation with HTTP ${status} and stops CI`, (t) => {
    const h = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(),
      authorizedTags: ["v1.14.0"],
      advanceAuthorizationOnCreate: true,
      prCreateStatus: status
    });
    const ref = "refs/heads/release-authorization/v1.15.0";
    const result = h.run();
    assert.notEqual(result.status, 0);
    const events = fs.readFileSync(h.events, "utf8");
    assert.match(events, /--method POST/);
    assert.doesNotMatch(events, /gh workflow run/);
    assert.equal(gitRun(h.work, "log", "-1", "--format=%s"), "New work");
    assert.equal(authorizationBranchOnRemote(h, ref), `${gitRun(h.work, "rev-parse", "HEAD")}\t${ref}`);
    assertOfferRecovery(h, result, gitRun(h.work, "rev-parse", "HEAD^"));
    if (status === "201") assert.match(result.stderr, /Cannot confirm the authorization branch tip/);
  });
}

for (const command of ["mktemp", "cat"]) {
  test(`a draft preparation failure in ${command} stops before the offer push`, (t) => {
    const h = releaseAuthorizationHarness(t, {
      publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"]
    });
    writeExecutable(path.join(h.root, "shims", command),
      '#!/bin/sh\necho preparation-failed >> "$TEST_EVENTS"\nexit 1\n');
    const result = h.run();
    assert.notEqual(result.status, 0);
    const events = fs.readFileSync(h.events, "utf8");
    assert.match(events, /preparation-failed/);
    assert.doesNotMatch(events, /--method POST|gh workflow run/);
    assert.equal(authorizationBranchOnRemote(h, h.pull.head.ref), "");
    assert.doesNotMatch(result.stdout, /Preparing to push|Push acknowledged/);
  });
}

test("a lost push response keeps the branch and reports the exact offer", (t) => {
  const h = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"]
  });
  writeExecutable(path.join(h.root, "shims", "git"), [
    "#!/usr/bin/env bash", 'export PATH="${PATH#*:}"',
    'if [[ "$1" == push ]]; then git "$@"; echo PRIVATE-API-DETAIL >&2; exit 1; fi',
    'exec git "$@"'
  ].join("\n"));
  const result = h.run();
  const sha = gitRun(h.work, "rev-parse", "HEAD");
  assertOfferRecovery(h, result, sha);
  const ref = "refs/heads/" + h.pull.head.ref;
  assert.equal(gitRun(h.remotePath, "rev-parse", ref), sha);
  assert.ok(result.stdout.includes(`Preparing to push ${ref} at ${sha}.`));
  assert.doesNotMatch(result.stdout, /Push acknowledged/);
  assert.doesNotMatch(fs.readFileSync(h.events, "utf8"), /--method POST|gh workflow run/);
});

test("a stale orphan stops the retry before draft preparation or another push", (t) => {
  const h = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(), authorizedTags: ["v1.14.0"], prCreateStatus: "403"
  });
  const ref = "refs/heads/" + h.pull.head.ref;
  const first = h.run();
  const original = gitRun(h.remotePath, "rev-parse", ref);
  assertOfferRecovery(h, first, original);
  gitRun(h.work, "checkout", "main");
  gitRun(h.work, "commit", "--allow-empty", "-m", "Advance main");
  gitRun(h.work, "push", "origin", "main");
  fs.writeFileSync(h.events, "");
  writeExecutable(path.join(h.root, "shims", "mktemp"), '#!/bin/sh\necho mktemp >> "$TEST_EVENTS"\nexit 1\n');
  const retry = h.run();
  assert.notEqual(retry.status, 0);
  assert.match(retry.stderr, /existing branch does not match/);
  assert.doesNotMatch(retry.stdout, /Preparing to push|Push acknowledged/);
  assert.doesNotMatch(fs.readFileSync(h.events, "utf8"), /mktemp|--method POST|gh workflow run/);
  assert.equal(gitRun(h.remotePath, "rev-parse", ref), original);
});

test("release authorization can retry an unchanged orphan without editing or deleting it", (t) => {
  const h = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(),
    authorizedTags: ["v1.14.0"]
  });
  const ref = "refs/heads/release-authorization/v1.15.0";
  const first = h.run();
  assert.equal(first.status, 0, first.stderr);
  const original = gitRun(h.remotePath, "rev-parse", ref);
  assert.ok(first.stdout.includes(`Preparing to push ${ref} at ${original}.\nPush acknowledged for ${ref} at ${original}.`));
  gitRun(h.work, "checkout", "main");
  fs.unlinkSync(h.created);
  fs.writeFileSync(h.events, "");
  const retry = h.run();
  assert.equal(retry.status, 0, retry.stderr);
  assert.doesNotMatch(retry.stdout, /Preparing to push|Push acknowledged/);
  assert.equal(gitRun(h.remotePath, "rev-parse", ref), original);
  assert.match(fs.readFileSync(h.events, "utf8"), /--method POST/);
  gitRun(h.work, "checkout", "main");
  fs.unlinkSync(h.created);
  fs.writeFileSync(h.events, "");
  const failed = h.run("", "", "403");
  assert.match(fs.readFileSync(h.events, "utf8"), /--method POST/);
  assertOfferRecovery(h, failed, original);
  assert.equal(gitRun(h.remotePath, "rev-parse", ref), original);
});


test("release authorization reports an empty release list without offering anything", (t) => {
  const harness = releaseAuthorizationHarness(t, {
    publishedReleases: [],
    authorizedTags: []
  });

  const result = harness.run();

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No published release exists to authorize\./);
  assert.doesNotMatch(fs.readFileSync(harness.events, "utf8"), /--method POST/);
});


test("release diagnostics report non-conventional subjects since the newest release", (t) => {
  const harness = diagnosticHarness(t, [
    "Land the Darwin trusted return, with its requirement compiled in CI (#240)"
  ]);

  const result = harness.run();

  assert.equal(result.status, 0, result.stderr);
  const summary = fs.readFileSync(harness.summary, "utf8");
  assert.match(summary, /v1\.14\.0/);
  assert.match(summary, /Land the Darwin trusted return, with its requirement compiled in CI \(#240\)/);
  assert.match(result.stderr, /::warning::/);
});


test("release diagnostics report conventional unreleased trains when the caller reports no release", (t) => {
  const harness = diagnosticHarness(t, ["chore: update tools", "docs: record session", "ci: update checks", "test: add coverage"]);
  const result = harness.run();
  assert.equal(result.status, 0, result.stderr);
  const summary = fs.readFileSync(harness.summary, "utf8");
  assert.match(summary, /Unreleased commits after `v1\.14\.0`: 4/);
  assert.match(summary, /chore, ci, docs, test/);
  assert.match(result.stderr, /::warning::.*unreleased commit/);
  assert.doesNotMatch(summary, /without a conventional subject/);
});


test("release diagnostics defer release semantics to the caller for types and breaking notes", (t) => {
  const harness = diagnosticHarness(t, [
    "feat: add capability", "FIX: repair discovery", "perf: reduce startup cost",
    "chore: migrate\n\nBREAKING CHANGE: old configuration is no longer supported",
    'REVERT "feat: add capability"\n\nThis reverts commit abcdef1234567890.'
  ]);
  const result = harness.run();
  assert.equal(result.status, 0, result.stderr);
  const summary = fs.readFileSync(harness.summary, "utf8");
  assert.match(summary, /Unreleased commits after `v1\.14\.0`: 5/);
  assert.match(summary, /semantic-release published no release/);
  assert.doesNotMatch(summary, /No release trigger|will not publish/);
});


test("release diagnostics stay silent when there are no unreleased commits", (t) => {
  const harness = diagnosticHarness(t, []);
  const result = harness.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(harness.summary, "utf8"), "");
  assert.equal(result.stderr, "");
});


test("release diagnostics stay successful when Git or summary writes fail", (t) => {
  const noGit = diagnosticHarness(t, ["chore: update tools"]);
  fs.rmSync(path.join(noGit.root, ".git"), { recursive: true });
  const gitResult = noGit.run();
  assert.equal(gitResult.status, 0, gitResult.stderr);
  assert.match(gitResult.stderr, /::warning::/);
  const noWrite = diagnosticHarness(t, ["chore: update tools"]);
  fs.rmSync(noWrite.summary);
  fs.mkdirSync(noWrite.summary);
  const writeResult = noWrite.run();
  assert.equal(writeResult.status, 0, writeResult.stderr);
  assert.match(writeResult.stderr, /::warning::/);
});


test("release diagnostics degrade to a warning when their inputs are missing", (t) => {
  const noTag = diagnosticHarness(t, ["Land the Darwin trusted return (#240)"], { withTag: false });
  const noTagResult = noTag.run();
  assert.equal(noTagResult.status, 0, noTagResult.stderr);
  assert.match(noTagResult.stderr, /No reachable release tag/);
  assert.equal(fs.readFileSync(noTag.summary, "utf8"), "");

  const noSummary = diagnosticHarness(t, ["Land the Darwin trusted return (#240)"], { withSummary: false });
  const noSummaryResult = noSummary.run();
  assert.equal(noSummaryResult.status, 0, noSummaryResult.stderr);
  assert.match(noSummaryResult.stderr, /GITHUB_STEP_SUMMARY is not set/);
});


// An escaped lone surrogate is valid UTF-8 and valid JSON, so the encoding
// check in this script cannot see it. A JavaScript string holds the code point,
// so this script is measured rather than assumed: the assertion is that the
// escape survives the write-back byte for byte, because a tool that preserved
// it is not a tool that can destroy it. The Go readers refuse the same file,
// and their refusal is covered in Go.
test("release authorization preserves an escaped lone surrogate it can represent", (t) => {
  const harness = releaseAuthorizationHarness(t, {
    publishedReleases: defaultPublishedReleases(),
    authorizedTags: ["v1.14.0"],
    escapedSurrogatePolicy: true
  });

  const result = harness.run();

  // Read as bytes. A lossy write-back would replace the six-byte escape with
  // the three bytes of U+FFFD, and the reviewed policy would then contain a
  // value no release ever wrote.
  const written = gitRun(harness.work, "show", "HEAD:unity-enrollment-policy.json");
  assert.ok(
    Buffer.from(written, "utf8").includes(Buffer.from("\\ud800", "utf8")),
    "the written policy keeps the escape exactly"
  );
  assert.ok(
    !Buffer.from(written, "utf8").includes(Buffer.from("�", "utf8")),
    "the written policy never gains a U+FFFD the repository never had"
  );
  // The authorization decision itself must still be right, so the newest
  // release has to be listed on the branch the script pushed.
  assert.match(result.stdout, /Authorize|v1\.15\.0|already authorized/);
  assert.doesNotMatch(fs.readFileSync(harness.events, "utf8"), /is not valid UTF-8/);
});
