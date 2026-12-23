const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const actionsRoot = path.join(__dirname, "..", ".github", "actions");
const repoRoot = path.join(__dirname, "..");
const distRoot = path.join(repoRoot, ".github", "dist");
const acquireActions = ["acquire-build-lock", "acquire-build-lock-with-cleanup"];
const actionManifests = fs
  .readdirSync(actionsRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => path.join(actionsRoot, entry.name, "action.yml"))
  .concat(acquireActions.map((action) => path.join(actionsRoot, action, "runner", "action.yml")));
const acquireInputKeys = [
  "lock-name",
  "holder-id-suffix",
  "runner-id",
  "github-token",
  "pull-request-number",
  "expected-head-sha",
  "lock-repository",
  "state-branch",
  "timeout-minutes",
  "lease-minutes",
  "poll-seconds",
  "require-resource-lifecycle",
  "minimum-release-cooldown-seconds"
];
const acquireOutputKeys = [
  "acquired",
  "lock-name",
  "holder-id",
  "state-sha",
  "wait-ms",
  "runner-wait-ms",
  "queue-position",
  "attempts",
  "stale-recovered",
  "quarantine-recovered",
  "admission-result",
  "incident-id",
  "resource-health",
  "resource-reason"
];

function readActionManifest(actionName) {
  return fs.readFileSync(path.join(actionsRoot, actionName, "action.yml"), "utf8");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isYamlBlankOrComment(line) {
  return /^[ \t]*(?:#.*)?$/.test(line);
}

function lineIndent(line) {
  return /^ */.exec(line)[0].length;
}

function stripYamlComment(value) {
  let quote = null;

  for (let index = 0; index < value.length; index++) {
    const char = value[index];

    if (quote) {
      if (quote === "\"" && char === "\\") {
        index++;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }

    if (char === "\"" || char === "'") {
      quote = char;
      continue;
    }

    if (char === "#" && (index === 0 || /[ \t]/.test(value[index - 1]))) {
      return value.slice(0, index).trim();
    }
  }

  return value.trim();
}

function yamlScalarValue(value) {
  const trimmed = stripYamlComment(value);
  const quoted = /^(["'])(.*)\1$/.exec(trimmed);
  return quoted ? quoted[2] : trimmed;
}

function assertTrackedFile(target, message) {
  const relativeTarget = path.relative(repoRoot, target).split(path.sep).join("/");
  try {
    childProcess.execFileSync("git", ["ls-files", "--error-unmatch", relativeTarget], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: "pipe"
    });
  } catch {
    assert.fail(message);
  }
}

function yamlRequiredTopLevelScalarMap(text, blockName, manifestName) {
  const lines = text.split(/\r?\n/);
  const blockPattern = new RegExp(`^${escapeRegExp(blockName)}:\\s*(?:#.*)?$`);
  const blockIndexes = lines
    .map((line, index) => (lineIndent(line) === 0 && blockPattern.test(line) ? index : -1))
    .filter((index) => index !== -1);
  assert.equal(blockIndexes.length, 1, `${manifestName} must define exactly one top-level ${blockName}: block`);
  const blockIndex = blockIndexes[0];

  const entries = {};
  let childIndent = null;
  for (let index = blockIndex + 1; index < lines.length; index++) {
    const line = lines[index];
    if (/^\S/.test(line) && !isYamlBlankOrComment(line)) {
      break;
    }
    if (isYamlBlankOrComment(line)) {
      continue;
    }

    const indent = lineIndent(line);
    if (childIndent === null) {
      childIndent = indent;
    }
    if (indent !== childIndent) {
      continue;
    }

    const match = new RegExp(`^ {${childIndent}}(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+)):(?:\\s+(.*?))?\\s*$`).exec(
      line
    );
    if (match) {
      const [, doubleQuotedKey, singleQuotedKey, bareKey, value = ""] = match;
      const key = doubleQuotedKey || singleQuotedKey || bareKey;
      assert.ok(
        !Object.prototype.hasOwnProperty.call(entries, key),
        `${manifestName} must not define duplicate ${blockName}.${key} entries`
      );
      entries[key] = yamlScalarValue(value);
    }
  }

  const keys = Object.keys(entries);
  assert.ok(keys.length > 0, `${manifestName} must define at least one ${blockName} entry`);
  return entries;
}

function yamlRequiredTopLevelMappingKeys(text, blockName, manifestName) {
  const keys = Object.keys(yamlRequiredTopLevelScalarMap(text, blockName, manifestName));
  return keys;
}

function yamlTopLevelBlockText(text, blockName, manifestName) {
  const lines = text.split(/\r?\n/);
  const startIndexes = lines
    .map((line, index) => (line === `${blockName}:` ? index : -1))
    .filter((index) => index !== -1);
  assert.equal(startIndexes.length, 1, `${manifestName} must define exactly one top-level ${blockName}: block`);
  const start = startIndexes[0];
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index++) {
    if (/^\S/.test(lines[index]) && !isYamlBlankOrComment(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

/*
 * The runner rejects expressions in descriptions. Allow composite steps
 * and mapped output values. Keep input defaults literal.
 *
 * A block scalar (`>-`, `|`) holds every deeper line as text. Its lines may
 * start with `#`, so they are never read as comments or keys, and its inline
 * `#` is text, not a comment.
 */
function manifestExpressionViolations(text) {
  const violations = [];
  let block = null;
  let scalarIndent = null;
  const keys = [];

  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine.trim() === "") {
      continue;
    }
    const indent = lineIndent(rawLine);
    const inScalar = scalarIndent !== null && indent > scalarIndent;
    const line = inScalar ? rawLine : stripYamlComment(rawLine);

    if (!inScalar) {
      scalarIndent = null;
      if (line === "") {
        continue;
      }
      const key = /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*:/.exec(line);
      const keyName = key ? key[1] || key[2] || key[3] : null;
      if (indent === 0) {
        block = keyName;
        keys.length = 0;
      } else {
        while (keys.length > 0 && keys[keys.length - 1].indent >= indent) {
          keys.pop();
        }
        if (keyName) {
          keys.push({ indent, key: keyName });
        }
      }
      if (/:\s*[>|][+-]?\d*\s*$/.test(line)) {
        scalarIndent = indent;
      }
    }

    if (!line.includes("${{")) {
      continue;
    }
    const innermostKey = keys.length > 0 ? keys[keys.length - 1].key : null;
    const allowed =
      (block === "runs" && keys.some((entry) => entry.key === "steps")) ||
      (block === "outputs" && keys.length === 2 && innermostKey === "value");
    if (!allowed) {
      violations.push(line.trim());
    }
  }

  return violations;
}

test("the manifest expression guard reads metadata shapes correctly", () => {
  const cases = [
    ["top-level description", "name: x\ndescription: uses ${{ github.token }}\n", true],
    ["folded input description", "inputs:\n  t:\n    description: >-\n      see ${{ github.token }}\n", true],
    ["folded line that starts with a hash", "inputs:\n  t:\n    description: >-\n      # use ${{ github.token }}\n", true],
    ["expression after a marker", "inputs:\n  t:\n    description: >-\n      see ${{ github.token }}\n      more\n", true],
    ["inline comment is not metadata", "inputs:\n  t:\n    description: plain # see ${{ github.token }}\n", false],
    ["output named value keeps its description guarded", "outputs:\n  value:\n    description: use ${{ github.token }}\n", true],
    ["value key inside a description", "outputs:\n  a:\n    description: >-\n      value: use ${{ github.token }}\n", true],
    ["quoted output key stays guarded", 'outputs:\n  "x":\n    description: use ${{ github.token }}\n', true],
    ["javascript runtime path", "runs:\n  using: node24\n  main: ${{ github.token }}\n", true],
    ["quoted runs key stays allowed", '"runs":\n  using: composite\n  steps:\n    - run: echo\n', false],
    ["composite step input", "runs:\n  using: composite\n  steps:\n    - uses: x\n      with:\n        token: ${{ inputs.token }}\n", false],
    ["output value", "outputs:\n  a:\n    value: ${{ steps.a.outputs.b }}\n", false],
    ["folded output value", "outputs:\n  a:\n    value: >-\n      ${{ steps.a.outputs.b }}\n", false]
  ];

  for (const [name, manifest, expectViolation] of cases) {
    const violations = manifestExpressionViolations(manifest);
    assert.equal(violations.length > 0, expectViolation, `${name}: ${JSON.stringify(violations)}`);
  }
});

test("an input default cannot provide a caller-controlled check ID", () => {
  const manifest = "inputs:\n  check-run-id:\n    default: ${{ job.check_run_id }}\n";
  assert.equal(manifestExpressionViolations(manifest).length, 1);
});

test("action manifests interpolate expressions only in approved contexts", () => {
  let manifestCount = 0;
  for (const manifest of actionManifests) {
    const manifestName = path.relative(actionsRoot, manifest);
    manifestCount++;
    const violations = manifestExpressionViolations(fs.readFileSync(manifest, "utf8"));
    assert.deepEqual(
      violations,
      [],
      `${manifestName} interpolates an expression where the runner has no context, so the action cannot load`
    );
  }
  assert.ok(manifestCount > 0, "expected at least one action manifest to guard");
});

test("all JavaScript actions target the supported GitHub Actions runtime", async (t) => {
  assert.ok(actionManifests.length > 0, "expected at least one local action manifest");

  for (const manifest of actionManifests) {
    const manifestName = path.relative(actionsRoot, manifest);
    await t.test(path.relative(process.cwd(), manifest), () => {
      const text = fs.readFileSync(manifest, "utf8");
      const runs = yamlRequiredTopLevelScalarMap(text, "runs", manifestName);

      const wrapper = acquireActions.some((name) => manifest === path.join(actionsRoot, name, "action.yml"));
      assert.equal(runs.using, wrapper ? "composite" : "node24", manifestName);
      assert.notEqual(runs.using, "node20", `${manifestName} must not run on the retired GitHub Actions runtime`);
    });
  }
});

test("all action manifests define unique non-empty interface blocks", async (t) => {
  assert.ok(actionManifests.length > 0, "expected at least one local action manifest");

  for (const manifest of actionManifests) {
    const manifestName = path.relative(actionsRoot, manifest);
    await t.test(manifestName, () => {
      const text = fs.readFileSync(manifest, "utf8");

      for (const blockName of ["inputs", "outputs"]) {
        yamlRequiredTopLevelMappingKeys(text, blockName, manifestName);
      }
    });
  }
});

test("all action manifest entrypoints resolve to committed JavaScript files", async (t) => {
  assert.ok(actionManifests.length > 0, "expected at least one local action manifest");

  for (const manifest of actionManifests) {
    const manifestName = path.relative(actionsRoot, manifest);
    await t.test(manifestName, () => {
      const text = fs.readFileSync(manifest, "utf8");
      const runs = yamlRequiredTopLevelScalarMap(text, "runs", manifestName);

      for (const key of ["main", "post"]) {
        if (runs[key] === undefined) {
          continue;
        }

        const target = path.resolve(path.dirname(manifest), runs[key]);
        const distRelativeTarget = path.relative(distRoot, target);

        assert.ok(
          distRelativeTarget && !distRelativeTarget.startsWith("..") && !path.isAbsolute(distRelativeTarget),
          `${manifestName} runs.${key} must resolve inside .github/dist`
        );
        assert.ok(fs.existsSync(target), `${manifestName} runs.${key} must resolve to an existing file`);
        assert.ok(fs.statSync(target).isFile(), `${manifestName} runs.${key} must resolve to a file`);
        assert.equal(path.extname(target), ".js", `${manifestName} runs.${key} must resolve to a JavaScript file`);
        assertTrackedFile(target, `${manifestName} runs.${key} must resolve to a tracked JavaScript file`);
      }
    });
  }
});

/*
 * The runner exposes an input as INPUT_<NAME uppercased, SPACES replaced>. Hyphens survive, so the
 * underscored spelling of a hyphenated input reads as an absent input -- silently, in whichever
 * direction that action's default happens to point. classify-unity-changes shipped that way and
 * answered "not a pull request" for every pull request it ever classified.
 */
test("no action runtime reads a hyphenated input under its underscored spelling", () => {
  const distSources = fs
    .readdirSync(distRoot)
    .filter((entry) => entry.endsWith(".js"))
    .map((entry) => ({ name: entry, text: fs.readFileSync(path.join(distRoot, entry), "utf8") }));
  assert.ok(distSources.length > 0, "expected at least one committed action runtime");

  let hyphenatedInputCount = 0;
  for (const manifest of actionManifests) {
    const manifestName = path.relative(actionsRoot, manifest);
    const text = fs.readFileSync(manifest, "utf8");
    for (const inputName of yamlRequiredTopLevelMappingKeys(text, "inputs", manifestName)) {
      if (!inputName.includes("-")) {
        continue;
      }
      hyphenatedInputCount++;
      const wrong = new RegExp(`INPUT_${escapeRegExp(inputName.replace(/-/g, "_").toUpperCase())}\\b`);
      for (const source of distSources) {
        assert.ok(
          !wrong.test(source.text),
          `${source.name} reads ${manifestName} input ${inputName} as ${wrong.source}, which the runner never sets`
        );
      }
    }
  }
  assert.ok(hyphenatedInputCount > 0, "expected at least one hyphenated action input to guard");
});

test("opt-in acquire cleanup action has post cleanup while legacy acquire remains explicit-only", () => {
  const legacy = readActionManifest("acquire-build-lock/runner");
  const optIn = readActionManifest("acquire-build-lock-with-cleanup/runner");
  const legacyRuns = yamlRequiredTopLevelScalarMap(legacy, "runs", "acquire-build-lock/runner/action.yml");
  const optInRuns = yamlRequiredTopLevelScalarMap(optIn, "runs", "acquire-build-lock-with-cleanup/runner/action.yml");

  assert.equal(legacyRuns.main, "../../../dist/acquire.js");
  assert.equal(legacyRuns.post, undefined);
  assert.equal(optInRuns.main, "../../../dist/acquire-with-cleanup.js");
  assert.equal(optInRuns.post, "../../../dist/post-cleanup.js");
});

test("each entrypoint selects its own cleanup mode even with a stale environment", () => {
  for (const [script, expected] of [["acquire.js", "0"], ["acquire-with-cleanup.js", "1"]]) {
    const probe = `
      require.cache[require.resolve("./build-lock.js")] = { exports: { run() {
        process.stdout.write(process.env.BUILD_LOCK_REGISTER_POST_CLEANUP);
      }}};
      require("./" + process.argv[1]);
    `;
    assert.equal(childProcess.execFileSync(process.execPath, ["-e", probe, script], {
      cwd: distRoot,
      encoding: "utf8",
      env: { ...process.env, BUILD_LOCK_REGISTER_POST_CLEANUP: expected === "1" ? "0" : "1" }
    }), expected, script);
  }
});

test("legacy and opt-in acquire actions expose the same interface", () => {
  const legacy = readActionManifest("acquire-build-lock");
  const optIn = readActionManifest("acquire-build-lock-with-cleanup");
  const legacyName = "acquire-build-lock/action.yml";
  const optInName = "acquire-build-lock-with-cleanup/action.yml";

  const legacyInputs = yamlRequiredTopLevelMappingKeys(legacy, "inputs", legacyName);
  const optInInputs = yamlRequiredTopLevelMappingKeys(optIn, "inputs", optInName);
  const legacyOutputs = yamlRequiredTopLevelMappingKeys(legacy, "outputs", legacyName);
  const optInOutputs = yamlRequiredTopLevelMappingKeys(optIn, "outputs", optInName);

  assert.deepEqual(legacyInputs, acquireInputKeys);
  assert.deepEqual(optInInputs, acquireInputKeys);
  assert.deepEqual(legacyOutputs, acquireOutputKeys);
  assert.deepEqual(optInOutputs, acquireOutputKeys);
  assert.deepEqual(optInInputs, legacyInputs);
  assert.deepEqual(optInOutputs, legacyOutputs);
  assert.equal(
    yamlTopLevelBlockText(optIn, "inputs", optInName),
    yamlTopLevelBlockText(legacy, "inputs", legacyName),
    "acquire variants must keep all input descriptions, requirements, and defaults identical"
  );
  assert.equal(
    yamlTopLevelBlockText(optIn, "outputs", optInName),
    yamlTopLevelBlockText(legacy, "outputs", legacyName),
    "acquire variants must keep all output descriptions identical"
  );
});

for (const name of acquireActions) {
  test(name + " binds only the current job and forwards the entire original contract", () => {
    const outer = readActionManifest(name);
    const inner = readActionManifest(name + "/runner");
    assert.doesNotMatch(outer + inner, /check-run-id/i);
    assert.deepEqual(yamlRequiredTopLevelMappingKeys(inner, "inputs", name), acquireInputKeys);
    assert.deepEqual(yamlRequiredTopLevelMappingKeys(inner, "outputs", name), acquireOutputKeys);
    assert.equal(yamlTopLevelBlockText(outer, "inputs", name), yamlTopLevelBlockText(inner, "inputs", name));
    const expected = [
      "runs:",
      "  using: composite",
      "  steps:",
      "    - id: acquire",
      "      uses: $/.github/actions/" + name + "/runner",
      "      env:",
      "        BUILD_LOCK_JOB_CHECK_RUN_ID: ${{ job.check_run_id }}",
      "      with:",
      ...acquireInputKeys.map((key) => "        " + key + ": ${{ inputs." + key + " }}")
    ];
    assert.equal(yamlTopLevelBlockText(outer, "runs", name).trimEnd(), expected.join("\n"));
    const outputs = yamlTopLevelBlockText(inner, "outputs", name)
      .replace(/^  ([a-z-]+):$/gm, (line, key) => line + "\n    value: ${{ steps.acquire.outputs." + key + " }}");
    assert.equal(yamlTopLevelBlockText(outer, "outputs", name), outputs);
  });
}

test("top-level action errors sanitize workflow-command data", () => {
  const source = fs.readFileSync(path.join(distRoot, "build-lock.js"), "utf8");

  assert.match(source, /console\.error\(`::error::\$\{workflowCommandData\(message\)\}`\)/);
});

test("release accepts the physical runner identity required by schema 3", () => {
  const release = readActionManifest("release-build-lock");
  const inputs = yamlRequiredTopLevelMappingKeys(release, "inputs", "release-build-lock/action.yml");

  assert.ok(inputs.includes("runner-id"));
  assert.ok(inputs.includes("holder-id"));
  assert.ok(inputs.includes("resource-safe"));
  for (const input of ["resource-cleanup-status", "resource-health", "resource-reason"]) {
    assert.ok(inputs.includes(input));
  }
  assert.match(release, /<repository>:<run-id>:<source-job-id>:<holder-id-suffix>/);
  for (const field of ["priorRunnerCleanup", "runId", "runAttempt", "recordedAt", "beforeAdmissionMs"]) {
    assert.ok(release.split("\n  peer-timeline:")[1]?.includes(field), `Explain the optional ${field} evidence.`);
  }
  for (const output of [
    "reservation-id",
    "reservation-state",
    "available-at",
    "incident-id",
    "resource-health",
    "resource-reason",
    "report-degraded",
    "report-validation-error",
    "peer-timeline"
  ]) {
    assert.match(release, new RegExp(`^  ${output}:`, "m"));
  }
});

// Issue #198: the retry budget was environment-only, so a consumer hitting a
// transient outage had no discoverable knob and no way to widen the release window.
test("release exposes its retry budget as documented inputs", () => {
  const release = readActionManifest("release-build-lock");
  const inputs = yamlRequiredTopLevelMappingKeys(release, "inputs", "release-build-lock/action.yml");

  for (const name of [
    "release-retry-deadline-seconds",
    "api-max-attempts",
    "api-retry-base-ms",
    "api-retry-max-ms"
  ]) {
    assert.ok(inputs.includes(name), `release-build-lock must expose ${name}`);
  }
  assert.match(release, /release-retry-deadline-seconds:[\s\S]*?Accepts 0 or 30-3600[\s\S]*?default:\s*"120"/);
  assert.match(release, /cleanup-result:[\s\S]*?lock-release-unreachable/);
});

test("reaper exposes exact confirmed reservation and incident recovery inputs", () => {
  const reaper = readActionManifest("reap-stale-locks");
  const inputs = yamlRequiredTopLevelMappingKeys(reaper, "inputs", "reap-stale-locks/action.yml");
  for (const name of ["operation", "reservation-id", "resource-safe"]) {
    assert.ok(inputs.includes(name));
  }
  for (const name of ["incident-id", "portal-cleanup-confirmed"]) assert.ok(inputs.includes(name));
  assert.match(reaper, /operation:[\s\S]*?default:\s*reap/);
  assert.match(reaper, /resource-safe:[\s\S]*?default:\s*"false"/);
});

// Issue #387: the read-only status contract a consumer branches on must be part
// of the published action contract, not only of the runtime.
test("reaper publishes the read-only status operation and its outputs", () => {
  const reaper = readActionManifest("reap-stale-locks");
  const outputs = yamlRequiredTopLevelMappingKeys(reaper, "outputs", "reap-stale-locks/action.yml");
  for (const name of [
    "admission",
    "blocking-cause",
    "incident-id",
    "blocking-reservation-ids",
    "free-capacity",
    "last-reaper-at"
  ]) {
    assert.ok(outputs.includes(name), `reap-stale-locks must expose ${name}`);
  }
  const inputs = yamlRequiredTopLevelMappingKeys(reaper, "inputs", "reap-stale-locks/action.yml");
  assert.ok(inputs.includes("github-token"), "status names the reaper run through an optional token");
  assert.match(
    reaper,
    /^ {2}operation:\n {4}description: "[^"]*read-only status[^"]*"$/m,
    "the operation input must document status as read-only"
  );
  assert.match(
    reaper,
    /^ {2}github-token:\n(?: {4}.*\n)*? {6}.*without a credential and never writes\.$/m,
    "the token input must state that status reads without a credential and never writes"
  );
  assert.doesNotMatch(
    reaper,
    /^ {2}github-token:\n(?: {4}.*\n)*? {4}default:/m,
    "a caller token cannot read another repository's Actions history, so status must not default one"
  );
});

test("runner registration action requires reader App auth and fail-closed label sets", () => {
  const manifest = readActionManifest("check-unity-runner-availability");
  const inputs = yamlRequiredTopLevelMappingKeys(
    manifest,
    "inputs",
    "check-unity-runner-availability/action.yml"
  );
  const outputs = yamlRequiredTopLevelMappingKeys(
    manifest,
    "outputs",
    "check-unity-runner-availability/action.yml"
  );

  assert.deepEqual(inputs, ["reader-app-id", "reader-app-private-key", "owner", "required-label-sets"]);
  assert.deepEqual(outputs, ["registered-runner-count", "matched-runners"]);
  assert.match(manifest, /main:\s+\.\.\/\.\.\/dist\/check-unity-runners\.js/);
});

test("Unity editor action exposes the exact vendored validator contract", () => {
  const manifest = readActionManifest("ensure-unity-editor");
  assert.deepEqual(
    yamlRequiredTopLevelMappingKeys(manifest, "inputs", "ensure-unity-editor/action.yml"),
    [
      "unity-version",
      "install-root",
      "provisioning-profile",
      "diagnostics-path",
      "ci-managed-only",
      "require-healthy-existing",
      "with-windows-il2cpp",
      "required-editor-payload-relative-path"
    ]
  );
  assert.deepEqual(
    yamlRequiredTopLevelMappingKeys(manifest, "outputs", "ensure-unity-editor/action.yml"),
    ["editor-path"]
  );
  assert.match(manifest, /using:\s*node24/);
  assert.match(manifest, /main:\s+\.\.\/\.\.\/dist\/ensure-unity-editor\.js/);
  for (const relative of ["ensure-editor.ps1", "invoke-ensure-editor.ps1"]) {
    const payload = path.join(actionsRoot, "ensure-unity-editor", relative);
    assert.ok(fs.statSync(payload).isFile());
    assertTrackedFile(payload, `${relative} must be committed with the action`);
  }
});

test("organization action pins remain in the Dependabot catch-all group", () => {
  const dependabot = fs.readFileSync(path.join(repoRoot, ".github", "dependabot.yml"), "utf8");
  assert.match(
    dependabot,
    /other-github-actions:\s*\n\s+patterns:\s*\n\s+- "\*"/,
    "Dependabot must group consumer-visible organization action pins"
  );
});

test("central Unity cleanup actions expose exact Node 24 policy contracts", () => {
  const changeClassifier = readActionManifest("classify-unity-changes");
  assert.deepEqual(
    yamlRequiredTopLevelMappingKeys(
      changeClassifier,
      "inputs",
      "classify-unity-changes/action.yml"
    ),
    /*
     * `independent-paths` is a CALLER-DECLARED widening of the allowlist, and it is listed here
     * because this assertion is the reason an input cannot be added to a security gate silently.
     * Its grammar is deliberately the narrowest one that expresses the need -- `dir/**` only, with
     * Assets/, Packages/, ProjectSettings/ and .github/workflows/ refused by name -- so the
     * reviewable question stays "is that directory inert to that repository's Unity build".
     *
     * `incremental-validation` and `github-token` are the opt-in record mode. They are listed
     * here for the same reason: a credential cannot appear on a security gate without a reviewed
     * entry. The token is restricted to `${{ github.token }}` by the enrollment audit.
     */
    ["event-name", "base-sha", "head-sha", "independent-paths", "incremental-validation", "github-token"]
  );
  assert.deepEqual(
    yamlRequiredTopLevelMappingKeys(
      changeClassifier,
      "outputs",
      "classify-unity-changes/action.yml"
    ),
    ["unity-required"]
  );
  assert.match(changeClassifier, /using:\s*node24/);
  assert.match(
    changeClassifier,
    /main:\s+\.\.\/\.\.\/dist\/classify-unity-changes\.js/
  );

  const classifier = readActionManifest("classify-unity-cleanup-evidence");
  assert.deepEqual(
    yamlRequiredTopLevelMappingKeys(
      classifier,
      "inputs",
      "classify-unity-cleanup-evidence/action.yml"
    ),
    [
      "return-log-path",
      "return-command-completed",
      "return-exit-code",
      "evidence-capture-complete",
      "return-log-digest",
      "supplemental-evidence-paths"
    ]
  );
  assert.deepEqual(
    yamlRequiredTopLevelMappingKeys(
      classifier,
      "outputs",
      "classify-unity-cleanup-evidence/action.yml"
    ),
    [
      "resource-safe",
      "resource-cleanup-status",
      "resource-health",
      "resource-reason",
      "licensing-codes-checked",
      "licensing-code-matched",
      "classification-complete",
      "evidence-digest"
    ]
  );
  assert.match(classifier, /using:\s*node24/);
  assert.match(classifier, /main:\s+\.\.\/\.\.\/dist\/classify-unity-cleanup-evidence\.js/);
  assert.match(
    classifier,
    /return-log-digest:\s*\n(?: {4}.+\n)*? {4}required:\s*true/
  );
  assert.match(
    classifier,
    /classification-complete:\s*\n {4}description:.*verified central return evidence deletion/
  );

  const returnAction = readActionManifest("return-unity-license");
  assert.deepEqual(
    yamlRequiredTopLevelMappingKeys(
      returnAction,
      "inputs",
      "return-unity-license/action.yml"
    ),
    [
      "unity-version",
      "tool-cache",
      "unity-email",
      "unity-password",
      "evidence-suffix",
      "editor-layout"
    ]
  );
  assert.match(
    returnAction,
    /  editor-layout:\n    description: Closed reviewed editor layout; canonical or ci-managed-alternate\.\n    required: false\n    default: canonical\n/
  );
  assert.deepEqual(
    yamlRequiredTopLevelMappingKeys(
      returnAction,
      "outputs",
      "return-unity-license/action.yml"
    ),
    [
      "return-log-path",
      "return-command-completed",
      "return-exit-code",
      "evidence-capture-complete",
      "return-log-digest"
    ]
  );
  assert.match(returnAction, /using:\s*node24/);
  assert.match(returnAction, /main:\s+\.\.\/\.\.\/dist\/return-unity-license\.js/);

  const gate = readActionManifest("require-confirmed-unity-cleanup");
  assert.deepEqual(
    yamlRequiredTopLevelMappingKeys(gate, "inputs", "require-confirmed-unity-cleanup/action.yml"),
    [
      "acquired",
      "classification-complete",
      "cleanup-status",
      "cleanup-health",
      "cleanup-reason",
      "release-outcome",
      "cleanup-result",
      "released",
      "release-health",
      "release-reason",
      "reservation-state",
      "reservation-id",
      "incident-id"
    ]
  );
  assert.deepEqual(
    yamlRequiredTopLevelMappingKeys(gate, "outputs", "require-confirmed-unity-cleanup/action.yml"),
    ["cleanup-safe"]
  );
  assert.match(gate, /using:\s*node24/);
  assert.match(gate, /main:\s+\.\.\/\.\.\/dist\/require-confirmed-unity-cleanup\.js/);

  const validation = readActionManifest("require-unity-validation");
  assert.deepEqual(
    yamlRequiredTopLevelMappingKeys(validation, "inputs", "require-unity-validation/action.yml"),
    [
      "static-validation-result",
      "classifier-result",
      "unity-required",
      "trusted-revision",
      "preflight-result",
      "unity-result",
      "fallback-result",
      "fallback-cleanup-result"
    ]
  );
  assert.deepEqual(
    yamlRequiredTopLevelMappingKeys(validation, "outputs", "require-unity-validation/action.yml"),
    ["validation-safe"]
  );
  assert.match(validation, /using:\s*node24/);
  assert.match(validation, /main:\s+\.\.\/\.\.\/dist\/require-unity-validation\.js/);
});

test("README documents guarded acquire usage and unconditional release cleanup", () => {
  const readme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");

  assert.match(readme, /^\s*id:\s*acquire-build-lock\s*$/m);
  assert.match(readme, /if:\s*\$\{\{\s*steps\.acquire-build-lock\.outputs\.acquired == 'true'\s*\}\}/);
  assert.match(readme, /^\s*if:\s*always\(\)\s*$/m);
  assert.match(readme, /Do not gate the release step on `acquired == 'true'`/);
  assert.match(readme, /acquire-build-lock-with-cleanup/);
  assert.match(readme, /Keep the explicit\s+release step/);
  assert.match(readme, /stable `v1` contract/);
  assert.match(readme, /<repository>:<run-id>:<source-job-id>:<holder-id-suffix>/);
  assert.match(readme, /`account-blocked` admission is an intentional nonzero, fail-closed/);
  assert.match(readme, /portal-cleanup-confirmed=true/);
  assert.match(readme, /require-current-pr-head@IMMUTABLE_COMMIT_SHA/);
  assert.match(readme, /ensure-unity-editor@COMPATIBILITY_COMMIT_SHA/);
  assert.match(readme, /steps\.ensure-unity-editor\.outputs\.editor-path/);
  assert.match(readme, /do not check out `unity-helpers`/);
  assert.match(readme, /strategy\.fail-fast: false/);
  assert.match(readme, /github-token: \$\{\{ github\.token \}\}/);
  assert.match(readme, /pull-request-number: \$\{\{ github\.event\.pull_request\.number \}\}/);
  assert.match(readme, /expected-head-sha: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
});

test("README documents configurable parallelism and transient-auth handling", () => {
  const readme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");

  assert.match(readme, /"maxHolders"/);
  assert.match(readme, /locks\/<lock-name>\.config\.json/);
  assert.match(readme, /BUILD_LOCK_AUTH_GRACE_MS/);
  assert.match(readme, /BUILD_LOCK_CONFIG_TTL_MS/);
});

// Issue #200: the shared API client truncated Retry-After to its backoff cap.
// Issue #203: the standalone PR-head guard lost the raw instruction before its
// own budget decision. The README must preserve both caller-specific contracts.
test("README documents caller-specific server-directed retry contracts", () => {
  const readme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");

  assert.match(readme, /^## Server-Directed Retry Waits$/m);
  for (const claim of [
    /`Retry-After` is an instruction, not backoff/,
    /shared build-lock API client's own/,
    /has a ceiling of its\s+own, 60 seconds/,
    /backoff cap bounds only the waits the action generates\s+itself/,
    /ceiling is not universal to every standalone action/,
    /retain the raw instruction until its semantic and\s+remaining-budget decisions are complete/,
    /cap only the eventual sleep\s+according to its own contract/,
    /current-PR-head guard intentionally\s+differs from the shared-client policy in its budget/,
    /120-second\s+budget/,
    /attempt\s+ceiling\s+ends the lookup/,
    /honor(\w)* in full while it fits the remaining budget/,
    /fails on the current response with a rate-limit diagnosis/,
    /Stale-head responses and permanent authorization failures stay/,
    /non-retryable in either policy/,
    /Within the shared client, an instruction shorter/,
    /never shortens the wait below it/,
    /read only by a\s+deadline-bearing caller -- release/,
    /On a shared-client attempt-bounded path/,
    /can carry a single call\s+past it by up to one attempt budget of waiting/,
    /never the ceiling for the operation/,
    /never marks a later 409 or\s+422 on a mutation as a write GitHub may have accepted/
  ]) {
    assert.match(readme, claim);
  }
  // The preflight's 60-second cap is no longer a preflight-specific behavior.
  assert.match(readme, /not a\s+preflight-specific behavior/);
});

test("README documents the time-bounded release retry budget", () => {
  const readme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");

  assert.match(readme, /^## Release Retry Budget$/m);
  assert.match(readme, /`release-retry-deadline-seconds` \(default\s+120, and either 0 or 30-3600\)/);
  assert.match(readme, /cleanup-result=lock-release-unreachable/);
  for (const [name, range] of [
    ["api-max-attempts", "1-100"],
    ["api-retry-base-ms", "100-60000"],
    ["api-retry-max-ms", "1000-300000"]
  ]) {
    assert.match(readme, new RegExp(`\`${name}\`\\s+\\(${range}\\)`));
  }
  // The stale holder entry is quarantined, not lease-expired; the README must not
  // tell an operator this condition self-heals.
  assert.match(readme, /quarantines the stale\s+holder entry/);
  assert.doesNotMatch(readme, /reclaimed by the lock's own lease\s+timeout/);
  assert.match(readme, /`Retry-After` from GitHub is honored\s+in full/);
  assert.match(readme, /Minting the GitHub App token inherits the budget of the call it\s+serves/);
  assert.match(readme, /neither may configure a zero backoff/);
  assert.match(readme, /an out-of-range one is never fatal/);
  assert.match(readme, /The budget is split, never shared\./);
  assert.match(readme, /each one\s+carries a matching abort signal/);
  assert.match(readme, /are both ceilings: whichever a call reaches\s+first ends its budget/);
  assert.match(readme, /deliberately no per-call attempt floor underneath/);
});

test("both acquire wait phases stay documented and keep their measured boundaries", () => {
  const readme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");
  const operations = fs.readFileSync(path.join(repoRoot, "docs", "operations-runbook.md"), "utf8");
  const manifest = readActionManifest("acquire-build-lock");

  for (const name of ["runner-wait-ms", "wait-ms", "queue-position", "attempts"]) {
    assert.match(manifest, new RegExp(`^  ${name}:$`, "m"), `${name} must stay a declared acquire output`);
    assert.match(readme, new RegExp(`\\| \`${name}\` \\|`), `README must define ${name}`);
  }
  // An operator reads both surfaces together, so neither may drop the shared names or
  // claim a boundary the code does not enforce. Fold whitespace so the assertions do
  // not depend on how the prose happens to wrap.
  const folded = (text) => text.replace(/\s+/g, " ");
  assert.match(folded(readme), /Empty when the wait cannot be proven\./);
  assert.match(folded(readme), /An empty `runner-wait-ms` means unproven, not zero\./);
  assert.match(folded(operations), /An empty value means unproven, not zero\./);
  assert.match(folded(manifest), /An unproven wait is never 0\./);
  assert.match(folded(manifest), /Poll iterations in the acquire wait loop\./);
  assert.doesNotMatch(manifest, /description: CAS attempts\./);
  // wait-ms must not claim to start before the acquire routine, because the action
  // reads its inputs first.
  assert.doesNotMatch(folded(manifest), /measured from the start of the step/i);
  assert.match(folded(manifest), /Measured from the start of the acquire routine/);
  // The summary cannot always echo the output: a success that never waited has no
  // observation to report. The manifest must not promise that it always does.
  assert.doesNotMatch(folded(manifest), /The job summary reports the same value/);
  assert.match(folded(readme), /its `queue-position`\s+is the value the output publishes/);
  // The refuse paths publish a position but no summary, so neither document may
  // promise that every summary echoes it.
  assert.match(folded(manifest), /A timed out run reports its last observed poll/);
  assert.doesNotMatch(folded(readme), /Every summary the action writes/);
  // The run-level failure block repeats the error alone and carries neither phase.
  assert.match(folded(readme), /The run-level failure block repeats the error alone/);
});
