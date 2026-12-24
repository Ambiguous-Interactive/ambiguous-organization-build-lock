const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const repoRoot = path.join(__dirname, "..");
const configPath = path.join(repoRoot, "locks", "wallstop-organization-builds.config.json");
const factsPath = path.join(repoRoot, "docs", "operations-facts.json");
const enrollmentPolicyPath = path.join(repoRoot, "unity-enrollment-policy.json");
const operationsPath = path.join(repoRoot, "docs", "operations-runbook.md");
const historyPath = path.join(repoRoot, "docs", "secure-two-seat-rollout.md");
const activeDocumentation = [
  path.join(repoRoot, "README.md"),
  path.join(repoRoot, "docs", "consumer-enrollment.md"),
  operationsPath,
  path.join(repoRoot, "locks", "README.md")
];
function read(file) {
  return fs.readFileSync(file, "utf8");
}

test("steady-state runbook reports live schema-5 configuration", () => {
  const config = JSON.parse(read(configPath));
  const facts = JSON.parse(read(factsPath));
  const operations = read(operationsPath);

  assert.equal(config.runnerSerialization, true);
  assert.equal(config.resourceLifecycle, true);
  assert.equal(config.accountHealth, true);
  assert.equal(facts.stateSchema, 5);
  assert.match(
    operations,
    new RegExp(`- State schema: \`${facts.stateSchema}\` \\(account health enabled\\)`)
  );
  assert.match(operations, new RegExp(`- Maximum holders: \`${config.maxHolders}\``));
  assert.match(
    operations,
    new RegExp(`- Confirmed-cleanup cooldown: \`${config.releaseCooldownSeconds}\` second(?:s)?`)
  );
  assert.match(operations, /- Runner serialization: `enabled`/);
  assert.match(operations, /- Resource lifecycle: `enabled`/);
});

test("release documentation separates earlier cleanup evidence from session activity", () => {
  for (const source of [operationsPath, path.join(repoRoot, "README.md")]) {
    const guidance = read(source);
    for (const field of ["priorRunnerCleanup", "runId", "runAttempt", "recordedAt", "beforeAdmissionMs", "peer-returned"]) {
      assert.ok(guidance.includes(`\`${field}\``), `${source} must explain ${field}`);
    }
  }
});

test("reaper delivery SLO facts and guidance stay synchronized", () => {
  const facts = JSON.parse(read(factsPath));
  const operations = read(operationsPath);
  const readme = read(path.join(repoRoot, "README.md"));

  assert.deepEqual(facts.reaperDelivery, {
    requestedSchedule: "*/5 * * * *",
    monitorSchedule: "7,17,27,37,47,57 * * * *",
    maximumDeliveryDelaySeconds: 1800,
    maximumRunDurationSeconds: 900
  });
  assert.match(operations, /requested five-minute cron is not a guaranteed delivery cadence/i);
  assert.match(operations, /30-minute delivery threshold/);
  assert.match(operations, /15-minute run-duration threshold/);
  assert.match(operations, /independent `Reaper delivery audit` workflow/);
  assert.match(
    operations,
    /manual dispatch or rerun can reap stale state, but cannot prove\s+scheduled\s+delivery recovered/i
  );
  assert.match(operations, /run IDs, timestamps,\s+reason codes, and commit SHAs only/);
  assert.match(operations, /separate `Recover build lock` workflow/);
  assert.match(operations, /no automatic concurrency\s+cancellation/);
  assert.match(operations, /cannot replace or cancel running or\s+pending recovery/);
  assert.match(readme, /requests reaping every five minutes/i);
  for (const guidance of [operations, readme]) {
    assert.match(guidance, /build-lock-runner-blocked/);
    assert.match(guidance, /central reaper/);
  }
  assert.doesNotMatch(readme, /reaper(?: workflow)? runs every 5 minutes/i);
});

test("incident recovery alert facts and guidance stay synchronized", () => {
  const facts = JSON.parse(read(factsPath));
  const operations = read(operationsPath).replace(/\s+/g, " ");
  const locks = read(path.join(repoRoot, "locks", "README.md")).replace(/\s+/g, " ");

  assert.deepEqual(facts.incidentRecoveryAudit, {
    schedule: "2,12,22,32,42,52 * * * *",
    alertMarker: "build-lock-incident-recovery",
    stateRef: "lock-state",
    recoveryWorkflow: ".github/workflows/recover-build-lock.yml"
  });
  assert.match(operations, /`Build lock incident recovery audit`/);
  assert.match(
    operations,
    new RegExp(`runs at \`${facts.incidentRecoveryAudit.schedule.replace(/\*/g, "\\*")}\``)
  );
  assert.match(operations, /reads committed `lock-state` JSON through the workflow token/);
  assert.match(operations, /exact incident identifier and the declared `recover-incident` inputs/);
  assert.match(operations, /never opens, edits, or closes the alert on unprovable state/);
  assert.match(operations, /leaves any existing alert exactly as it was/);
  assert.match(operations, /omitted incident ID is frozen from the first canonical state read/);
  assert.match(operations, /closes the alert without rewriting it/);
  assert.match(operations, /covers the global account incident only/);
  assert.match(
    locks,
    /Operators do not need to read this branch to recover an incident/,
    "lock state guidance must point operators at the published alert"
  );
});

function stableTags(listing) {
  return listing.split("\n").map((row) => row.split(" "))
    .filter(([tag]) => /^v\d+\.\d+\.\d+$/.test(tag));
}

function newestApprovedRelease(tags, policy) {
  // Use the same tag checks as open-release-authorization-pr.sh.
  // A later alias can change the consumer's version sort.
  let latest;
  for (const [tag, object, peeled, type, peeledType, target, targetType] of tags) {
    const annotated = type === "tag" && targetType === "commit" && peeledType === "commit" && target === peeled;
    assert.ok(type === "commit" || annotated, `${tag} must identify a commit`);
    const commit = annotated ? target : object;
    if (!policy.approvedLockShas.includes(commit)) continue;
    assert.doesNotMatch(tag, /[v.]0[0-9]/, `Approved tag ${tag} contains a leading zero`);
    latest ??= { tag, commit };
  }
  assert.ok(latest, "No stable tag matches an approved lock commit");
  assert.ok(policy.approvedReturnShas.includes(latest.commit), "The newest lock approval needs return approval");
  return latest;
}

const older = "a".repeat(40);
const current = "b".repeat(40);
const unrelated = "c".repeat(40);
const annotation = "d".repeat(40);
function selectRelease(extra, returns = [current]) {
  const tags = stableTags([
    `v1.19.0 ${unrelated}  commit `,
    `v1.18.3 ${annotation} ${current} tag commit ${current} commit`,
    `v1.18.2 ${older}  commit `,
    extra
  ].join("\n"));
  return newestApprovedRelease(tags, { approvedLockShas: [older, current], approvedReturnShas: returns });
}

test("release selection accepts an annotated commit and ignores unrelated aliases and prereleases", () => {
  for (const row of [`v1.019.0 ${unrelated}  commit `, `v1.020.0-rc.1 ${older}  tree `, `v1.5.0 ${older}  commit `]) {
    assert.deepEqual(selectRelease(row), { tag: "v1.18.3", commit: current });
  }
});

for (const alias of ["v02.0.0", "v1.019.0", "v1.18.04", "v1.01.0"]) {
  test(`release selection rejects approved alias ${alias} after the first match`, () => {
    assert.throws(() => selectRelease(`${alias} ${older}  commit `), /leading zero/);
    assert.throws(() => selectRelease(`${alias} ${annotation} ${older} tag commit ${older} commit`), /leading zero/);
  });
}

for (const [kind, object] of [
  ["tree", `${unrelated}  tree `],
  ["annotated blob", `${annotation} ${unrelated} tag blob ${unrelated} blob`],
  ["nested tag", `${annotation} ${unrelated} tag tag ${unrelated} tag`],
  ["recursively peeled tag", `${annotation} ${unrelated} tag commit ${older} tag`],
  ["inconsistent target", `${annotation} ${unrelated} tag commit ${older} commit`]
]) {
  test(`release selection rejects a lower stable tag with target type ${kind}`, () => {
    assert.throws(() => selectRelease(`v1.0.0 ${object}`), /commit/);
  });
}

test("release selection requires return approval for the newest lock approval", () => {
  assert.throws(() => selectRelease("", [older]), /return approval/);
});

test("published release matches the newest approved stable tag", (t) => {
  const required = process.env.REQUIRE_RELEASE_TAGS === "true";
  if (!fs.existsSync(path.join(repoRoot, ".git"))) {
    assert.ok(!required, "Release validation requires a Git checkout with tags");
    return t.skip("A source archive has no Git tag inventory");
  }
  const git = (...args) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
  const tags = stableTags(git("tag", "--list", "--sort=-version:refname",
    "--format=%(refname:strip=2) %(objectname) %(*objectname) %(objecttype) %(*objecttype) %(object) %(type)", "v*"));
  if (!required && !tags.length && git("rev-parse", "--is-shallow-repository") === "true") {
    return t.skip("This shallow checkout has no stable release tags");
  }
  assert.ok(tags.length, "Release validation requires stable tags");
  const latest = newestApprovedRelease(tags, JSON.parse(read(enrollmentPolicyPath)));
  const { publishedRelease } = JSON.parse(read(factsPath));
  assert.equal(publishedRelease.tag, latest.tag);
  assert.equal(publishedRelease.commit, latest.commit);
});

test("steady-state runbook reports the registered release and consumer inventory", () => {
  const facts = JSON.parse(read(factsPath));
  const enrollmentPolicy = JSON.parse(read(enrollmentPolicyPath));
  const operations = read(operationsPath);
  const listedBaseline = [...operations.matchAll(/^- `([^`]+)` <!-- enrollment-baseline -->$/gm)].map(
    (match) => match[1]
  );
  const requiredBaseline = [
    "Ambiguous-Interactive/DoxReloaded",
    "Ambiguous-Interactive/DxAudio",
    "Ambiguous-Interactive/DxMessaging",
    "Ambiguous-Interactive/IshoBoy",
    "Ambiguous-Interactive/qora-redux",
    "Ambiguous-Interactive/unity-builder",
    "Ambiguous-Interactive/unity-helpers"
  ];

  assert.match(facts.publishedRelease.tag, /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  assert.match(facts.publishedRelease.commit, /^[a-f0-9]{40}$/);
  assert.ok(enrollmentPolicy.approvedLockShas.includes(facts.publishedRelease.commit));
  assert.ok(enrollmentPolicy.approvedReturnShas.includes(facts.publishedRelease.commit));
  assert.match(operations, /\[`publishedRelease`\]\(operations-facts\.json\)/);
  assert.match(operations, /Review Darwin return approval separately/);
  assert.doesNotMatch(operations, /Latest authorized release[^\n]*`v\d/);
  assert.deepEqual(listedBaseline.sort(), requiredBaseline.sort());
  const registered = new Set(enrollmentPolicy.repositories.map((entry) => entry.repository));
  for (const repository of requiredBaseline) {
    assert.equal(registered.has(repository), true);
  }
  assert.match(operations, /`unity-enrollment-policy\.json` is the authoritative reviewed/);
  assert.equal(enrollmentPolicy.repositories.find((entry) => entry.repository.endsWith("/unity-builder")).fork, true);
  assert.ok(Array.isArray(enrollmentPolicy.approvedReturnShas));
  assert.ok(enrollmentPolicy.approvedReturnShas.every(
    (sha) => enrollmentPolicy.approvedLockShas.includes(sha)
  ));
  assert.ok(Array.isArray(enrollmentPolicy.approvedDarwinReturnShas));
  assert.ok(enrollmentPolicy.approvedDarwinReturnShas.every(
    (sha) => enrollmentPolicy.approvedReturnShas.includes(sha)
  ));
});

test("continuous enrollment audit facts and guidance stay synchronized", () => {
  const facts = JSON.parse(read(factsPath));
  const operations = read(operationsPath);
  const readme = read(path.join(repoRoot, "README.md"));

  assert.deepEqual(facts.unityEnrollmentAudit, {
    policyPath: "unity-enrollment-policy.json",
    schedule: "23 8 * * *",
    onboardingWorkflow: "Request Unity repository onboarding",
    alertMarker: "unity-enrollment-audit:v1"
  });
  assert.match(operations, /`Organization Unity enrollment audit`/);
  assert.match(operations, /runs daily at `23 8 \* \* \*`/);
  assert.match(operations, /analyzes exact Git\s+objects without executing consumer code/);
  assert.match(operations, /repository, commit, workflow path, job, classification, and stable reason\s+code/);
  assert.match(operations, /complete clean audit/);
  assert.match(operations, /registry exception with repository, path, classification, owner, and RFC3339\s+expiry/);
  assert.match(operations, /`Request Unity repository\s+onboarding` workflow on `main`/);
  assert.match(operations, /reader-App token scope, checkout targets, and exact-head\s+revalidation set from the validated registry/);
  assert.match(operations, /complete source-free JSON audit is retained as a 30-day Actions artifact/);
  assert.match(operations, /deterministic bounded preview, and explicit omitted-row\s+counts/);
  assert.match(readme, /`unity-enrollment-policy\.json`/);
  assert.match(readme, /secretless `Request Unity repository\s+onboarding` workflow on `main`/);
  assert.match(readme, /one\s+deduplicated issue/);
  assert.match(readme, /complete source-free JSON audit for 30 days/);
  assert.match(readme, /deterministic bounded preview with explicit omission counts/);
});

test("steady-state runbook distinguishes required credential scope from the live gap", () => {
  const operations = read(operationsPath);

  assert.match(operations, /The required steady-state boundary is:/);
  assert.match(operations, /### Known live scope gap/);
  assert.match(operations, /2026-07-18[\s\S]*`repository_selection: all`/);
  assert.match(operations, /Issue #51 owns the restriction\s+and live negative probes/);
});

test("active documentation excludes obsolete rollout guidance", () => {
  const obsoleteClaims = [
    /keep `maxHolders: 1`/i,
    /keep `accountHealth: false`/i,
    /five original consumers/i,
    /reader App (?:has|with|using) all-repository access/i,
    /protected `unity-license` environment/i,
    /update the `unity-license` environment secrets/i,
    /live value is\s*`0`/i,
    /live release cooldown (?:is|of) 360 seconds/i
  ];

  for (const file of activeDocumentation) {
    const text = read(file);
    const normalizedText = text.replace(/\s+/g, " ");
    for (const claim of obsoleteClaims) {
      assert.doesNotMatch(
        normalizedText,
        claim,
        `${path.relative(repoRoot, file)} contains obsolete guidance`
      );
    }
  }
});

test("active enrollment guidance uses the central editor action without a helper checkout", () => {
  for (const relativePath of ["consumer-enrollment.md", "operations-runbook.md"]) {
    const text = fs.readFileSync(path.join(repoRoot, "docs", relativePath), "utf8");
    assert.match(text, /`ensure-unity-editor` action/);
    assert.match(text, /`editor-path` output/);
    assert.doesNotMatch(text, /Checkout trusted Unity editor validator/);
    assert.doesNotMatch(text, /set-safe-directory: false/);
  }
  const enrollment = fs.readFileSync(path.join(repoRoot, "docs", "consumer-enrollment.md"), "utf8");
  assert.match(enrollment, /listed in\s+`approvedDarwinReturnShas`/);
});

test("every document that describes the central audits states what a green run means", () => {
  // A central audit keeps its run green when it finds drift. These three
  // documents used to say different things about that, and #325 records the
  // result. `locks/README.md` is not one of them: it describes lock state. Fold
  // whitespace so the assertion does not depend on how the prose wraps.
  const claim = "A green run means the audit read every repository";
  for (const file of [activeDocumentation[0], activeDocumentation[1], operationsPath]) {
    assert.ok(
      read(file).replace(/\s+/g, " ").includes(claim),
      `${path.relative(repoRoot, file)} must state what a green audit run means`
    );
  }
});

test("every document that describes a central monitor states where its conclusion is published", () => {
  // #326: both monitors used to name a known condition in one step-log line and
  // nowhere else. `README.md` and the runbook are the two documents that
  // describe them, so both must carry the rule. Fold whitespace so the
  // assertion does not depend on how the prose wraps.
  const claims = [
    "states its conclusion in the job summary",
    "reaches the annotations tab as one warning"
  ];
  for (const file of [activeDocumentation[0], operationsPath]) {
    const text = read(file).replace(/\s+/g, " ");
    for (const claim of claims) {
      assert.ok(
        text.includes(claim),
        `${path.relative(repoRoot, file)} must state "${claim}"`
      );
    }
  }
});

test("the runbook's monitor habit points forward to the publication rule", () => {
  // #326 superseded the habit without replacing it. A reader who stops at the
  // habit must still be sent to the rule that now publishes the condition.
  assert.ok(
    read(operationsPath).replace(/\s+/g, " ").includes(
      "Both monitors also state the condition in the run itself, as the next paragraph describes."
    ),
    "operations-runbook.md must point forward from the monitor habit to the publication rule"
  );
});

test("rollout history cannot be mistaken for the active runbook", () => {
  const history = read(historyPath);

  assert.match(history, /^# Historical Secure Two-Seat Unity Rollout/m);
  assert.match(history, /> \[!WARNING\][\s\S]*historical record[\s\S]*operations-runbook\.md/i);
});

test("documented remote actions use immutable references or explicit placeholders", () => {
  for (const file of activeDocumentation) {
    const text = read(file);
    for (const match of text.matchAll(/^\s*(?:-\s+)?uses:\s*([^\s#]+)(?:\s+#.*)?$/gm)) {
      const reference = match[1];
      if (reference.startsWith("./")) continue;
      assert.match(
        reference,
        /^[^/@\s]+\/[^/@\s]+(?:\/[^@\s]+)?@(?:[a-f0-9]{40}|[A-Z][A-Z0-9_]*_SHA)$/,
        `${path.relative(repoRoot, file)} must not recommend mutable action reference ${reference}`
      );
    }
  }
});

test("enrollment finding codes stay synchronized with the consumer contract", () => {
  const goSources = ["analyzer.go", "unity_policy.go"].map((file) =>
    read(path.join(repoRoot, "internal", "enrollment", file))
  );
  goSources.push(read(path.join(repoRoot, "cmd", "audit-unity-enrollment", "main.go")));
  goSources.push(read(path.join(repoRoot, "internal", "mergepolicy", "audit.go")));
  const auditCommandSource = goSources.find((source) => source.includes("func run(") && source.includes("validate-policy-only"));
  assert.ok(auditCommandSource, "the audit command source must be part of the finding-code lock");
  const emitted = new Set();
  for (const source of goSources) {
    for (const match of source.matchAll(/\.add\("([a-z0-9-]+)"/g)) {
      emitted.add(match[1]);
    }
    for (const match of source.matchAll(/guardFindingCode\([^)]*"([a-z0-9-]+)"\)/g)) {
      emitted.add(match[1]);
    }
    for (const match of source.matchAll(/return "([a-z0-9-]+)"/g)) {
      emitted.add(match[1]);
    }
    for (const match of source.matchAll(/Code[A-Za-z]+ += "([a-z0-9-]+)"/g)) {
      emitted.add(match[1]);
    }
  }
  for (const match of auditCommandSource.matchAll(/Code:\s*"([a-z0-9-]+)"/g)) {
    emitted.add(match[1]);
  }
  const automationSource = read(path.join(repoRoot, "tools", "workflows", "unity-enrollment-audit.sh"));
  for (const match of automationSource.matchAll(/record_finding\s+(?:"[^"]*"\s+)+"([a-z0-9-]+)"/g)) {
    emitted.add(match[1]);
  }
  const enrollmentDoc = read(path.join(repoRoot, "docs", "consumer-enrollment.md"));
  const section = enrollmentDoc.split(/^## Finding codes$/m)[1].split(/^## /m)[0];
  assert.ok(section, "docs/consumer-enrollment.md must document the finding codes");
  const documented = new Set(
    [...section.matchAll(/^\| `([a-z0-9-]+)` \|/gm)].map((match) => match[1])
  );
  assert.ok(documented.size >= 50, "the finding-code table looks truncated");
  const unmapped = [...emitted].filter((code) => !documented.has(code)).sort();
  assert.deepEqual(
    unmapped,
    [],
    "the analyzer emits reason codes that the consumer contract does not document"
  );
  const stale = [...documented].filter((code) => !emitted.has(code)).sort();
  assert.deepEqual(
    stale,
    [],
    "the consumer contract documents reason codes that the analyzer never emits"
  );
});
