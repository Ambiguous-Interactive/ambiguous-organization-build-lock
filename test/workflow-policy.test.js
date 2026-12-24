const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const repoRoot = path.join(__dirname, "..");
const workflowsRoot = path.join(repoRoot, ".github", "workflows");
const workflowScriptsRoot = path.join(repoRoot, "tools", "workflows");
const policyTextExtensions = new Set([".js", ".json", ".md", ".sh", ".yml", ".yaml"]);
const unparsedJobsName = "<unparsed-flow-jobs>";
const expectedWorkflowJobs = new Map([
  ["auto-release.yml", ["release"]],
  ["ci.yml", ["validate", "darwin-return-action", "windows-evidence-deletion"]],
  ["dependabot-auto-merge.yml", ["dependabot"]],
  ["devcontainer.yml", ["build"]],
  ["dx-unity-automation-audit.yml", ["audit"]],
  ["inspect-runner-watchdog.yml", ["runner-preflight", "inspect"]],
  ["lock-recovery-audit.yml", ["audit"]],
  ["merge-policy-audit.yml", ["audit"]],
  ["onboard-unity-repository.yml", ["onboard"]],
  ["openai-review.yml", ["review"]],
  ["qualify-native-unity-license.yml", ["runner-preflight", "macos", "linux", "fallback", "result"]],
  ["repin-consumer-locks.yml", ["repin"]],
  ["request-unity-enrollment-audit.yml", ["request"]],
  ["request-unity-repository-onboarding.yml", ["request"]],
  ["unity-enrollment-audit.yml", ["audit"]],
  ["recover-build-lock.yml", ["recover"]],
  ["reaper-delivery-audit.yml", ["audit"]],
  ["reap-stale-locks.yml", ["reap"]]
]);
const watchdogHostCheck = "if ($env:RUNNER_NAME -cnotin 'DAD-MACHINE','ELI-MACHINE' -or [Environment]::MachineName -cne $env:RUNNER_NAME -or $env:TARGET -cnotin 'Windows-pool',$env:RUNNER_NAME) { throw 'Unexpected host.' }";
const expectedWorkflowRunScriptSignatures = new Map([
  [
    "auto-release.yml",
    [
      "bash tools/workflows/report-nonconventional-commits.sh",
      "bash tools/workflows/auto-release.sh",
      "bash tools/workflows/open-release-authorization-pr.sh"
    ]
  ],
  [
    "ci.yml",
    [
      'test "$ACQUIRED" = false && test "$WAIT" = 0',
      "bash tools/workflows/ci.sh syntax",
      "node tools/llm-harness.mjs check",
      "go -C tools/actionlint run -mod=readonly github.com/rhysd/actionlint/cmd/actionlint -color",
      "bash tools/workflows/ci.sh javascript",
      "bash tools/workflows/ci.sh install-shellcheck",
      "bash tools/workflows/ci.sh shellcheck",
      "node --test --test-concurrency=8 test/*.test.js",
      "go test ./...",
      "go vet ./...",
      "go test -race ./...",
      "bash tools/workflows/ci.sh verify-modules",
      "bash tools/workflows/ci.sh tidy-modules",
      "go run ./cmd/workflow-credential-audit .",
      "node --test test/unity-darwin-requirement.test.js test/unity-license-return.test.js",
    "node --test test/native-browser-storage-probe.test.js test/native-unity-license-canary.test.js",
      "node --test test/inspect-watchdog.test.js",
      "node --test --test-concurrency=4 test/unity-cleanup-evidence.test.js test/unity-cleanup-windows-native-delete.test.js test/unity-cleanup-windows-native-rewrite.test.js test/unity-editor-action.test.js"
    ]
  ],
  [
    "dependabot-auto-merge.yml",
    [
      "set -euo pipefail\nskip() {",
      "set -euo pipefail\n# Poll for up to ~13.3 minutes, leaving headroom under the 15 minute job timeout.",
      'set -euo pipefail\npr_json="$(gh api "repos/${REPOSITORY}/pulls/${PR_NUMBER}")"'
    ]
  ],
  ["devcontainer.yml", []],
  ["inspect-runner-watchdog.yml", ['test "$GITHUB_REF" = refs/heads/main && test "$FROZEN" = true', "node .github/dist/watchdog-runners.js", watchdogHostCheck, "./tools/workflows/inspect-watchdog.ps1"]],
  [
    "qualify-native-unity-license.yml",
    [
      "node .github/dist/native-unity-license-canary.js --require-result"
    ]
  ],
  [
    "dx-unity-automation-audit.yml",
    [
      'echo "DxMessaging commit $(git -C .policy-consumers/DxMessaging rev-parse HEAD)" >> "$GITHUB_STEP_SUMMARY"',
      "go run ./cmd/workflow-credential-audit unity-automation .policy-consumers/DxMessaging .github/actions/return-unity-license/action.yml .github/actions/validate-unity-license/action.yml .github/workflows/perf-numbers.yml .github/workflows/release.yml .github/workflows/unity-benchmarks.yml .github/workflows/unity-gameci-experiment.yml .github/workflows/unity-tests.yml"
    ]
  ],
  [
    "lock-recovery-audit.yml",
    ["go run ./cmd/lock-recovery-audit --lock=wallstop-organization-builds --state-ref=lock-state"]
  ],
  [
    "merge-policy-audit.yml",
    [
      "bash tools/workflows/merge-policy-audit.sh resolve-scope",
      'go run ./cmd/audit-merge-policy --policy unity-enrollment-policy.json --expectations merge-policy-expectations.json --output "${RUNNER_TEMP}/merge-policy-audit.json"',
      'go run ./cmd/sync-merge-policy-issue --audit "${RUNNER_TEMP}/merge-policy-audit.json"',
      "bash tools/workflows/merge-policy-audit.sh record-counts"
    ]
  ],
  [
    "onboard-unity-repository.yml",
    [
      "bash tools/workflows/onboard-unity-repository.sh reject-untrusted-request",
      "bash tools/workflows/onboard-unity-repository.sh validate-request",
      "bash tools/workflows/onboard-unity-repository.sh verify-target",
      "bash tools/workflows/onboard-unity-repository.sh update-policy",
      "bash tools/workflows/onboard-unity-repository.sh open-pr"
    ]
  ],
  [
    "request-unity-repository-onboarding.yml",
    [
      "bash tools/workflows/request-unity-repository-onboarding.sh validate-ref",
      "bash tools/workflows/request-unity-repository-onboarding.sh write-request"
    ]
  ],
  [
    "repin-consumer-locks.yml",
    [
      "bash tools/workflows/repin-consumer-locks.sh resolve-scope",
      "bash tools/workflows/repin-consumer-locks.sh repin-consumers"
    ]
  ],
  [
    "request-unity-enrollment-audit.yml",
    ['echo "The completed request triggers the secret-bearing audit from the trusted default-branch workflow."']
  ],
  [
    "unity-enrollment-audit.yml",
    [
      "bash tools/workflows/unity-enrollment-audit.sh resolve-scope",
      "bash tools/workflows/unity-enrollment-audit.sh clone-consumers",
      'go run ./cmd/audit-unity-enrollment --policy unity-enrollment-policy.json --repositories-root .policy-consumers --output "${RUNNER_TEMP}/unity-enrollment-audit.json"',
      "bash tools/workflows/unity-enrollment-audit.sh revalidate-heads",
      'go run ./cmd/sync-unity-enrollment-issue --audit "${RUNNER_TEMP}/unity-enrollment-audit.json"',
      "bash tools/workflows/unity-enrollment-audit.sh record-counts"
    ]
  ],
  ["openai-review.yml", []],
  ["recover-build-lock.yml", []],
  [
    "reaper-delivery-audit.yml",
    ["go run ./cmd/reaper-delivery-audit --workflow=reap-stale-locks.yml --max-delivery-delay=30m --max-run-duration=15m"]
  ],
  ["reap-stale-locks.yml", []]
]);
const expectedActionlintModule = "github.com/rhysd/actionlint";
const expectedActionlintCommand = `${expectedActionlintModule}/cmd/actionlint`;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readWorkflow(name) {
  return fs.readFileSync(path.join(workflowsRoot, name), "utf8");
}

function readWorkflowScript(name) {
  return fs.readFileSync(path.join(workflowScriptsRoot, name), "utf8");
}

function workflowJobLogic(jobText) {
  const scripts = [...jobText.matchAll(/\bbash (tools\/workflows\/([A-Za-z0-9_.-]+\.sh))\b/g)]
    .map((match) => readWorkflowScript(match[2]));
  return [...scripts, jobText].join("\n");
}

function listWorkflows() {
  return fs
    .readdirSync(workflowsRoot, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
    .map((entry) => entry.name);
}

test("all remote workflow actions are pinned to immutable commit SHAs", () => {
  for (const workflowName of listWorkflows()) {
    const workflow = readWorkflow(workflowName);
    for (const match of workflow.matchAll(/^\s*uses:\s*([^\s#]+)(?:\s+#.*)?$/gm)) {
      const reference = match[1];
      if (reference.startsWith("./")) continue;
      assert.match(
        reference,
        /^[^/@\s]+\/[^/@\s]+(?:\/[^@\s]+)?@[a-f0-9]{40}$/,
        `${workflowName} must pin ${reference} to a full immutable commit SHA`
      );
    }
  }
});

test("workflow checkouts persist no credentials, except the documented release checkout", () => {
  for (const workflowName of listWorkflows()) {
    const workflow = readWorkflow(workflowName);
    // Split the file at every YAML list item. A checkout step is then one
    // segment from its `- name:` marker to the next list item, so a flag can
    // never be counted for a different step.
    const stepBlocks = [];
    let current = [];
    for (const line of workflow.split("\n")) {
      if (/^\s*-\s/.test(line)) {
        stepBlocks.push(current);
        current = [line];
      } else {
        current.push(line);
      }
    }
    stepBlocks.push(current);
    const checkoutBlocks = stepBlocks
      .filter((lines) => lines.some((line) => /^\s*uses:\s*actions\/checkout@[a-f0-9]{40}/.test(line)))
      .map((lines) => lines.join("\n"));
    if (workflowName === "auto-release.yml") {
      // semantic-release pushes tags and the v1 alias through the
      // authenticated origin that actions/checkout configures. This is the
      // one documented exception; every other checkout drops the token.
      assert.equal(checkoutBlocks.length, 1, `${workflowName} keeps its single documented checkout`);
      assert.doesNotMatch(
        checkoutBlocks[0],
        /persist-credentials:/,
        `${workflowName} is the only workflow allowed to persist checkout credentials`
      );
      continue;
    }
    for (const block of checkoutBlocks) {
      assert.match(
        block,
        /^\s*persist-credentials:\s*false\s*$/m,
        `${workflowName} must set persist-credentials: false on every actions/checkout step`
      );
    }
  }
});

function listPolicyTextFiles(root = repoRoot) {
  return childProcess
    .execFileSync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { cwd: root, encoding: "utf8" }
    )
    .split("\0")
    .filter(Boolean)
    .filter((file) => policyTextExtensions.has(path.extname(file).toLowerCase()))
    .map((file) => path.join(root, file))
    .filter((file) => fs.existsSync(file));
}

test("policy text inventory includes untracked files and omits deleted tracked files", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "policy-text-files-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  childProcess.execFileSync("git", ["init", "-q"], { cwd: root });
  fs.writeFileSync(path.join(root, "tracked.js"), "tracked\n");
  fs.writeFileSync(path.join(root, "deleted.md"), "deleted\n");
  childProcess.execFileSync("git", ["add", "."], { cwd: root });
  fs.rmSync(path.join(root, "deleted.md"));
  fs.writeFileSync(path.join(root, "untracked.yml"), "untracked\n");
  fs.writeFileSync(path.join(root, "script.sh"), "shell\n");
  fs.writeFileSync(path.join(root, "ignored.txt"), "ignored extension\n");

  assert.deepEqual(
    listPolicyTextFiles(root).map((file) => path.basename(file)).sort(),
    ["script.sh", "tracked.js", "untracked.yml"]
  );
});

function stripYamlComment(value) {
  let quote = null;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];

    if (quote) {
      if (quote === "\"" && char === "\\") {
        index += 1;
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

function stripOptionalYamlQuotes(value) {
  const trimmed = value.trim();
  const quoted = /^(["'])(.*)\1$/.exec(trimmed);
  return quoted ? quoted[2] : trimmed;
}

function yamlScalarValue(value) {
  return stripOptionalYamlQuotes(stripYamlNodeDecorators(stripYamlComment(value)));
}

function yamlExplicitNodeValue(value) {
  const stripped = stripYamlNodeDecorators(stripYamlComment(value));
  const explicitNode = /^[?:][ \t]+(.+)$/.exec(stripped);
  return explicitNode ? stripYamlNodeDecorators(stripYamlComment(explicitNode[1])) : stripped;
}

function yamlMappingKeyValue(value) {
  return stripOptionalYamlQuotes(yamlExplicitNodeValue(value));
}

function stripYamlNodeDecorators(value) {
  let rest = value.trim();

  for (;;) {
    const decorator = /^(?:&[A-Za-z0-9_.-]+|!![A-Za-z0-9_.:/-]+|![A-Za-z0-9_.:/-]+|!<[^>]+>)(?:\s+|$)/.exec(rest);
    if (!decorator) {
      return rest;
    }
    rest = rest.slice(decorator[0].length).trimStart();
  }
}

function yamlNodeValue(value) {
  const stripped = stripYamlNodeDecorators(value);
  return stripped === value.trim() ? value.trim() : stripped;
}

function lineIndent(line) {
  return /^ */.exec(line)[0].length;
}

function isBlankLine(line) {
  return /^[ \t]*$/.test(line);
}

function isYamlBlockScalar(value) {
  return /^[|>](?:(?:[+-]?[1-9])|(?:[1-9][+-]?)|[+-])?\s*(?:#.*)?$/.test(value.trim());
}

function isBlankOrComment(line) {
  return /^[ \t]*(?:#.*)?$/.test(line);
}

function findMappingBlockEnd(lines, startIndex, parentIndent) {
  for (let index = startIndex; index < lines.length; index += 1) {
    if (!isBlankOrComment(lines[index]) && lineIndent(lines[index]) <= parentIndent) {
      return index;
    }
  }
  return lines.length;
}

function findBlockScalarEnd(lines, startIndex, parentIndent) {
  for (let index = startIndex; index < lines.length; index += 1) {
    if (!isBlankLine(lines[index]) && lineIndent(lines[index]) <= parentIndent) {
      return index;
    }
  }
  return lines.length;
}

function splitTopLevel(value) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = null;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];

    if (quote) {
      if (quote === "\"" && char === "\\") {
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }

    if (char === "\"" || char === "'") {
      quote = char;
      continue;
    }

    if (char === "[" || char === "{") {
      depth += 1;
      continue;
    }

    if (char === "]" || char === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }

    if (char === "," && depth === 0) {
      parts.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }

  const finalPart = value.slice(start).trim();
  if (finalPart || parts.length > 0) {
    parts.push(finalPart);
  }
  return parts.filter((part) => part.length > 0);
}

function findTopLevelColon(value) {
  let depth = 0;
  let quote = null;
  let tag = false;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];

    if (tag) {
      if (char === ">") {
        tag = false;
      }
      continue;
    }

    if (quote) {
      if (quote === "\"" && char === "\\") {
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }

    if (char === "\"" || char === "'") {
      quote = char;
      continue;
    }

    if (char === "!" && value[index + 1] === "<") {
      tag = true;
      index += 1;
      continue;
    }

    if (char === "[" || char === "{") {
      depth += 1;
      continue;
    }

    if (char === "]" || char === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }

    if (char === ":" && depth === 0) {
      return index;
    }
  }

  return -1;
}

function flowBalance(value) {
  let depth = 0;
  let quote = null;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];

    if (quote) {
      if (quote === "\"" && char === "\\") {
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }

    if (char === "\"" || char === "'") {
      quote = char;
      continue;
    }

    if (char === "[" || char === "{") {
      depth += 1;
      continue;
    }

    if (char === "]" || char === "}") {
      depth -= 1;
    }
  }

  return depth;
}

function collectFlowNodeText(lines, startIndex, endIndex, firstValue) {
  const collected = [firstValue];
  let depth = flowBalance(stripYamlFlowComments(collected.join("\n")));

  for (let index = startIndex + 1; depth > 0 && index < lines.length; index += 1) {
    const line = lines[index];
    if (index >= endIndex && !/^[}\]]/.test(stripYamlFlowComments(line).trimStart())) {
      break;
    }

    collected.push(line);
    depth = flowBalance(stripYamlFlowComments(collected.join("\n")));
  }

  return collected.join("\n").trimEnd();
}

function stripYamlFlowComments(value) {
  let quote = null;
  let result = "";

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];

    if (quote) {
      result += char;
      if (quote === "\"" && char === "\\") {
        index += 1;
        if (index < value.length) {
          result += value[index];
        }
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }

    if (char === "\"" || char === "'") {
      quote = char;
      result += char;
      continue;
    }

    if (char === "#" && (index === 0 || /[ \t]/.test(value[index - 1]))) {
      while (index < value.length && value[index] !== "\n" && value[index] !== "\r") {
        index += 1;
      }
      if (index < value.length) {
        result += value[index];
      }
      continue;
    }

    result += char;
  }

  return result.trim();
}

function parseFlowSequence(value) {
  const trimmed = stripYamlNodeDecorators(stripYamlFlowComments(value));
  if (flowBalance(trimmed) !== 0) {
    return null;
  }
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    return null;
  }

  const body = trimmed.slice(1, -1).trim();
  if (!body) {
    return [];
  }
  return splitTopLevel(body);
}

function parseFlowMapEntries(value) {
  const trimmed = stripYamlNodeDecorators(stripYamlFlowComments(value));
  if (flowBalance(trimmed) !== 0) {
    return null;
  }
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return null;
  }

  const body = trimmed.slice(1, -1).trim();
  if (!body) {
    return [];
  }

  const entries = [];
  for (const part of splitTopLevel(body)) {
    const colon = findTopLevelColon(part);
    if (colon === -1) {
      return null;
    }

    const rawKey = part.slice(0, colon).trim();
    entries.push({
      rawKey,
      key: yamlMappingKeyValue(rawKey),
      value: part.slice(colon + 1).trim()
    });
  }
  return entries;
}

function parseFlowMap(value) {
  const entries = parseFlowMapEntries(value);
  if (!entries) {
    return null;
  }

  const mapping = {};
  for (const entry of entries) {
    mapping[entry.key] = entry.value;
  }
  return mapping;
}

function normalizeYamlScalarMapValues(mapping) {
  return Object.fromEntries(Object.entries(mapping).map(([key, value]) => [key, yamlScalarValue(value)]));
}

function parseYamlKeyText(text) {
  const normalizedText = stripYamlNodeDecorators(text);
  if (normalizedText.startsWith("?")) {
    const body = normalizedText.slice(1).trimStart();
    const colon = findTopLevelColon(body);
    if (colon === -1) {
      const rawKey = `? ${body}`;
      return {
        rawKey,
        key: yamlMappingKeyValue(rawKey),
        value: "",
        explicit: true,
        explicitValueMissing: true
      };
    }

    const rawKey = `? ${body.slice(0, colon).trim()}`;
    return {
      rawKey,
      key: yamlMappingKeyValue(rawKey),
      value: yamlNodeValue(stripYamlComment(body.slice(colon + 1))),
      explicit: true,
      explicitValueMissing: false
    };
  }

  const entry = /^((?:"(?:[^"\\]|\\.)*"|'[^']*'|\*[A-Za-z0-9_.-]+|[A-Za-z0-9_.-]+)):[ \t]*(.*)$/.exec(normalizedText);
  if (!entry) {
    return null;
  }

  return {
    rawKey: entry[1],
    key: yamlScalarValue(entry[1]),
    value: yamlNodeValue(stripYamlComment(entry[2]))
  };
}

function explicitMappingValue(lines, startIndex, endIndex, parentIndent) {
  for (let index = startIndex; index < endIndex; index += 1) {
    const line = lines[index];
    if (isBlankOrComment(line)) {
      continue;
    }

    const indent = lineIndent(line);
    if (indent < parentIndent) {
      return null;
    }

    const value = yamlNodeValue(stripYamlComment(line.slice(indent)));
    const entry = /^:[ \t]*(.*)$/.exec(value);
    return entry ? { index, indent, value: yamlNodeValue(stripYamlComment(entry[1])) } : null;
  }
  return null;
}

function explicitMappingValueAfterLine(lines, index, endIndex, parentIndent) {
  const inlineEntry = /^:[ \t]*(.*)$/.exec(yamlNodeValue(stripYamlComment(lines[index].slice(lineIndent(lines[index])))));
  if (inlineEntry) {
    return {
      index,
      indent: lineIndent(lines[index]),
      value: yamlNodeValue(stripYamlComment(inlineEntry[1]))
    };
  }
  return explicitMappingValue(lines, index + 1, endIndex, parentIndent);
}

function parseYamlKeyLine(line) {
  const indent = lineIndent(line);
  const entry = parseYamlKeyText(line.slice(indent));
  return entry && { ...entry, index: null, indent };
}

function parseSequenceItem(line) {
  const item = /^( *)-(?:[ \t]+(.*))?$/.exec(line);
  if (!item) {
    return null;
  }

  return {
    index: null,
    indent: item[1].length,
    value: yamlNodeValue(stripYamlComment(item[2] || ""))
  };
}

function directMappingEntries(lines, startIndex, endIndex, parentIndent) {
  const firstChild = directChildValue(lines, startIndex, endIndex, parentIndent);
  if (firstChild && isFlowLike(firstChild.value)) {
    const entry = parseYamlKeyLine(lines[firstChild.index]);
    return entry && entry.indent === firstChild.indent ? [{ ...entry, index: firstChild.index }] : [];
  }

  let childIndent = null;
  for (let index = startIndex; index < endIndex; index += 1) {
    const line = lines[index];
    if (isBlankOrComment(line)) {
      continue;
    }

    const entry = parseYamlKeyLine(line);
    if (!entry || entry.indent <= parentIndent) {
      continue;
    }
    if (isFlowLike(entry.value)) {
      childIndent = childIndent === null ? entry.indent : Math.min(childIndent, entry.indent);
      break;
    }

    childIndent = childIndent === null ? entry.indent : Math.min(childIndent, entry.indent);
  }

  if (childIndent === null) {
    return [];
  }

  const entries = [];
  for (let index = startIndex; index < endIndex; index += 1) {
    const entry = parseYamlKeyLine(lines[index]);
    if (entry && entry.indent === childIndent) {
      const explicitValue =
        entry.explicit && entry.explicitValueMissing
          ? explicitMappingValue(lines, index + 1, endIndex, entry.indent)
          : null;
      entries.push({
        ...entry,
        index,
        value: explicitValue ? explicitValue.value : entry.value,
        valueIndex: explicitValue ? explicitValue.index : index,
        valueIndent: explicitValue ? explicitValue.indent : entry.indent
      });
    }
  }
  return entries;
}

function directSequenceItems(lines, startIndex, endIndex, parentIndent) {
  let childIndent = null;
  for (let index = startIndex; index < endIndex; index += 1) {
    const line = lines[index];
    if (isBlankOrComment(line)) {
      continue;
    }

    const item = parseSequenceItem(line);
    if (!item || item.indent <= parentIndent) {
      continue;
    }
    if (isFlowLike(item.value)) {
      childIndent = childIndent === null ? item.indent : Math.min(childIndent, item.indent);
      break;
    }

    childIndent = childIndent === null ? item.indent : Math.min(childIndent, item.indent);
  }

  if (childIndent === null) {
    return [];
  }

  const items = [];
  for (let index = startIndex; index < endIndex; index += 1) {
    const item = parseSequenceItem(lines[index]);
    if (item && item.indent === childIndent) {
      items.push({ ...item, index });
    }
  }
  return items;
}

function directChildValue(lines, startIndex, endIndex, parentIndent) {
  for (let index = startIndex; index < endIndex; index += 1) {
    const line = lines[index];
    if (isBlankOrComment(line)) {
      continue;
    }

    const indent = lineIndent(line);
    if (indent <= parentIndent) {
      return null;
    }

    return {
      index,
      indent,
      value: yamlNodeValue(stripYamlComment(line.slice(indent)))
    };
  }
  return null;
}

function blockText(lines, startIndex, endIndex) {
  return lines.slice(startIndex, endIndex).join("\n");
}

function isFlowSequenceLike(value) {
  return stripYamlNodeDecorators(stripYamlComment(value)).startsWith("[");
}

function isFlowMapLike(value) {
  return stripYamlNodeDecorators(stripYamlComment(value)).startsWith("{");
}

function isFlowLike(value) {
  const stripped = stripYamlNodeDecorators(stripYamlComment(value));
  return stripped.startsWith("[") || stripped.startsWith("{");
}

function isYamlAlias(value) {
  return /^\*[A-Za-z0-9_.-]+$/.test(yamlExplicitNodeValue(value));
}

function findTopLevelMappingEntry(lines, key) {
  for (let index = 0; index < lines.length; index += 1) {
    if (isBlankOrComment(lines[index]) || lineIndent(lines[index]) !== 0) {
      continue;
    }

    const entry = parseYamlKeyLine(lines[index]);
    if (entry && entry.key === key) {
      const explicitValue =
        entry.explicit && entry.explicitValueMissing ? explicitMappingValue(lines, index + 1, lines.length, entry.indent) : null;
      return {
        ...entry,
        index,
        value: explicitValue ? explicitValue.value : entry.value,
        valueIndex: explicitValue ? explicitValue.index : index,
        valueIndent: explicitValue ? explicitValue.indent : entry.indent
      };
    }
  }
  return null;
}

function mappingValueBlock(lines, entry) {
  const valueIndex = entry.valueIndex ?? entry.index;
  const valueIndent = entry.valueIndent ?? entry.indent;
  const childStart = valueIndex === entry.index ? entry.index + 1 : valueIndex + 1;
  const childIndent = valueIndex === entry.index ? entry.indent : valueIndent;
  return {
    end: findMappingBlockEnd(lines, childStart, childIndent),
    indent: childIndent,
    start: childStart
  };
}

function permissionsFromFlowMap(value) {
  const flowMap = parseFlowMap(value);
  if (!flowMap) {
    return null;
  }

  const permissions = new Map();
  for (const [name, level] of Object.entries(flowMap)) {
    const permissionLevel = permissionLevelFromScalar(level);
    if (!permissionLevel) {
      return new Map();
    }
    permissions.set(name, permissionLevel);
  }
  return permissions;
}

function permissionLevelFromScalar(value) {
  const level = yamlScalarValue(value);
  return /^(?:read|write|none)$/.test(level) ? level : null;
}

function permissionsFromBlock(text, indent) {
  const lines = text.split(/\r?\n/);
  let declaration = null;
  for (const [index, line] of lines.entries()) {
    const entry = parseYamlKeyLine(line);
    if (entry && entry.indent === indent && entry.key === "permissions") {
      const explicitValue =
        entry.explicit && entry.explicitValueMissing ? explicitMappingValue(lines, index + 1, lines.length, entry.indent) : null;
      declaration = {
        ...entry,
        index,
        value: explicitValue ? explicitValue.value : entry.value,
        valueIndex: explicitValue ? explicitValue.index : index,
        valueIndent: explicitValue ? explicitValue.indent : entry.indent
      };
      break;
    }
  }

  if (!declaration) {
    return null;
  }

  const value = declaration.value;
  if (value) {
    const scalar = yamlScalarValue(value);
    if (scalar === "write-all") {
      return new Map([["*", "write"]]);
    }
    if (scalar === "read-all") {
      return new Map([["*", "read"]]);
    }

    const flowMap = permissionsFromFlowMap(value);
    return flowMap || new Map();
  }

  const block = mappingValueBlock(lines, declaration);
  const blockEnd = block.end;
  const child = directChildValue(lines, block.start, blockEnd, block.indent);
  if (child && isFlowMapLike(child.value)) {
    const flowText = collectFlowNodeText(lines, child.index, blockEnd, child.value);
    return permissionsFromFlowMap(flowText) || new Map();
  }

  const entries = directMappingEntries(lines, block.start, blockEnd, block.indent);
  if (entries.length === 0) {
    return new Map();
  }

  const permissions = new Map();
  for (const entry of entries) {
    const permissionLevel = permissionLevelFromScalar(entry.value);
    if (!permissionLevel) {
      return new Map();
    }
    permissions.set(entry.key, permissionLevel);
  }
  return permissions;
}

function hasPermission(permissions, name, required) {
  if (!permissions) {
    return false;
  }
  const level = permissions.get(name) || permissions.get("*") || "none";
  return level === required || (required === "read" && level === "write");
}

function hasEffectivePermission(workflowText, jobText, name, required) {
  if (/^<unparsed-flow-jobs>\n/.test(jobText)) {
    return false;
  }

  const jobHeader = jobText.split(/\r?\n/).find((line) => !isBlankOrComment(line));
  const jobPermissions = permissionsFromBlock(jobText, jobHeader ? lineIndent(jobHeader) + 2 : 4);
  if (jobPermissions) {
    return hasPermission(jobPermissions, name, required);
  }
  return hasPermission(permissionsFromBlock(workflowText, 0), name, required);
}

function workflowHasTrigger(text, trigger) {
  const lines = text.split(/\r?\n/);
  const onEntry = findTopLevelMappingEntry(lines, "on");
  if (!onEntry) {
    return false;
  }

  if (onEntry.value) {
    const valueIndex = onEntry.valueIndex ?? onEntry.index;
    const valueIndent = onEntry.valueIndent ?? onEntry.indent;
    const onEnd = findMappingBlockEnd(lines, valueIndex + 1, valueIndent);
    const onValue = isFlowLike(onEntry.value) ? collectFlowNodeText(lines, valueIndex, onEnd, onEntry.value) : onEntry.value;
    const flowMap = parseFlowMap(onValue);
    if (flowMap) {
      return Object.prototype.hasOwnProperty.call(flowMap, trigger);
    }

    const flowSequence = parseFlowSequence(onValue);
    if (flowSequence) {
      return flowSequence.some((item) => yamlScalarValue(item) === trigger);
    }

    return yamlScalarValue(onValue) === trigger;
  }

  const onBlock = mappingValueBlock(lines, onEntry);
  const onEnd = onBlock.end;
  const mappingEntries = directMappingEntries(lines, onBlock.start, onEnd, onBlock.indent);
  const sequenceItems = directSequenceItems(lines, onBlock.start, onEnd, onBlock.indent);
  if (mappingEntries.length > 0 || sequenceItems.length > 0) {
    return (
      mappingEntries.some((entry) => entry.key === trigger) ||
      sequenceItems.some((item) => yamlScalarValue(item.value) === trigger)
    );
  }

  const child = directChildValue(lines, onBlock.start, onEnd, onBlock.indent);
  if (!child) {
    return false;
  }

  const childText = blockText(lines, child.index, onEnd);
  const flowMap = parseFlowMap(childText);
  if (flowMap) {
    return Object.prototype.hasOwnProperty.call(flowMap, trigger);
  }

  const flowSequence = parseFlowSequence(childText);
  if (flowSequence) {
    return flowSequence.some((item) => yamlScalarValue(item) === trigger);
  }

  return true;
}

function workflowConcurrency(text) {
  const lines = text.split(/\r?\n/);
  const concurrencyEntry = findTopLevelMappingEntry(lines, "concurrency");
  if (!concurrencyEntry) {
    return null;
  }

  if (concurrencyEntry.value) {
    const valueIndex = concurrencyEntry.valueIndex ?? concurrencyEntry.index;
    const valueIndent = concurrencyEntry.valueIndent ?? concurrencyEntry.indent;
    const end = findMappingBlockEnd(lines, valueIndex + 1, valueIndent);
    const value = isFlowLike(concurrencyEntry.value)
      ? collectFlowNodeText(lines, valueIndex, end, concurrencyEntry.value)
      : concurrencyEntry.value;
    const flowMap = parseFlowMap(value);
    return flowMap ? normalizeYamlScalarMapValues(flowMap) : { group: value };
  }

  const concurrency = {};
  const concurrencyBlock = mappingValueBlock(lines, concurrencyEntry);
  const end = concurrencyBlock.end;
  for (const entry of directMappingEntries(lines, concurrencyBlock.start, end, concurrencyBlock.indent)) {
    concurrency[entry.key] = yamlScalarValue(entry.value);
  }
  if (Object.keys(concurrency).length > 0) {
    return concurrency;
  }

  const child = directChildValue(lines, concurrencyBlock.start, end, concurrencyBlock.indent);
  if (!child) {
    return concurrency;
  }
  const flowMap = parseFlowMap(blockText(lines, child.index, end));
  return flowMap ? normalizeYamlScalarMapValues(flowMap) : {};
}

function hasStableConcurrencyGroup(concurrency) {
  if (!concurrency || !concurrency.group) {
    return false;
  }

  const group = yamlScalarValue(concurrency.group);
  return /^[A-Za-z0-9_.-]+$/.test(group) || /^\$\{\{\s*github\.workflow\s*\}\}$/.test(group);
}

function jobSections(text) {
  const lines = text.split(/\r?\n/);
  const jobsEntry = findTopLevelMappingEntry(lines, "jobs");
  if (!jobsEntry) {
    return [];
  }
  if (jobsEntry.value) {
    const valueIndex = jobsEntry.valueIndex ?? jobsEntry.index;
    const valueIndent = jobsEntry.valueIndent ?? jobsEntry.indent;
    const jobsEnd = findMappingBlockEnd(lines, valueIndex + 1, valueIndent);
    const value = isFlowMapLike(jobsEntry.value) ? collectFlowNodeText(lines, valueIndex, jobsEnd, jobsEntry.value) : jobsEntry.value;
    return [{ name: unparsedJobsName, text: `${unparsedJobsName}\n${value}` }];
  }

  const jobsBlock = mappingValueBlock(lines, jobsEntry);
  const jobsEnd = jobsBlock.end;
  const starts = directMappingEntries(lines, jobsBlock.start, jobsEnd, jobsBlock.indent);
  if (starts.length === 0) {
    const child = directChildValue(lines, jobsBlock.start, jobsEnd, jobsBlock.indent);
    return child ? [{ name: unparsedJobsName, text: `${unparsedJobsName}\n${blockText(lines, child.index, jobsEnd)}` }] : [];
  }
  if (starts.length === 1 && isFlowMapLike(starts[0].value)) {
    return [{ name: unparsedJobsName, text: `${unparsedJobsName}\n${blockText(lines, starts[0].index, jobsEnd)}` }];
  }

  return starts.map((start, index) => {
    const next = starts[index + 1];
    const end = next ? next.index : jobsEnd;
    const child = directChildValue(lines, start.index + 1, end, start.indent);
    const unparsedFlowBody = isFlowMapLike(start.value) || (child && isFlowMapLike(child.value));
    const jobText = lines.slice(start.index, end).join("\n");
    return {
      name: start.key,
      text: unparsedFlowBody ? `${unparsedJobsName}\n${jobText}` : jobText
    };
  });
}

function collectRunScript(lines, index, parentIndent, value) {
  if (isYamlAlias(value)) {
    return {
      section: { line: index + 1, text: blockText(lines, 0, lines.length) },
      nextIndex: index + 1
    };
  }

  if (!isYamlBlockScalar(value)) {
    return {
      section: { line: index + 1, text: stripOptionalYamlQuotes(value) },
      nextIndex: index + 1
    };
  }

  const nextIndex = findBlockScalarEnd(lines, index + 1, parentIndent);
  return {
    section: { line: index + 1, text: lines.slice(index + 1, nextIndex).join("\n") },
    nextIndex
  };
}

function collectRunScriptsFromFlowSteps(value, line, sections, fallbackText = value) {
  const items = parseFlowSequence(value);
  if (!items) {
    return false;
  }

  for (const item of items) {
    if (isYamlAlias(item)) {
      sections.push({ line, text: fallbackText });
      continue;
    }

    const flowStep = parseFlowMap(item);
    if (flowStep && Object.prototype.hasOwnProperty.call(flowStep, "run")) {
      sections.push({ line, text: isYamlAlias(flowStep.run) ? value : yamlScalarValue(flowStep.run) });
    }
  }
  return true;
}

function collectRunScriptFromStepItem(lines, item, stepEnd, sections) {
  if (isYamlAlias(item.value)) {
    sections.push({ line: item.index + 1, text: blockText(lines, 0, lines.length) });
    return;
  }

  let propertyStart = item.index + 1;
  const inlineFlowStep = parseFlowMap(item.value);
  if (inlineFlowStep) {
    if (Object.prototype.hasOwnProperty.call(inlineFlowStep, "run")) {
      sections.push({ line: item.index + 1, text: yamlScalarValue(inlineFlowStep.run) });
    }
    return;
  }

  const inlineEntry = parseYamlKeyText(item.value);
  if (inlineEntry) {
    const inlineEntryIndent = item.indent + 2;
    if (inlineEntry.key === "run") {
      const explicitValue =
        inlineEntry.explicit && inlineEntry.explicitValueMissing
          ? explicitMappingValue(lines, item.index + 1, stepEnd, item.indent)
          : null;
      const result = collectRunScript(
        lines,
        explicitValue ? explicitValue.index : item.index,
        explicitValue ? explicitValue.indent : inlineEntryIndent,
        explicitValue ? explicitValue.value : inlineEntry.value
      );
      sections.push(result.section);
      return;
    }

    if (isYamlBlockScalar(inlineEntry.value)) {
      propertyStart = findBlockScalarEnd(lines, item.index + 1, inlineEntryIndent);
    }
  }

  for (const entry of directMappingEntries(lines, propertyStart, stepEnd, item.indent)) {
    if (entry.key !== "run") {
      continue;
    }

    const result = collectRunScript(lines, entry.valueIndex ?? entry.index, entry.valueIndent ?? entry.indent, entry.value);
    sections.push(result.section);
  }
}

function collectRunScriptsFromStepsBlock(lines, startIndex, endIndex, stepsIndent, sections) {
  const stepItems = directSequenceItems(lines, startIndex, endIndex, stepsIndent);
  for (const [index, item] of stepItems.entries()) {
    const next = stepItems[index + 1];
    collectRunScriptFromStepItem(lines, item, next ? next.index : endIndex, sections);
  }
}

function runScriptSections(text) {
  const lines = text.split(/\r?\n/);
  const sections = [];
  const jobsEntry = findTopLevelMappingEntry(lines, "jobs");
  if (!jobsEntry) {
    return sections;
  }
  if (jobsEntry.value) {
    const valueIndex = jobsEntry.valueIndex ?? jobsEntry.index;
    const valueIndent = jobsEntry.valueIndent ?? jobsEntry.indent;
    const jobsEnd = findMappingBlockEnd(lines, valueIndex + 1, valueIndent);
    const value = isFlowMapLike(jobsEntry.value) ? collectFlowNodeText(lines, valueIndex, jobsEnd, jobsEntry.value) : jobsEntry.value;
    return [{ line: valueIndex + 1, text: value }];
  }

  const jobsBlock = mappingValueBlock(lines, jobsEntry);
  const jobsEnd = jobsBlock.end;
  const jobEntries = directMappingEntries(lines, jobsBlock.start, jobsEnd, jobsBlock.indent);
  if (jobEntries.length === 0) {
    const child = directChildValue(lines, jobsBlock.start, jobsEnd, jobsBlock.indent);
    return child ? [{ line: child.index + 1, text: blockText(lines, child.index, jobsEnd) }] : sections;
  }
  if (jobEntries.length === 1 && isFlowMapLike(jobEntries[0].value)) {
    return [{ line: jobEntries[0].index + 1, text: blockText(lines, jobEntries[0].index, jobsEnd) }];
  }

  for (const job of jobEntries) {
    const jobEnd = findMappingBlockEnd(lines, job.index + 1, job.indent);
    const jobChild = directChildValue(lines, job.index + 1, jobEnd, job.indent);
    if (isFlowMapLike(job.value) || (jobChild && isFlowMapLike(jobChild.value))) {
      sections.push({ line: job.index + 1, text: blockText(lines, job.index, jobEnd) });
      continue;
    }

    for (const entry of directMappingEntries(lines, job.index + 1, jobEnd, job.indent)) {
      if (entry.key !== "steps") {
        continue;
      }

      const stepsEnd = findMappingBlockEnd(lines, entry.index + 1, entry.indent);
      if (isYamlAlias(entry.value)) {
        sections.push({ line: entry.index + 1, text });
        continue;
      }

      const entryValue = isFlowSequenceLike(entry.value) ? collectFlowNodeText(lines, entry.index, stepsEnd, entry.value) : entry.value;
      if (collectRunScriptsFromFlowSteps(entryValue, entry.index + 1, sections, text)) {
        continue;
      }

      const child = directChildValue(lines, entry.index + 1, stepsEnd, entry.indent);
      if (child && isYamlAlias(child.value)) {
        sections.push({ line: child.index + 1, text });
        continue;
      }

      const childText = child ? blockText(lines, child.index, stepsEnd) : "";
      if (child && collectRunScriptsFromFlowSteps(childText, child.index + 1, sections, text)) {
        continue;
      }
      if (child && isFlowSequenceLike(child.value)) {
        sections.push({ line: child.index + 1, text: childText });
        continue;
      }

      collectRunScriptsFromStepsBlock(lines, entry.index + 1, Math.min(stepsEnd, jobEnd), entry.indent, sections);
    }
  }

  return sections;
}

function nestedScalarMap(lines, entry, endIndex) {
  if (entry.value) {
    const flowMap = parseFlowMap(entry.value);
    return flowMap ? normalizeYamlScalarMapValues(flowMap) : {};
  }

  const block = mappingValueBlock(lines, entry);
  const nestedEnd = Math.min(block.end, endIndex);
  const values = {};
  for (const child of directMappingEntries(lines, block.start, nestedEnd, block.indent)) {
    values[child.key] = yamlScalarValue(child.value);
  }
  return values;
}

function workflowStepProperty(lines, entry, stepEnd) {
  if (entry.key === "with" || entry.key === "env") {
    return nestedScalarMap(lines, entry, stepEnd);
  }
  return entry.value ? yamlScalarValue(entry.value) : nestedScalarMap(lines, entry, stepEnd);
}

function workflowStepMap(lines, item, stepEnd) {
  const step = { line: item.index + 1 };
  const inlineFlowStep = parseFlowMap(item.value);
  if (inlineFlowStep) {
    return { ...step, ...normalizeYamlScalarMapValues(inlineFlowStep) };
  }

  const inlineEntry = parseYamlKeyText(item.value);
  if (inlineEntry) {
    step[inlineEntry.key] = yamlScalarValue(inlineEntry.value);
  }

  for (const entry of directMappingEntries(lines, item.index + 1, stepEnd, item.indent)) {
    step[entry.key] = workflowStepProperty(lines, entry, stepEnd);
  }
  return step;
}

function workflowJobStepMaps(text, jobName) {
  const lines = text.split(/\r?\n/);
  const jobsEntry = findTopLevelMappingEntry(lines, "jobs");
  assert.ok(jobsEntry, "workflow must define a top-level jobs block");

  const jobsBlock = mappingValueBlock(lines, jobsEntry);
  const jobEntries = directMappingEntries(lines, jobsBlock.start, jobsBlock.end, jobsBlock.indent);
  const jobIndex = jobEntries.findIndex((entry) => entry.key === jobName);
  assert.notEqual(jobIndex, -1, `workflow must define job ${jobName}`);

  const job = jobEntries[jobIndex];
  const jobEnd = jobEntries[jobIndex + 1] ? jobEntries[jobIndex + 1].index : jobsBlock.end;
  const stepsEntry = directMappingEntries(lines, job.index + 1, jobEnd, job.indent).find((entry) => entry.key === "steps");
  assert.ok(stepsEntry, `job ${jobName} must define steps`);

  const stepsEnd = Math.min(findMappingBlockEnd(lines, stepsEntry.index + 1, stepsEntry.indent), jobEnd);
  const stepItems = directSequenceItems(lines, stepsEntry.index + 1, stepsEnd, stepsEntry.indent);
  return stepItems.map((item, index) => workflowStepMap(lines, item, stepItems[index + 1]?.index || stepsEnd));
}

function isGithubReleasePlugin(plugin) {
  return plugin === "@semantic-release/github" || (Array.isArray(plugin) && plugin[0] === "@semantic-release/github");
}

test("all checked GitHub workflows expose expected parsable jobs", () => {
  assert.deepEqual(listWorkflows().sort(), [...expectedWorkflowJobs.keys()].sort());

  for (const [workflow, expectedJobs] of expectedWorkflowJobs) {
    assert.deepEqual(
      jobSections(readWorkflow(workflow)).map((job) => job.name),
      expectedJobs,
      `${workflow} must keep expected job structure visible to repository policy tests`
    );
  }
});

test("native canary jobs keep the same typed cleanup sequence and an exact fallback identity", () => {
  const text = readWorkflow("qualify-native-unity-license.yml");
  const macos = workflowJobStepMaps(text, "macos");
  const linux = workflowJobStepMaps(text, "linux");
  const comparableSteps = (steps) => steps.map((step) => ({ ...step, line: 0 }));
  assert.deepEqual(comparableSteps(macos), comparableSteps(linux));
  assert.equal(workflowHasTrigger(text, "workflow_dispatch"), true);
  assert.equal(workflowHasTrigger(text, "pull_request"), false);
  assert.equal(workflowHasTrigger(text, "push"), false);
  const preflight = macos.find((step) => step.uses === "./.github/actions/native-unity-preflight");
  assert.ok(preflight, "native preflight must use the runner-owned action runtime");
  assert.equal(preflight.env, undefined);
  assert.deepEqual(preflight.with, {
    platform: "${{ inputs.platform }}",
    "browser-storage-probe": "${{ inputs.browser-storage-probe }}"
  });
  const source = macos.find((step) => step.name === "Check out the reviewed BrowserStorage sources");
  assert.equal(source.if, "inputs.browser-storage-probe");
  assert.equal(source.with.repository, "Ambiguous-Interactive/unity-helpers");
  assert.equal(source.with.ref, "9da182199e29e294f60282cbd4c834aaddcaab64");
  assert.equal(source.with["sparse-checkout"], [
    "Runtime/Core/Helper/BrowserStorage.cs", "Runtime/Core/Helper/LinuxEditorPlayerPrefs.cs",
    "Runtime/Core/Helper/MacEditorPlayerPrefs.cs"
  ].join("\\n"));
  assert.equal(source.with["persist-credentials"], "false");
  assert.ok(macos.indexOf(preflight) < macos.findIndex((step) => step.id === "lock"));
  assert.equal(macos.some((step) => step.uses?.startsWith("actions/setup-node@")), false);
  const lock = macos.find((step) => step.id === "lock");
  const canary = macos.find((step) => step.id === "canary");
  const release = macos.find((step) => step.id === "release");
  assert.equal(lock.if, "steps.native-preflight.outputs.ready == 'true'");
  assert.equal(lock.with["lock-name"], "wallstop-organization-builds");
  assert.equal(lock.with["require-resource-lifecycle"], "true");
  assert.equal(canary.uses, "./.github/actions/native-unity-license-canary");
  assert.match(canary.if, /!cancelled\(\).*steps\.lock\.outputs\.acquired == 'true'/);
  assert.equal(release.if, "always()");
  assert.equal(release.with["holder-id"], "${{ steps.lock.outputs.holder-id }}");
  assert.equal(macos.at(-1).uses, "./.github/actions/require-confirmed-unity-cleanup");
  const fallback = workflowJobStepMaps(text, "fallback").find((step) => step.id === "release");
  assert.equal(fallback.with["holder-id"],
    "${{ format('{0}:{1}:{2}:default', github.repository, github.run_id, inputs.platform) }}");
  assert.equal(fallback.with["runner-id"], "${{ runner.name }}");
  assert.equal(fallback.with["resource-cleanup-status"], "unknown");
});

test("every CI job has a bounded runtime", () => {
  const jobs = jobSections(readWorkflow("ci.yml"));

  for (const job of jobs) {
    const lines = job.text.split(/\r?\n/);
    const properties = new Map(
      directMappingEntries(lines, 1, lines.length, lineIndent(lines[0]))
        .map((entry) => [entry.key, yamlScalarValue(entry.value)])
    );

    assert.equal(
      properties.get("timeout-minutes"),
      "15",
      `ci.yml job ${job.name} must fail within the reviewed 15-minute budget`
    );
  }
});

test("only CI validation fetches release tags and requires them in the fast tests", () => {
  const text = readWorkflow("ci.yml");
  const steps = workflowJobStepMaps(text, "validate");
  const checkout = steps.find((step) => step.name === "Checkout");
  const tests = steps.find((step) => step.name === "Run fast action tests");

  assert.match(checkout.uses, /^actions\/checkout@[a-f0-9]{40}$/);
  assert.equal(checkout.with["persist-credentials"], "false");
  assert.equal(checkout.with["fetch-depth"] ?? "1", "1");
  assert.equal(checkout.with["fetch-tags"], "true");
  assert.equal(tests.env?.REQUIRE_RELEASE_TAGS, "true");
  assert.equal(text.match(/^\s*fetch-tags:/gm).length, 1);
  assert.equal(text.match(/^\s*REQUIRE_RELEASE_TAGS:/gm).length, 1);
  assert.doesNotMatch(readWorkflow("devcontainer.yml"), /fetch-tags:|REQUIRE_RELEASE_TAGS:/);
});

test("CI installs a pinned ShellCheck release within a step budget", () => {
  const text = readWorkflow("ci.yml");
  const steps = workflowJobStepMaps(text, "validate");
  const install = steps.find((step) => step.name === "Install ShellCheck");
  const automation = readWorkflowScript("ci.sh");

  assert.ok(install, "ci.yml must keep a named ShellCheck installation step");
  assert.equal(install["timeout-minutes"], "5");
  assert.equal(install.run, "bash tools/workflows/ci.sh install-shellcheck");
  assert.match(automation, /shellcheck_version="v0\.11\.0"/);
  assert.match(automation, /8c3be12b05d5c177a04c29e3c78ce89ac86f1595681cab149b65b97c4e227198/);
  assert.match(automation, /12b331c1d2db6b9eb13cfca64306b1b157a86eb69db83023e261eaa7e7c14588/);
  assert.match(automation, /curl[^\n]*--retry-max-time 240[^\n]*--connect-timeout 10[^\n]*--max-time 60/);
  assert.match(automation, /sha256sum --check --status/);
  assert.doesNotMatch(text, /apt-get/);
});

function runScriptSignature(section) {
  return section.text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join("\n");
}

test("workflow run script scanner covers every expected workflow run step", () => {
  assert.deepEqual(listWorkflows().sort(), [...expectedWorkflowRunScriptSignatures.keys()].sort());

  for (const [workflow, expectedSignatures] of expectedWorkflowRunScriptSignatures) {
    assert.deepEqual(
      runScriptSections(readWorkflow(workflow)).map(runScriptSignature),
      expectedSignatures,
      `${workflow} run-script policy coverage must stay aligned with checked workflow run steps`
    );
  }
});

test("workflows delegate multiline command programs unless checkout would cross a privileged trust boundary", () => {
  const exceptions = [];
  for (const workflow of listWorkflows()) {
    for (const section of runScriptSections(readWorkflow(workflow))) {
      if (section.text.includes("\n") && workflow === "dependabot-auto-merge.yml") {
        exceptions.push(`${workflow}:${section.line}`);
        continue;
      }
      assert.equal(
        section.text.includes("\n"),
        false,
        `${workflow}:${section.line} embeds a multiline command program; move it to a repository-owned script`
      );
    }
  }
  assert.equal(exceptions.length, 3, "only the three no-checkout pull_request_target commands may remain multiline");
});

test("Dx Unity audit checks the consumer's current default branch", () => {
  const steps = workflowJobStepMaps(readWorkflow("dx-unity-automation-audit.yml"), "audit");
  const checkout = steps.find((step) => step.name === "Checkout current DxMessaging default branch");

  assert.ok(checkout, "Dx audit must keep an explicit consumer checkout step");
  assert.match(checkout.uses, /^actions\/checkout@[a-f0-9]{40}$/);
  assert.equal(checkout.with.repository, "Ambiguous-Interactive/DxMessaging");
  assert.equal(checkout.with.path, ".policy-consumers/DxMessaging");
  assert.equal(Object.hasOwn(checkout.with, "ref"), false, "checkout must follow the repository's current default branch");
});

test("organization Unity enrollment audit is exact, read-only, and fail closed", () => {
  const text = readWorkflow("unity-enrollment-audit.yml");
  const automation = readWorkflowScript("unity-enrollment-audit.sh");
  const requestText = readWorkflow("request-unity-enrollment-audit.yml");
  const job = jobSections(text).find((candidate) => candidate.name === "audit");
  const steps = workflowJobStepMaps(text, "audit");
  const scope = steps.find((step) => step.name === "Resolve exact reader scope from reviewed registry");
  const token = steps.find((step) => step.name === "Mint exact repository-scoped reader token");
  const checkout = steps.find((step) => step.name === "Checkout reviewed repository default branches");
  const audit = steps.find((step) => step.name === "Audit exact consumer snapshots");
  const revalidate = steps.find((step) => step.name === "Revalidate default-branch heads");
  const evidence = steps.find((step) => step.name === "Upload full sanitized audit evidence");
  const sync = steps.find((step) => step.name === "Synchronize deduplicated drift issue");
  const summary = steps.find((step) => step.name === "Record sanitized audit counts");

  assert.ok(job);
  assert.equal(hasEffectivePermission(text, job.text, "contents", "read"), true);
  assert.equal(hasEffectivePermission(text, job.text, "contents", "write"), false);
  assert.equal(hasEffectivePermission(text, job.text, "issues", "write"), true);
  assert.equal(workflowHasTrigger(text, "schedule"), true);
  assert.equal(workflowHasTrigger(text, "workflow_dispatch"), false);
  assert.equal(workflowHasTrigger(text, "workflow_run"), true);
  assert.equal(workflowHasTrigger(text, "pull_request"), false);
  assert.equal(workflowHasTrigger(requestText, "workflow_dispatch"), true);
  assert.doesNotMatch(requestText, /secrets\.|create-github-app-token|actions\/checkout/);
  assert.match(text, /github\.event\.workflow_run\.head_repository\.full_name == github\.repository/);
  for (const requiredPath of [
    ".github/workflows/request-unity-enrollment-audit.yml",
    ".github/workflows/onboard-unity-repository.yml",
    ".github/actions/**",
    ".github/dist/**",
    "internal/enrollment/**",
    "locks/**",
    "tools/workflows/**",
    "unity-enrollment-policy.json"
  ]) {
    assert.match(text, new RegExp(`- "${escapeRegExp(requiredPath)}"`));
  }

  assert.match(token.uses, /^actions\/create-github-app-token@[a-f0-9]{40}$/);
  assert.ok(scope);
  assert.match(automation, /--validate-policy-only/);
  assert.ok(
    automation.indexOf("--validate-policy-only") <
      automation.indexOf('gh api "repos/${repository}/git/ref/heads/${branch}"'),
    "registry branch validation must precede continuous revalidation REST paths"
  );
  assert.match(automation, /\.repositories\[\]\.repository/);
  assert.match(automation, /\^Ambiguous-Interactive\/\[A-Za-z0-9_.-\]\+\$/);
  assert.match(automation, /echo "repositories=\$\{repositories\}" >> "\$\{GITHUB_OUTPUT/);
  assert.equal(token.with["app-id"], "${{ secrets.BUILD_LOCK_READER_APP_ID }}");
  assert.equal(token.with["private-key"], "${{ secrets.BUILD_LOCK_READER_APP_PRIVATE_KEY }}");
  assert.equal(token.with["permission-contents"], "read");
  assert.equal(token.with.repositories, "${{ steps.enrollment-scope.outputs.repositories }}");
  assert.equal(checkout.env.READER_AUTHORIZATION, "${{ steps.reader-token.outputs.token }}");
  assert.match(automation, /GH_TOKEN="\$\{READER_AUTHORIZATION[^}]*\}" gh repo clone "\$\{repository\}" "\$\{directory\}"/);
  assert.match(automation, /\.repositories\[\] \| \[\.repository, \.defaultBranch\] \| @tsv/);

  assert.equal(audit.if, "${{ always() }}");
  // The swallowed exit code is safe only because the last step names the drift.
  // The script test proves what it names. This pins that the job runs a script
  // that emits the annotation, so the drift reaches the run and not the file.
  assert.equal(audit["continue-on-error"], "true");
  assert.match(workflowJobLogic(job.text), /::warning::/);
  assert.equal(revalidate.if, "${{ always() && steps.reader-token.outcome == 'success' }}");
  assert.equal(evidence.if, "${{ always() }}");
  assert.match(evidence.uses, /^actions\/upload-artifact@[a-f0-9]{40}$/);
  assert.equal(evidence.with.name, "unity-enrollment-audit-${{ github.run_id }}-${{ github.run_attempt }}");
  assert.equal(evidence.with.path, "${{ runner.temp }}/unity-enrollment-audit.json");
  assert.equal(evidence.with["if-no-files-found"], "error");
  assert.equal(evidence.with["retention-days"], "30");
  assert.equal(sync.if, "${{ always() }}");
  assert.equal(sync.env.GITHUB_TOKEN, "${{ github.token }}");
  assert.equal(sync.env.GITHUB_SERVER_URL, "${{ github.server_url }}");
  assert.equal(sync.env.GITHUB_REPOSITORY, "${{ github.repository }}");
  assert.equal(sync.env.GITHUB_RUN_ID, "${{ github.run_id }}");
  assert.equal(sync.env.UNITY_AUDIT_ARTIFACT_URL, "${{ steps.audit-evidence.outputs.artifact-url }}");
  assert.ok(summary);
  assert.match(automation, /if \[ "\$\(jq -r '\.complete' "\$\{AUDIT_PATH[^}]*\}"\)" != "true" \]; then/);
  const trustedCheckout = steps.find((step) => step.name === "Checkout trusted policy repository");
  assert.equal(trustedCheckout.with.ref, "main");
});

test("organization merge-policy audit is exact, read-only, and fail closed", () => {
  const text = readWorkflow("merge-policy-audit.yml");
  const automation = readWorkflowScript("merge-policy-audit.sh");
  const job = jobSections(text).find((candidate) => candidate.name === "audit");
  const steps = workflowJobStepMaps(text, "audit");
  const scope = steps.find((step) => step.name === "Resolve exact reader scope from reviewed expectations");
  const token = steps.find((step) => step.name === "Mint exact repository-scoped reader token");
  const audit = steps.find((step) => step.name === "Audit live consumer merge policies");
  const evidence = steps.find((step) => step.name === "Upload full sanitized audit evidence");
  const sync = steps.find((step) => step.name === "Synchronize deduplicated drift issue");
  const summary = steps.find((step) => step.name === "Record sanitized audit counts");

  assert.ok(job);
  assert.equal(hasEffectivePermission(text, job.text, "contents", "read"), true);
  assert.equal(hasEffectivePermission(text, job.text, "contents", "write"), false);
  assert.equal(hasEffectivePermission(text, job.text, "issues", "write"), true);
  assert.equal(workflowHasTrigger(text, "schedule"), true);
  assert.equal(workflowHasTrigger(text, "workflow_dispatch"), true);
  assert.equal(workflowHasTrigger(text, "pull_request"), false);
  const concurrency = workflowConcurrency(text);
  assert.equal(hasStableConcurrencyGroup(concurrency), true);
  assert.equal(concurrency["cancel-in-progress"], "false");
  assert.match(automation, /--validate-only/);
  assert.match(automation, /\.repositories\[\]\.repository/);
  assert.match(automation, /echo "repositories=\$\{repositories\}" >> "\$\{GITHUB_OUTPUT/);
  assert.match(automation, /if \[ "\$\(jq -r '\.complete' "\$\{AUDIT_PATH[^}]*\}"\)" != "true" \]; then/);

  assert.match(token.uses, /^actions\/create-github-app-token@[a-f0-9]{40}$/);
  assert.ok(scope);
  assert.equal(token.with["app-id"], "${{ secrets.BUILD_LOCK_READER_APP_ID }}");
  assert.equal(token.with["private-key"], "${{ secrets.BUILD_LOCK_READER_APP_PRIVATE_KEY }}");
  assert.equal(token.with["permission-administration"], "read");
  assert.equal(token.with["permission-contents"], "read");
  assert.equal(token.with.repositories, "${{ steps.merge-policy-scope.outputs.repositories }}");
  assert.equal(audit.if, "${{ always() && steps.reader-token.outcome == 'success' }}");
  // The swallowed exit code is safe only because the last step names the drift.
  // The script test proves what it names. This pins that the job runs a script
  // that emits the annotation, so the drift reaches the run and not the file.
  assert.equal(audit["continue-on-error"], "true");
  assert.match(workflowJobLogic(job.text), /::warning::/);
  assert.equal(audit.env.READER_AUTHORIZATION, "${{ steps.reader-token.outputs.token }}");
  assert.equal(evidence.if, "${{ always() }}");
  assert.match(evidence.uses, /^actions\/upload-artifact@[a-f0-9]{40}$/);
  assert.equal(evidence.with.name, "merge-policy-audit-${{ github.run_id }}-${{ github.run_attempt }}");
  assert.equal(evidence.with.path, "${{ runner.temp }}/merge-policy-audit.json");
  assert.equal(evidence.with["if-no-files-found"], "error");
  assert.equal(evidence.with["retention-days"], "30");
  assert.equal(sync.if, "${{ always() }}");
  assert.equal(sync.env.GITHUB_TOKEN, "${{ github.token }}");
  assert.equal(sync.env.GITHUB_SERVER_URL, "${{ github.server_url }}");
  assert.equal(sync.env.GITHUB_REPOSITORY, "${{ github.repository }}");
  assert.equal(sync.env.GITHUB_RUN_ID, "${{ github.run_id }}");
  assert.equal(sync.env.MERGE_POLICY_AUDIT_ARTIFACT_URL, "${{ steps.audit-evidence.outputs.artifact-url }}");
  assert.ok(summary);
  const trustedCheckout = steps.find((step) => step.name === "Checkout trusted policy repository");
  assert.equal(trustedCheckout.with.ref, "main");
});

test("consumer repin automation is scheduled, least privilege, and merges only through gated auto-merge", () => {
  const text = readWorkflow("repin-consumer-locks.yml");
  const automation = readWorkflowScript("repin-consumer-locks.sh");
  const facts = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "docs", "operations-facts.json"), "utf8")
  );
  const job = jobSections(text).find((candidate) => candidate.name === "repin");
  const steps = workflowJobStepMaps(text, "repin");
  const checkout = steps.find((step) => step.name === "Checkout trusted policy repository");
  const scope = steps.find((step) => step.name === "Resolve enrollment scope from reviewed registry");
  const token = steps.find((step) => step.name === "Mint consumer-scoped repin token");
  const repin = steps.find((step) => step.name === "Repin consumer lock pull requests");
  const concurrency = workflowConcurrency(text);

  assert.ok(job);
  assert.equal(hasEffectivePermission(text, job.text, "contents", "read"), true);
  assert.equal(hasEffectivePermission(text, job.text, "contents", "write"), false);
  assert.equal(hasEffectivePermission(text, job.text, "pull_requests", "write"), false);
  assert.match(text, new RegExp(`cron:\\s*"${escapeRegExp(facts.consumerRepin.schedule)}"`));
  assert.equal(workflowHasTrigger(text, "workflow_dispatch"), true);
  assert.equal(workflowHasTrigger(text, "push"), false);
  assert.equal(workflowHasTrigger(text, "pull_request"), false);
  assert.equal(concurrency.group, "repin-consumer-locks");
  assert.equal(concurrency["cancel-in-progress"], "false");

  assert.ok(checkout);
  assert.match(checkout.uses, /^actions\/checkout@[a-f0-9]{40}$/);
  assert.equal(checkout.with["persist-credentials"], "false");
  assert.equal(checkout.with.ref, "main");
  assert.ok(scope);
  assert.match(token.uses, /^actions\/create-github-app-token@[a-f0-9]{40}$/);
  assert.equal(token.with["app-id"], "${{ secrets.BUILD_LOCK_APP_ID }}");
  assert.equal(token.with["private-key"], "${{ secrets.BUILD_LOCK_APP_PRIVATE_KEY }}");
  assert.equal(token.with["owner"], "Ambiguous-Interactive");
  assert.equal(token.with.repositories, "${{ steps.repin-scope.outputs.repositories }}");
  assert.equal(token.with["permission-contents"], "write");
  assert.equal(token.with["permission-pull-requests"], "write");
  assert.equal(token.with["permission-workflows"], "write");
  assert.equal(repin.env.CONSUMER_AUTHORIZATION, "${{ steps.repin-token.outputs.token }}");
  assert.match(repin.run, /bash tools\/workflows\/repin-consumer-locks\.sh repin-consumers/);
  assert.doesNotMatch(text, /BUILD_LOCK_READER/);
  assert.doesNotMatch(text, /\$\{\{\s*secrets\..*\}\}[^"']*@(?:api|github)\.com/);

  // The script is the only place consumer write authority is exercised, and
  // it can only repin to SHAs that both reviewed allowlists authorize.
  assert.match(automation, /\.approvedLockShas/);
  assert.match(automation, /approvedReturnShas \| index\(\$sha\)/);
  assert.match(automation, /not authorized in both allowlists/);
  assert.match(automation, /gh pr list/);
  assert.match(automation, /--head "\$\{branch_name\}"/);
  assert.match(automation, /--state open/);
  assert.doesNotMatch(automation, /gh pr merge|gh pr .*--merge|push[^\n]*--force/);
  assert.doesNotMatch(automation, /https:\/\/[^$\s]*@github\.com/);
  assert.match(automation, /CONSUMER_PUSH_AUTHORIZATION="\$\{authorization\}"/);

  // The direct merge command stays out; the only merge path is the GraphQL
  // auto-merge request, made once per new offer, with every failure recorded
  // in the run summary instead of a merge the automation performs itself.
  assert.match(automation, /enablePullRequestAutoMerge/);
  assert.match(automation, /auto-merge was not enabled/);
  assert.doesNotMatch(automation, /gh pr ready/);
});

test("Unity repository onboarding opens a reviewable registry-only PR from trusted main", () => {
  const text = readWorkflow("onboard-unity-repository.yml");
  const requestText = readWorkflow("request-unity-repository-onboarding.yml");
  const automation = readWorkflowScript("onboard-unity-repository.sh");
  const requestAutomation = readWorkflowScript("request-unity-repository-onboarding.sh");
  const job = jobSections(text).find((candidate) => candidate.name === "onboard");
  const steps = workflowJobStepMaps(text, "onboard");
  const checkout = steps.find((step) => step.name === "Checkout trusted default branch");
  const update = steps.find((step) => step.name === "Add validated registry entry");
  const pullRequest = steps.find((step) => step.name === "Open enrollment pull request with retained evidence");

  assert.ok(job);
  assert.equal(workflowHasTrigger(text, "workflow_dispatch"), false);
  assert.equal(workflowHasTrigger(text, "workflow_run"), true);
  assert.equal(workflowHasTrigger(requestText, "workflow_dispatch"), true);
  assert.equal(workflowHasTrigger(requestText, "workflow_run"), false);
  assert.equal(workflowHasTrigger(text, "pull_request"), false);
  assert.equal(hasEffectivePermission(text, job.text, "contents", "read"), true);
  assert.equal(hasEffectivePermission(text, job.text, "contents", "write"), false);
  assert.equal(hasEffectivePermission(text, job.text, "pull-requests", "write"), false);
  assert.equal(hasEffectivePermission(text, job.text, "actions", "read"), true);
  assert.doesNotMatch(requestText, /secrets\.|contents:\s*write|pull-requests:\s*write/);
  const requestCheckout = workflowJobStepMaps(requestText, "request")
    .find((step) => step.name === "Checkout request automation");
  assert.equal(requestCheckout.with.ref, "main");
  assert.equal(requestCheckout.with["persist-credentials"], "false");
  assert.match(requestAutomation, /test "\$\{REQUEST_REF[^}]*\}" = "refs\/heads\/main"/);
  assert.doesNotMatch(job.text, /^\s+if:/m, "privileged onboarding must run and fail instead of green-skipping");
  assert.match(automation, /test "\$\{REQUEST_HEAD_BRANCH[^}]*\}" = "main"/);
  assert.match(automation, /test "\$\{REQUEST_HEAD_REPOSITORY[^}]*\}" = "\$\{TRUSTED_REPOSITORY[^}]*\}"/);
  assert.equal(checkout.with.ref, "main");
  assert.equal(checkout.with["persist-credentials"], "false");
  assert.match(automation, /go run \.\/cmd\/onboard-unity-repository/);
  assert.equal(update.env.TARGET_REPOSITORY, "${{ steps.request.outputs.repository }}");
  assert.equal(update.env.TARGET_DEFAULT_BRANCH, "${{ steps.request.outputs.default_branch }}");
  assert.equal(pullRequest.env.ENROLLMENT_PR_AUTHORIZATION, "${{ steps.writer-token.outputs.token }}");
  const writerToken = steps.find((step) => step.name === "Mint repository-scoped writer token");
  assert.equal(writerToken.with["app-id"], "${{ secrets.BUILD_LOCK_APP_ID }}");
  assert.equal(writerToken.with["private-key"], "${{ secrets.BUILD_LOCK_APP_PRIVATE_KEY }}");
  assert.equal(writerToken.with["permission-contents"], "write");
  assert.equal(writerToken.with["permission-pull-requests"], "write");
  assert.match(automation, /GH_TOKEN="\$\{ENROLLMENT_PR_AUTHORIZATION\}" gh pr create/);
  assert.match(automation, /git add unity-enrollment-policy\.json/);
  assert.match(automation, /gh pr create/);
  assert.match(automation, /ONBOARDING_PUSH_AUTHORIZATION="\$\{ENROLLMENT_PR_AUTHORIZATION\}"/);
  assert.match(automation, /push origin "\$\{ONBOARDING_BRANCH\}"/);
  assert.match(text, /Mint target-scoped reader token/);
  assert.match(automation, /--validate-only/);
  assert.ok(
    automation.indexOf("--validate-only") < automation.indexOf('echo "repository=${repository}"'),
    "trusted Go validation must run before request values reach GITHUB_OUTPUT"
  );
  assert.match(automation, /\^\[a-f0-9\]\{40\}\$/);
  assert.match(automation, /gh api "repos\/\$\{TARGET_REPOSITORY[^}]*\}"/);
  assert.match(automation, /gh api "repos\/\$\{TARGET_REPOSITORY\}\/git\/ref\/heads\/\$\{TARGET_DEFAULT_BRANCH\}"/);
  assert.ok(
    automation.indexOf("--validate-only") <
      automation.indexOf('gh api "repos/${TARGET_REPOSITORY}/git/ref/heads/${TARGET_DEFAULT_BRANCH}"'),
    "target branch validation must precede onboarding REST paths"
  );
  assert.match(automation, /Authoritative pre-merge evidence/);
  assert.match(automation, /Reader App installation and Contents-read access: verified/);
});

test("CI isolates actionlint while keeping production Go dependencies upgradable", () => {
  const text = readWorkflow("ci.yml");
  const rootGoMod = fs.readFileSync(path.join(repoRoot, "go.mod"), "utf8");
  const actionlintGoMod = fs.readFileSync(path.join(repoRoot, "tools", "actionlint", "go.mod"), "utf8");
  const actionlintToolsGo = fs.readFileSync(path.join(repoRoot, "tools", "actionlint", "tools.go"), "utf8");
  const dependabot = fs.readFileSync(path.join(repoRoot, ".github", "dependabot.yml"), "utf8");
  const steps = workflowJobStepMaps(text, "validate");
  const lintStep = steps.find((step) => step.name === "Lint GitHub Actions workflows");
  const setupNodeStep = steps.find((step) => /^actions\/setup-node@[a-f0-9]{40}$/.test(step.uses || ""));
  const setupGoStep = steps.find((step) => /^actions\/setup-go@[a-f0-9]{40}$/.test(step.uses || ""));
  const lintScript = runScriptSections(text).find((section) => section.text.includes(`go -C tools/actionlint run -mod=readonly ${expectedActionlintCommand}`));
  const semanticModuleVersion = "v\\d+\\.\\d+\\.\\d+(?:[-+][0-9A-Za-z.-]+)?";
  const actionlintRequire = new RegExp(
    `^require ${escapeRegExp(expectedActionlintModule)} (${semanticModuleVersion})$`,
    "m"
  ).exec(actionlintGoMod);
  const yamlRequire = new RegExp(
    `^require go\\.yaml\\.in/yaml/v4 (${semanticModuleVersion})$`,
    "m"
  ).exec(rootGoMod);
  const directToolRequires = [...actionlintGoMod.matchAll(/^require (\S+) v\S+$/gm)].map((match) => match[1]);
  const goModuleUpdates = dependabot.split(/\n(?=  - package-ecosystem:)/).filter((section) =>
    /^  - package-ecosystem:\s*"gomod"\s*$/m.test(section)
  );
  const rootModuleUpdates = goModuleUpdates.find((section) => /^\s+directory:\s*"\/"\s*$/m.test(section));
  const actionlintModuleUpdates = goModuleUpdates.find((section) =>
    /^\s+directory:\s*"\/tools\/actionlint"\s*$/m.test(section)
  );

  assert.ok(lintStep, "CI must keep a named actionlint workflow lint step");
  assert.equal(lintStep.uses, undefined, "CI actionlint must not use a Docker-based action");
  assert.equal(lintStep.shell, "bash", "CI actionlint must run under bash for strict shell options");
  assert.ok(setupNodeStep, "CI must install Node explicitly");
  assert.deepEqual(setupNodeStep.with, { "node-version": "24" });
  assert.ok(setupGoStep, "CI must install Go explicitly before running module-pinned actionlint");
  assert.equal(setupGoStep.with["go-version-file"], "go.mod");
  assert.equal(setupGoStep.with.cache, "true");
  assert.equal(setupGoStep.with["cache-dependency-path"], "|");
  assert.match(text, /cache-dependency-path:\s*\|\s*\n\s+go\.sum\s*\n\s+tools\/actionlint\/go\.sum/);
  assert.ok(lintScript, "CI actionlint run script must stay visible to policy scanning");

  assert.deepEqual(
    steps.filter((step) => step.name === "Run Go vet" || step.name === "Run Go race detector").map((step) => ({
      name: step.name,
      run: step.run
    })),
    [
      { name: "Run Go vet", run: "go vet ./..." },
      { name: "Run Go race detector", run: "go test -race ./..." }
    ],
    "CI must keep Go static analysis and race detection as explicit validation steps"
  );

  assert.doesNotMatch(text, /docker:\/\/rhysd\/actionlint/i, "CI actionlint must not depend on Docker pulls");
  assert.doesNotMatch(text, /https:\/\/github\.com\/rhysd\/actionlint\/releases\/download/i, "CI actionlint must not pin an opaque release URL");
  assert.doesNotMatch(text, /actionlint_\$\{version\}_checksums\.txt/, "CI actionlint must not require manual checksum updates");
  assert.doesNotMatch(text, new RegExp(`${escapeRegExp(expectedActionlintCommand)}@`), "CI must take actionlint's version from go.mod");
  assert.match(lintScript.text, new RegExp(`^\\s*go -C tools/actionlint run -mod=readonly ${escapeRegExp(expectedActionlintCommand)} -color\\s*$`));
  assert.ok(actionlintRequire, "tools/actionlint/go.mod must pin actionlint with a semantic module version");
  assert.deepEqual(directToolRequires, [expectedActionlintModule], "actionlint must be the tools module's only direct dependency");
  assert.match(actionlintToolsGo, /^\/\/go:build tools$/m, "the actionlint dependency keeper must be excluded from normal builds");
  assert.match(
    actionlintToolsGo,
    new RegExp(`^import _ "${escapeRegExp(expectedActionlintCommand)}"$`, "m"),
    "the tools-only source must keep the actionlint command as a direct dependency"
  );
  assert.doesNotMatch(rootGoMod, /github\.com\/rhysd\/actionlint/, "the production module must not resolve actionlint dependencies");
  assert.ok(yamlRequire, "the production YAML parser must have an independently upgradable semantic module version");
  assert.equal(goModuleUpdates.length, 2, "Dependabot must watch exactly the production and actionlint Go modules");
  assert.ok(rootModuleUpdates, "Dependabot must watch the root Go module");
  assert.match(
    rootModuleUpdates,
    /allow:\s*\n\s+- dependency-type: "all"/,
    "Dependabot gomod updates must explicitly allow every declared Go dependency"
  );
  assert.doesNotMatch(rootModuleUpdates, /^\s+ignore:/m, "Dependabot must not ignore production Go dependencies");
  assert.match(
    rootModuleUpdates,
    /groups:\s*\n\s+go-modules:\s*\n\s+applies-to: "version-updates"\s*\n\s+patterns:\s*\n\s+- "\*"/,
    "Dependabot must group every declared Go dependency version update"
  );
  assert.ok(actionlintModuleUpdates, "Dependabot must watch the isolated actionlint module");
  assert.doesNotMatch(actionlintModuleUpdates, /^\s+allow:/m, "the tools updater must use Dependabot's direct-dependency default");
  assert.doesNotMatch(actionlintModuleUpdates, /^\s+ignore:/m, "the tools updater must keep transitive security updates eligible");
  assert.doesNotMatch(actionlintModuleUpdates, /go\.yaml\.in\/yaml\/v4/, "the tools updater must not special-case actionlint's parser dependency");
});

test("workflow step parser handles compact with and env maps", () => {
  const workflow = `
jobs:
  reap:
    steps:
      - uses: ./.github/actions/reap-stale-locks
        with: { lock-name: wallstop-organization-builds }
        env: { BUILD_LOCK_TOKEN: "\${{ secrets.ORG_BUILD_LOCK_TOKEN }}" }
`;

  assert.deepEqual(workflowJobStepMaps(workflow, "reap"), [
    {
      line: 5,
      uses: "./.github/actions/reap-stale-locks",
      with: { "lock-name": "wallstop-organization-builds" },
      env: { BUILD_LOCK_TOKEN: "${{ secrets.ORG_BUILD_LOCK_TOKEN }}" }
    }
  ]);
});

function policySensitiveAliasLines(text) {
  const lines = text.split(/\r?\n/);
  const aliases = [];
  let pendingStepsIndent = null;
  let blockScalarParentIndent = null;

  function flowValueHasPolicyAlias(value) {
    if (isYamlAlias(value)) {
      return true;
    }

    const flowMapEntries = parseFlowMapEntries(value);
    if (flowMapEntries) {
      return flowMapEntries.some((entry) => isYamlAlias(entry.rawKey) || flowValueHasPolicyAlias(entry.value));
    }

    const flowItems = parseFlowSequence(value) || [];
    return flowItems.some((item) => flowValueHasPolicyAlias(item));
  }

  for (const [index, line] of lines.entries()) {
    const indent = lineIndent(line);
    if (blockScalarParentIndent !== null) {
      if (isBlankLine(line) || indent > blockScalarParentIndent) {
        continue;
      }
      blockScalarParentIndent = null;
    }

    const stripped = stripYamlComment(line);
    if (!stripped) {
      continue;
    }

    if (pendingStepsIndent !== null && indent > pendingStepsIndent && /^\s*\*[A-Za-z0-9_.-]+\s*$/.test(stripped)) {
      aliases.push(index + 1);
    }
    if (pendingStepsIndent !== null && indent <= pendingStepsIndent) {
      pendingStepsIndent = null;
    }

    const explicitValueLine = /^:[ \t]*/.test(stripped);
    const explicitLineValue = explicitValueLine
      ? explicitMappingValueAfterLine(lines, index, lines.length, indent)
      : null;
    if (explicitLineValue && isYamlBlockScalar(explicitLineValue.value)) {
      blockScalarParentIndent = explicitLineValue.indent;
      continue;
    }

    const parsedKey = parseYamlKeyLine(line);
    const explicitKeyValue =
      parsedKey && parsedKey.explicit && parsedKey.explicitValueMissing
        ? explicitMappingValue(lines, index + 1, lines.length, parsedKey.indent)
        : null;
    const key = parsedKey
      ? {
          ...parsedKey,
          value: explicitKeyValue ? explicitKeyValue.value : parsedKey.value,
          valueIndex: explicitKeyValue ? explicitKeyValue.index : index,
          valueIndent: explicitKeyValue ? explicitKeyValue.indent : parsedKey.indent
        }
      : null;
    if (key && isYamlAlias(key.rawKey)) {
      aliases.push(index + 1);
    }
    if (key && ["run", "steps", "uses"].includes(key.key) && isYamlAlias(key.value)) {
      aliases.push(index + 1);
    }
    if (key && flowValueHasPolicyAlias(key.value)) {
      aliases.push(index + 1);
    }
    if (key && isFlowLike(key.value)) {
      const flowText = collectFlowNodeText(lines, index, findMappingBlockEnd(lines, index + 1, key.indent), key.value);
      if (flowValueHasPolicyAlias(flowText)) {
        aliases.push(index + 1);
      }
    }

    const sequence = parseSequenceItem(line);
    if (sequence && isYamlAlias(sequence.value)) {
      aliases.push(index + 1);
    }

    const sequenceKey = sequence && parseYamlKeyText(sequence.value);
    if (sequenceKey && isYamlAlias(sequenceKey.rawKey)) {
      aliases.push(index + 1);
    }
    if (sequenceKey && isYamlAlias(sequenceKey.value)) {
      aliases.push(index + 1);
    }

    if (sequence && flowValueHasPolicyAlias(sequence.value)) {
      aliases.push(index + 1);
    }
    if (sequence && isFlowLike(sequence.value)) {
      const flowText = collectFlowNodeText(lines, index, findMappingBlockEnd(lines, index + 1, sequence.indent), sequence.value);
      if (flowValueHasPolicyAlias(flowText)) {
        aliases.push(index + 1);
      }
    }

    if (flowValueHasPolicyAlias(stripped)) {
      aliases.push(index + 1);
    }
    if (isFlowLike(stripped)) {
      const flowText = collectFlowNodeText(lines, index, findMappingBlockEnd(lines, index + 1, indent), stripped);
      if (flowValueHasPolicyAlias(flowText)) {
        aliases.push(index + 1);
      }
    }

    if (key && key.key === "steps" && !key.value) {
      pendingStepsIndent = key.indent;
    }
    if (key && isYamlBlockScalar(key.value)) {
      const keyValueIndent = key.valueIndent ?? key.indent;
      blockScalarParentIndent = keyValueIndent;
    } else if (sequenceKey && isYamlBlockScalar(sequenceKey.value)) {
      const explicitValue =
        sequenceKey.explicit && sequenceKey.explicitValueMissing
          ? explicitMappingValue(lines, sequence.index + 1, lines.length, sequence.indent)
          : null;
      blockScalarParentIndent = explicitValue ? explicitValue.indent : sequence.indent + 2;
    } else if (sequence && isYamlBlockScalar(sequence.value)) {
      blockScalarParentIndent = sequence.indent;
    }
  }

  return [...new Set(aliases)];
}

test("workflows that query Actions REST APIs declare actions read permission", () => {
  const checkedJobs = [];

  for (const workflow of listWorkflows()) {
    const text = readWorkflow(workflow);

    for (const job of jobSections(text)) {
      if (!/gh api[\s\S]*\/actions\/(?:runs|workflows)\b/.test(workflowJobLogic(job.text))) {
        continue;
      }

      checkedJobs.push(`${workflow}:${job.name}`);
      assert.ok(
        hasEffectivePermission(text, job.text, "actions", "read"),
        `${workflow} job ${job.name} must grant actions: read/write in its effective permissions`
      );
    }
  }

  assert.deepEqual(checkedJobs, [
    "dependabot-auto-merge.yml:dependabot",
    "onboard-unity-repository.yml:onboard"
  ]);
});

test("permission parser handles flow maps and fails closed on narrowed job overrides", () => {
  const workflow = `
permissions:
  contents: write
  issues: write
  pull-requests: write
jobs: # workflow jobs
  "release": # publish
    permissions: { contents: write }
    steps:
      - uses: cycjimmy/semantic-release-action@v5
  complete:
    permissions: { contents: write, issues: write, pull-requests: write }
    steps:
      - uses: cycjimmy/semantic-release-action@v5
  unparsed:
    permissions: maybe
    steps:
      - uses: cycjimmy/semantic-release-action@v5
  commented:
    permissions: # valid block map with a trailing declaration comment
      contents: write
      issues: write
      pull-requests: write
    steps:
      - uses: cycjimmy/semantic-release-action@v5
`;
  const jobs = Object.fromEntries(jobSections(workflow).map((job) => [job.name, job]));

  assert.equal(hasEffectivePermission(workflow, jobs.release.text, "contents", "write"), true);
  assert.equal(hasEffectivePermission(workflow, jobs.release.text, "issues", "write"), false);
  assert.equal(hasEffectivePermission(workflow, jobs.release.text, "pull-requests", "write"), false);
  assert.equal(hasEffectivePermission(workflow, jobs.complete.text, "contents", "write"), true);
  assert.equal(hasEffectivePermission(workflow, jobs.complete.text, "issues", "write"), true);
  assert.equal(hasEffectivePermission(workflow, jobs.complete.text, "pull-requests", "write"), true);
  assert.equal(hasEffectivePermission(workflow, jobs.unparsed.text, "contents", "write"), false);
  assert.equal(hasEffectivePermission(workflow, jobs.commented.text, "contents", "write"), true);
  assert.equal(hasEffectivePermission(workflow, jobs.commented.text, "issues", "write"), true);
  assert.equal(hasEffectivePermission(workflow, jobs.commented.text, "pull-requests", "write"), true);
});

test("permission parser normalizes quoted and decorated YAML scalars", () => {
  const workflow = `
permissions: !!str "read-all"
jobs:
  inherited:
    steps:
      - uses: cycjimmy/semantic-release-action@v5
  flow:
    permissions: { "contents": "write", issues: !!str 'write', pull-requests: &flow_pr write }
    steps:
      - uses: cycjimmy/semantic-release-action@v5
  block:
    permissions:
      !!str contents: "write" # valid decorated key and quoted scalar with a trailing comment
      "issues": !!str write

      # Blank lines and comments inside the map must not stop permission parsing.
      pull-requests: &block_pr 'write'
    steps:
      - uses: cycjimmy/semantic-release-action@v5
  decorated-block:
    permissions: &decorated_permissions
      contents: write
      issues: !!str "write"
      pull-requests: 'write'
    steps:
      - uses: cycjimmy/semantic-release-action@v5
  decorated-child-flow:
    permissions: !!map
      {
        contents: "write",
        issues: write,
        pull-requests: !!str write
      }
    steps:
      - uses: cycjimmy/semantic-release-action@v5
  invalid-flow:
    permissions: { contents: "write", issues: admin, pull-requests: write }
    steps:
      - uses: cycjimmy/semantic-release-action@v5
  invalid-block:
    permissions:
      contents: write
      issues: admin
      pull-requests: write
    steps:
      - uses: cycjimmy/semantic-release-action@v5
`;
  const jobs = Object.fromEntries(jobSections(workflow).map((job) => [job.name, job]));

  assert.equal(hasEffectivePermission(workflow, jobs.inherited.text, "contents", "read"), true);
  assert.equal(hasEffectivePermission(workflow, jobs.inherited.text, "contents", "write"), false);

  for (const jobName of ["flow", "block", "decorated-block", "decorated-child-flow"]) {
    assert.equal(hasEffectivePermission(workflow, jobs[jobName].text, "contents", "write"), true, `${jobName} contents`);
    assert.equal(hasEffectivePermission(workflow, jobs[jobName].text, "issues", "write"), true, `${jobName} issues`);
    assert.equal(
      hasEffectivePermission(workflow, jobs[jobName].text, "pull-requests", "write"),
      true,
      `${jobName} pull requests`
    );
  }

  for (const jobName of ["invalid-flow", "invalid-block"]) {
    assert.equal(hasEffectivePermission(workflow, jobs[jobName].text, "contents", "write"), false, `${jobName} contents`);
    assert.equal(hasEffectivePermission(workflow, jobs[jobName].text, "issues", "write"), false, `${jobName} issues`);
    assert.equal(
      hasEffectivePermission(workflow, jobs[jobName].text, "pull-requests", "write"),
      false,
      `${jobName} pull requests`
    );
  }
});

test("workflow run scripts pass secrets through env instead of expression interpolation", () => {
  const tokenExpression = /\$\{\{\s*(?:secrets\.[A-Za-z0-9_]+|github\.token)\s*\}\}/i;

  for (const workflow of listWorkflows()) {
    const text = readWorkflow(workflow);
    for (const section of runScriptSections(text)) {
      assert.doesNotMatch(
        section.text,
        tokenExpression,
        `${workflow}:${section.line} must not interpolate GitHub token contexts directly into a run script; pass them through env instead`
      );
    }
  }

  for (const script of fs.readdirSync(workflowScriptsRoot).filter((name) => name.endsWith(".sh"))) {
    assert.doesNotMatch(
      readWorkflowScript(script),
      tokenExpression,
      `${script} must receive credentials through workflow env instead of embedding GitHub expressions`
    );
  }
});

test("workflow policy rejects YAML aliases in workflow values", () => {
  const aliased = `
dangerous_run: &dangerous_run echo \${{ secrets.FOO }}
dangerous_steps: &dangerous_steps
  - uses: cycjimmy/semantic-release-action@v5
dangerous_step: &dangerous_step
  run: echo \${{ github.token }}
dangerous_env: &dangerous_env
  TOKEN: \${{ secrets.FOO }}
dangerous_permission: &dangerous_permission write
dangerous_key: &dangerous_key run
jobs:
  run-alias:
    steps:
      - run: *dangerous_run
      - { run: *dangerous_run }
      - uses: *dangerous_action
      - "run": *dangerous_run
      - "uses": *dangerous_action
      - { "run": *dangerous_run, "uses": *dangerous_action }
  steps-alias:
    steps: *dangerous_steps
  quoted-steps-alias:
    "steps": *dangerous_steps
  flow-steps-alias:
    steps: [{ "run": *dangerous_run }, { "uses": *dangerous_action }]
  flow-whole-step-alias:
    steps: [*dangerous_step]
  multiline-flow-steps-alias:
    steps: [
      { "run": *dangerous_run },
      { "uses": *dangerous_action }
    ]
  nested-flow-job-alias:
    jobs: { release: { runs-on: ubuntu-latest, steps: [{ run: *dangerous_run }, { uses: *dangerous_action }] } }
  block-whole-step-alias:
    steps:
      - *dangerous_step
  steps-child-alias:
    steps:
      *dangerous_steps
  env-alias:
    env: *dangerous_env
    steps:
      - run: echo safe
  permission-flow-alias:
    permissions: { contents: *dangerous_permission }
    steps:
      - run: echo safe
  block-alias-key:
    *dangerous_key: echo \${{ secrets.FOO }}
    steps:
      - run: echo safe
  sequence-inline-alias-key:
    steps:
      - *dangerous_key: echo \${{ secrets.FOO }}
  sequence-inline-value-alias:
    steps:
      - env: *dangerous_env
        run: echo safe
  flow-alias-key:
    steps: [{ *dangerous_key: echo \${{ secrets.FOO }} }]
  explicit-block-alias-key:
    ? *dangerous_key
    : echo \${{ secrets.FOO }}
    steps:
      - run: echo safe
  explicit-block-alias-value:
    ? run
    : *dangerous_run
    steps:
      - run: echo safe
  explicit-flow-alias-key:
    steps: [{ ? *dangerous_key : echo \${{ secrets.FOO }} }]
  explicit-flow-alias-value:
    steps: [{ ? run : *dangerous_run }]
`;

  assert.deepEqual(
    policySensitiveAliasLines(aliased),
    [14, 15, 16, 17, 18, 19, 21, 23, 25, 27, 29, 31, 34, 37, 40, 42, 46, 50, 55, 58, 61, 63, 68, 69, 73, 75]
  );

  for (const workflow of listWorkflows()) {
    const aliases = policySensitiveAliasLines(readWorkflow(workflow));
    assert.deepEqual(aliases, [], `${workflow} must not use YAML aliases in workflow YAML`);
  }
});

test("workflow policy allows quoted alias-looking scalars", () => {
  const workflow = `
jobs:
  validate:
    steps: [{ run: "*not_an_alias" }]
  release:
    steps:
      - run: '*also_not_an_alias'
  quoted-key:
    steps:
      - "*not_an_alias": echo ignored
      - { "*also_not_an_alias": echo ignored }
  quoted-explicit-key:
    steps:
      - ? "*not_an_alias"
        : echo ignored
`;

  assert.deepEqual(policySensitiveAliasLines(workflow), []);
  assert.deepEqual(
    runScriptSections(workflow).map((section) => section.text),
    ["*not_an_alias", "*also_not_an_alias"]
  );
});

test("workflow policy ignores alias-looking text inside block scalars", () => {
  const workflow = `
jobs:
  example:
    steps:
      - run: |
          ? *not_yaml_alias_key
          : *not_yaml_alias_value
`;

  assert.deepEqual(policySensitiveAliasLines(workflow), []);
});

test("workflow policy ignores alias-looking text inside explicit block scalars", () => {
  const workflow = `
jobs:
  example:
    steps:
      - ? run
        : |
          *not_yaml_alias
  env-block:
    ? env
    : |
      *not_yaml_alias
    steps:
      - run: echo safe
`;

  assert.deepEqual(policySensitiveAliasLines(workflow), []);
});

test("workflow run script parser handles chomped block scalars", () => {
  const sections = runScriptSections(`
jobs:
  example:
    steps:
      - run: |- # keep policy coverage when YAML comments follow the block header
          echo one
      - run: >2+
          echo two
      - run: |2
          echo indented
      - run: echo three
`);

  assert.deepEqual(
    sections.map((section) => section.text.trim()),
    ["echo one", "echo two", "echo indented", "echo three"]
  );
});

test("workflow run script parser does not rescan consumed block scalar lines", () => {
  const sections = runScriptSections(`
jobs:
  example:
    steps:
      - run: |
          cat > generated-workflow.yml <<'YAML'
          run: echo \${{ env.EXAMPLE_VALUE }}
          - run: echo also fake
          YAML
      - run: echo done
`);

  assert.deepEqual(
    sections.map((section) => section.text.trim()),
    [
      "cat > generated-workflow.yml <<'YAML'\n          run: echo ${{ env.EXAMPLE_VALUE }}\n          - run: echo also fake\n          YAML",
      "echo done"
    ]
  );
});

test("workflow run script parser ignores non-run block scalar contents", () => {
  const sections = runScriptSections(`
jobs:
  example:
    env:
      GENERATED_WORKFLOW: |
        run: echo fake
        - run: echo also fake
    steps:
      - run: echo real
`);

  assert.deepEqual(
    sections.map((section) => section.text.trim()),
    ["echo real"]
  );
});

test("workflow run script parser treats outdented comments as block scalar terminators", () => {
  const sections = runScriptSections(`
jobs:
  example:
    steps:
      - run: |
          echo real
          # kept as script content
      # run: echo fake
      - run: echo done
`);

  assert.deepEqual(
    sections.map((section) => section.text.trim()),
    ["echo real\n          # kept as script content", "echo done"]
  );
});

test("workflow run script parser only collects run keys from workflow steps", () => {
  const sections = runScriptSections(`
run: echo top-level fake
jobs:
  example:
    env:
      run: echo job-env fake
    steps:
      - name: nested values
        env:
          run: echo step-env fake
        with:
          run: echo step-with fake
          values:
            - run: echo nested-array fake
        run: echo real
      - run: echo inline real
`);

  assert.deepEqual(
    sections.map((section) => section.text.trim()),
    ["echo real", "echo inline real"]
  );
});

test("workflow run script parser handles valid step YAML variants", () => {
  const sections = runScriptSections(`
jobs:
    wide-indent:
      steps: &wide_steps # anchors and nonstandard indentation are valid YAML
        -
          run: echo nested-dash
        - name: block mapping step
          run: echo block-mapping
    tagged:
      steps: !!seq
        - run: echo tagged-sequence
    flow:
      steps: [{ run: echo flow-one }, { name: flow step, run: echo flow-two }]
`);

  assert.deepEqual(
    sections.map((section) => section.text.trim()),
    ["echo nested-dash", "echo block-mapping", "echo tagged-sequence", "echo flow-one", "echo flow-two"]
  );
});

test("workflow run script parser handles explicit flow mapping keys", () => {
  const sections = runScriptSections(`
jobs:
  explicit-flow:
    steps: [{ ? run : "echo explicit flow" }]
`);

  assert.deepEqual(
    sections.map((section) => section.text.trim()),
    ["echo explicit flow"]
  );
});

test("workflow run script parser handles explicit block mapping keys", () => {
  const sections = runScriptSections(`
jobs:
  explicit-block:
    steps:
      - ? run
        : echo explicit block
      - ? run : echo explicit inline
`);

  assert.deepEqual(
    sections.map((section) => section.text.trim()),
    ["echo explicit block", "echo explicit inline"]
  );
});

test("workflow run script parser handles indented child flow steps", () => {
  const sections = runScriptSections(`
jobs:
  tagged-flow:
    steps:
      !!seq [{ run: "echo tagged child" }]
  anchored-flow:
    steps:
      &steps [{ run: "echo anchored child # \${{ secrets.FOO }}" }]
`);

  assert.deepEqual(
    sections.map((section) => section.text.trim()),
    ["echo tagged child", "echo anchored child # ${{ secrets.FOO }}"]
  );
});

test("workflow run script parser handles multiline child flow steps", () => {
  const sections = runScriptSections(`
jobs:
  multiline-flow:
    steps:
      &steps [
        { run: "echo \${{ secrets.FOO }}" }
      ]
`);

  assert.deepEqual(
    sections.map((section) => section.text.trim()),
    ["echo ${{ secrets.FOO }}"]
  );
});

test("workflow run script parser handles same-line-open multiline flow steps", () => {
  const sections = runScriptSections(`
jobs:
  multiline-flow:
    steps: !!seq [
      { run: "echo \${{ secrets.FOO }}" }
    ]
`);

  assert.deepEqual(
    sections.map((section) => section.text.trim()),
    ["echo ${{ secrets.FOO }}"]
  );
});

test("workflow run script parser handles commented multiline flow steps", () => {
  const sections = runScriptSections(`
jobs:
  multiline-flow:
    steps: [
      { run: "echo safe" }, # keep parsing after comments
      { run: "echo # \${{ secrets.FOO }}" }
    ]
`);

  assert.deepEqual(
    sections.map((section) => section.text.trim()),
    ["echo safe", "echo # ${{ secrets.FOO }}"]
  );
});

test("workflow run script parser fails closed on flow run aliases", () => {
  const sections = runScriptSections(`
dangerous_run: &dangerous_run echo \${{ secrets.FOO }}
jobs:
  example:
    steps: [{ run: *dangerous_run }]
`);

  assert.deepEqual(
    sections.map((section) => section.text.trim()),
    ["[{ run: *dangerous_run }]"]
  );
});

test("workflow run script parser fails closed on whole-step aliases", () => {
  const sections = runScriptSections(`
dangerous_step: &dangerous_step
  run: echo \${{ github.token }}
jobs:
  flow:
    steps: [*dangerous_step]
  block:
    steps:
      - *dangerous_step
`);

  assert.deepEqual(
    sections.map((section) => section.text.includes("github.token")),
    [true, true]
  );
});

test("workflow run script parser preserves quoted comment characters", () => {
  const sections = runScriptSections(`
jobs:
  example:
    steps:
      - run: "echo # \${{ secrets.FOO }}"
      - run: 'echo # \${{ github.token }}'
      - run: echo before # YAML comment
  flow:
    steps: [{ run: "echo # \${{ secrets.BAR }}" }]
`);

  assert.deepEqual(
    sections.map((section) => section.text.trim()),
    ["echo # ${{ secrets.FOO }}", "echo # ${{ github.token }}", "echo before", "echo # ${{ secrets.BAR }}"]
  );
});

test("workflow run script parser ignores step block scalar contents", () => {
  const sections = runScriptSections(`
jobs:
  example:
    steps:
      - name: |
          run: echo inline-name-fake
        run: echo inline-name-real
      -
        name: |
          run: echo nested-name-fake
        run: echo nested-name-real
`);

  assert.deepEqual(
    sections.map((section) => section.text.trim()),
    ["echo inline-name-real", "echo nested-name-real"]
  );
});

test("workflow policy scanners fail closed on flow-style jobs", () => {
  const workflow = `
jobs: { validate: { runs-on: ubuntu-latest, steps: [{ run: "echo \${{ secrets.FOO }}" }] } }
`;

  assert.deepEqual(jobSections(workflow), [
    {
      name: unparsedJobsName,
      text: '<unparsed-flow-jobs>\n{ validate: { runs-on: ubuntu-latest, steps: [{ run: "echo ${{ secrets.FOO }}" }] } }'
    }
  ]);
  assert.deepEqual(runScriptSections(workflow), [
    {
      line: 2,
      text: '{ validate: { runs-on: ubuntu-latest, steps: [{ run: "echo ${{ secrets.FOO }}" }] } }'
    }
  ]);
});

test("workflow policy scanners fail closed on indented child flow-style jobs", () => {
  const workflow = `
jobs:
  { validate: { runs-on: ubuntu-latest, steps: [{ run: "echo \${{ secrets.FOO }}" }] } }
`;

  assert.deepEqual(jobSections(workflow).map((section) => ({ ...section, text: section.text.trimEnd() })), [
    {
      name: unparsedJobsName,
      text: '<unparsed-flow-jobs>\n  { validate: { runs-on: ubuntu-latest, steps: [{ run: "echo ${{ secrets.FOO }}" }] } }'
    }
  ]);
  assert.deepEqual(runScriptSections(workflow).map((section) => ({ ...section, text: section.text.trimEnd() })), [
    {
      line: 3,
      text: '  { validate: { runs-on: ubuntu-latest, steps: [{ run: "echo ${{ secrets.FOO }}" }] } }'
    }
  ]);
});

test("workflow policy scanners fail closed on multiline child flow-style jobs", () => {
  const workflow = `
jobs:
  { release: {
      runs-on: ubuntu-latest,
      steps: [{ run: "echo \${{ secrets.FOO }}" }]
    } }
`;

  assert.deepEqual(jobSections(workflow).map((section) => ({ ...section, text: section.text.trimEnd() })), [
    {
      name: unparsedJobsName,
      text: '<unparsed-flow-jobs>\n  { release: {\n      runs-on: ubuntu-latest,\n      steps: [{ run: "echo ${{ secrets.FOO }}" }]\n    } }'
    }
  ]);
  assert.deepEqual(runScriptSections(workflow).map((section) => ({ ...section, text: section.text.trimEnd() })), [
    {
      line: 3,
      text: '  { release: {\n      runs-on: ubuntu-latest,\n      steps: [{ run: "echo ${{ secrets.FOO }}" }]\n    } }'
    }
  ]);
});

test("workflow policy scanners handle decorator-only jobs values", () => {
  const blockWorkflow = `
jobs: !!map
  release:
    steps:
      - run: echo block
`;
  const flowWorkflow = `
jobs: !!map
  { release: {
      runs-on: ubuntu-latest,
      steps: [{ run: "echo \${{ secrets.FOO }}" }]
    } }
`;

  assert.deepEqual(jobSections(blockWorkflow).map((section) => section.name), ["release"]);
  assert.deepEqual(
    runScriptSections(blockWorkflow).map((section) => section.text.trim()),
    ["echo block"]
  );
  assert.deepEqual(jobSections(flowWorkflow).map((section) => ({ ...section, text: section.text.trimEnd() })), [
    {
      name: unparsedJobsName,
      text: '<unparsed-flow-jobs>\n  { release: {\n      runs-on: ubuntu-latest,\n      steps: [{ run: "echo ${{ secrets.FOO }}" }]\n    } }'
    }
  ]);
  assert.deepEqual(runScriptSections(flowWorkflow).map((section) => ({ ...section, text: section.text.trimEnd() })), [
    {
      line: 3,
      text: '  { release: {\n      runs-on: ubuntu-latest,\n      steps: [{ run: "echo ${{ secrets.FOO }}" }]\n    } }'
    }
  ]);
});

test("workflow policy scanners fail closed on same-line-open multiline flow-style jobs", () => {
  const workflow = `
jobs: !!map {
  release: {
    runs-on: ubuntu-latest,
    steps: [{ run: "echo \${{ secrets.FOO }}" }]
  }
}
`;

  assert.deepEqual(jobSections(workflow), [
    {
      name: unparsedJobsName,
      text: '<unparsed-flow-jobs>\n{\n  release: {\n    runs-on: ubuntu-latest,\n    steps: [{ run: "echo ${{ secrets.FOO }}" }]\n  }\n}'
    }
  ]);
  assert.deepEqual(runScriptSections(workflow), [
    {
      line: 2,
      text: '{\n  release: {\n    runs-on: ubuntu-latest,\n    steps: [{ run: "echo ${{ secrets.FOO }}" }]\n  }\n}'
    }
  ]);
});

test("workflow policy scanners do not consume sibling keys after unclosed flow-style jobs", () => {
  const workflow = `
jobs: !!map {
  release: {
    runs-on: ubuntu-latest,
    steps: [{ run: "echo \${{ secrets.FOO }}" }]
  }
on: [workflow_dispatch]
`;

  const jobs = jobSections(workflow);
  assert.equal(jobs.length, 1);
  assert.match(jobs[0].text, /^<unparsed-flow-jobs>\n/);
  assert.doesNotMatch(jobs[0].text, /workflow_dispatch/);
  assert.equal(workflowHasTrigger(workflow, "workflow_dispatch"), true);
  assert.deepEqual(runScriptSections(workflow), [
    {
      line: 2,
      text: '{\n  release: {\n    runs-on: ubuntu-latest,\n    steps: [{ run: "echo ${{ secrets.FOO }}" }]\n  }'
    }
  ]);
});

test("workflow flow parsers fail closed on unclosed flow maps", () => {
  const workflow = `
on: { workflow_dispatch: {}
concurrency: { group: auto-release, cancel-in-progress: false }
jobs: {}
`;

  assert.equal(workflowHasTrigger(workflow, "workflow_dispatch"), false);
  assert.deepEqual(workflowConcurrency(workflow), {
    group: "auto-release",
    "cancel-in-progress": "false"
  });
});

test("permission policy fails closed on flow-style jobs", () => {
  const workflow = `
permissions: { contents: write, issues: write, pull-requests: write }
jobs: { release: { permissions: { contents: write }, steps: [{ uses: cycjimmy/semantic-release-action@v5 }] } }
`;
  const jobs = jobSections(workflow);

  assert.equal(hasEffectivePermission(workflow, jobs[0].text, "contents", "write"), false);
  assert.equal(hasEffectivePermission(workflow, jobs[0].text, "issues", "write"), false);
  assert.equal(hasEffectivePermission(workflow, jobs[0].text, "pull-requests", "write"), false);
});

test("permission policy fails closed on indented child flow-style jobs", () => {
  const workflow = `
permissions: { contents: write, issues: write, pull-requests: write }
jobs:
  { release: { permissions: { contents: write }, steps: [{ uses: cycjimmy/semantic-release-action@v5 }] } }
`;
  const jobs = jobSections(workflow);

  assert.equal(hasEffectivePermission(workflow, jobs[0].text, "contents", "write"), false);
  assert.equal(hasEffectivePermission(workflow, jobs[0].text, "issues", "write"), false);
  assert.equal(hasEffectivePermission(workflow, jobs[0].text, "pull-requests", "write"), false);
});

test("workflow policies fail closed on per-job decorated flow maps", () => {
  const workflow = `
permissions: { contents: write, issues: write, pull-requests: write }
jobs:
  release: !!map
    { permissions: { contents: write }, runs-on: ubuntu-latest, steps: [{ run: "echo \${{ secrets.FOO }}" }, { uses: cycjimmy/semantic-release-action@v5 }] }
`;
  const jobs = jobSections(workflow);

  assert.deepEqual(jobs.map((job) => job.name), ["release"]);
  assert.match(jobs[0].text, /^<unparsed-flow-jobs>\n/);
  assert.match(jobs[0].text, /semantic-release-action@v5/);
  assert.deepEqual(
    runScriptSections(workflow).map((section) => section.text.trim()),
    [
      'release: !!map\n    { permissions: { contents: write }, runs-on: ubuntu-latest, steps: [{ run: "echo ${{ secrets.FOO }}" }, { uses: cycjimmy/semantic-release-action@v5 }] }'
    ]
  );
  assert.equal(hasEffectivePermission(workflow, jobs[0].text, "contents", "write"), false);
  assert.equal(hasEffectivePermission(workflow, jobs[0].text, "issues", "write"), false);
  assert.equal(hasEffectivePermission(workflow, jobs[0].text, "pull-requests", "write"), false);
});

test("job parser stops at the end of the jobs block", () => {
  const sections = jobSections(`
name: Example
jobs:
  validate:
    steps:
      - run: echo validate
env:
  semantic-release: "not a job"
  another: value
`);

  assert.deepEqual(
    sections.map((section) => section.name),
    ["validate"]
  );
});

test("no tracked file is a compiled executable", () => {
  // `go build ./cmd/<name>` without -o drops an executable in the repository
  // root, where `git add -A` will happily track it. A public repository must
  // never publish an unsigned binary that looks like a release artifact.
  const executableMagics = [
    { name: "ELF", bytes: [0x7f, 0x45, 0x4c, 0x46] },
    { name: "PE", bytes: [0x4d, 0x5a] },
    { name: "Mach-O", bytes: [0xfe, 0xed, 0xfa, 0xce] },
    { name: "Mach-O", bytes: [0xfe, 0xed, 0xfa, 0xcf] },
    { name: "Mach-O", bytes: [0xcf, 0xfa, 0xed, 0xfe] },
    { name: "Mach-O", bytes: [0xce, 0xfa, 0xed, 0xfe] },
    { name: "Mach-O universal", bytes: [0xca, 0xfe, 0xba, 0xbe] }
  ];
  const git = (args) => childProcess.execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" });
  const assertNotExecutable = (label, header, read) => {
    for (const magic of executableMagics) {
      assert.ok(
        !(read >= magic.bytes.length && magic.bytes.every((byte, index) => header[index] === byte)),
        `${label} is a tracked ${magic.name} executable; build with -o outside the repository and add it to .gitignore`
      );
    }
  };

  const tracked = git(["ls-files", "-z"]).split("\0").filter(Boolean);
  assert.ok(tracked.length > 0, "tracked file inventory must not be empty");
  for (const relativeFile of tracked) {
    const file = path.join(repoRoot, relativeFile);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
    const header = Buffer.alloc(4);
    const handle = fs.openSync(file, "r");
    let read = 0;
    try {
      read = fs.readSync(handle, header, 0, 4, 0);
    } finally {
      fs.closeSync(handle);
    }
    assertNotExecutable(relativeFile, header, read);
  }

  // Checking only the current tree would miss the very mistake this guards: a
  // binary committed and later deleted still ships in the branch's history and
  // is served from a public repository forever.
  let range = null;
  for (const base of ["origin/main", "main"]) {
    try {
      range = `${git(["merge-base", base, "HEAD"]).trim()}..HEAD`;
      break;
    } catch {
      /* base not present in this checkout */
    }
  }
  if (range === null) return;
  for (const revision of git(["rev-list", range]).split("\n").filter(Boolean)) {
    const introduced = git([
      "diff-tree",
      "--diff-filter=AM",
      "-r",
      "--no-commit-id",
      "--name-only",
      "-z",
      revision
    ])
      .split("\0")
      .filter(Boolean);
    for (const entry of introduced) {
      const blob = childProcess.execFileSync("git", ["show", `${revision}:${entry}`], {
        cwd: repoRoot,
        maxBuffer: 64 * 1024 * 1024
      });
      assertNotExecutable(`${entry} (introduced in ${revision.slice(0, 9)})`, blob, blob.length);
    }
  }
});

test("repository text files do not contain token-bearing GitHub HTTPS URLs", () => {
  const tokenExpression = /\$\{\{\s*(?:secrets\.[A-Za-z0-9_]+|github\.token)\s*\}\}/i;
  const credentialedGitHubTokenUser = new RegExp("x-access-" + "token", "i");
  const credentialedGithubUrl = /\bhttps:\/\/[^/\s"'`]+@github\.com(?:\b|[/:])/i;

  for (const file of listPolicyTextFiles()) {
    const relativeFile = path.relative(repoRoot, file);
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      const location = `${relativeFile}:${index + 1}`;
      assert.doesNotMatch(
        line,
        credentialedGitHubTokenUser,
        `${location} must not use credentialed GitHub token usernames; use checkout's authenticated origin or env-based auth instead`
      );
      assert.ok(
        !(/\bhttps?:\/\//i.test(line) && tokenExpression.test(line)),
        `${location} must not interpolate GitHub token contexts into URLs`
      );
      assert.doesNotMatch(
        line,
        credentialedGithubUrl,
        `${location} must not embed credentials in GitHub HTTPS URLs`
      );
    }
  }
});

test("scheduled manual concurrency groups reject event-specific expressions", () => {
  assert.equal(hasStableConcurrencyGroup({ group: "auto-release" }), true);
  assert.equal(hasStableConcurrencyGroup({ group: "'auto-release'" }), true);
  assert.equal(hasStableConcurrencyGroup({ group: "!!str auto-release" }), true);
  assert.equal(hasStableConcurrencyGroup({ group: '"${{ github.workflow }}"' }), true);
  assert.equal(hasStableConcurrencyGroup({ group: "${{ github.workflow }}" }), true);
  assert.equal(hasStableConcurrencyGroup({ group: "${{ github.ref }}" }), false);
  assert.equal(hasStableConcurrencyGroup({ group: "${{ github.event.schedule || github.run_id }}" }), false);
  assert.equal(hasStableConcurrencyGroup({ group: "release-${{ github.run_number }}" }), false);
});

test("workflow trigger and concurrency parsers handle compact forms", () => {
  const compactBlock = `
on:
  !!str workflow_dispatch: {}
  schedule: [{ cron: "17 3 * * *" }]
concurrency: { group: auto-release, cancel-in-progress: false }
jobs: {}
`;
  const flowOn = `
on: { !!str workflow_dispatch: {}, schedule: [{ cron: "17 3 * * *" }] }
concurrency:
    group: \${{ github.workflow }}
    cancel-in-progress: false
jobs: {}
`;
  const flowSequenceOn = `
on: [!!str workflow_dispatch, schedule]
concurrency: !!map { group: !!str auto-release, cancel-in-progress: !!bool false }
jobs: {}
`;
  const childFlowOn = `
on:
  &events { workflow_dispatch: {}, schedule: [{ cron: "17 3 * * *" }] }
concurrency:
  !!map { group: auto-release, cancel-in-progress: false }
jobs: {}
`;
  const decoratedChildBlock = `
on: !!map
  workflow_dispatch: {}
  schedule: [{ cron: "17 3 * * *" }]
concurrency: !!map
  group: auto-release
  cancel-in-progress: false
jobs: {}
`;
  const decoratedMultilineFlow = `
on: !!map
  { workflow_dispatch: {},
    schedule: [{ cron: "17 3 * * *" }] }
concurrency: !!map
  { group: auto-release,
    cancel-in-progress: false }
jobs: {}
`;
  const sameLineOpenMultilineFlow = `
on: !!map {
  !!str workflow_dispatch: {}, # keep parsing after comments
  schedule: [{ cron: "17 3 * * *" }]
}
concurrency: !!map {
  group: !!str auto-release, # keep parsing after comments
  cancel-in-progress: !!bool false
}
jobs: {}
`;
  const explicitFlowKeys = `
on: { ? workflow_dispatch : {}, ? schedule : [{ cron: "17 3 * * *" }] }
concurrency: { ? group : auto-release, ? cancel-in-progress : false }
jobs: {}
`;
  const explicitBlockKeys = `
on:
  ? workflow_dispatch
  : {}
  ? schedule
  : [{ cron: "17 3 * * *" }]
concurrency:
  ? group
  : auto-release
  ? cancel-in-progress
  : false
jobs: {}
`;

  assert.equal(workflowHasTrigger(compactBlock, "workflow_dispatch"), true);
  assert.equal(workflowHasTrigger(compactBlock, "schedule"), true);
  assert.deepEqual(workflowConcurrency(compactBlock), {
    group: "auto-release",
    "cancel-in-progress": "false"
  });

  assert.equal(workflowHasTrigger(flowOn, "workflow_dispatch"), true);
  assert.equal(workflowHasTrigger(flowOn, "schedule"), true);
  assert.deepEqual(workflowConcurrency(flowOn), {
    group: "${{ github.workflow }}",
    "cancel-in-progress": "false"
  });

  assert.equal(workflowHasTrigger(flowSequenceOn, "workflow_dispatch"), true);
  assert.equal(workflowHasTrigger(flowSequenceOn, "schedule"), true);
  assert.equal(workflowHasTrigger(flowSequenceOn, "pull_request"), false);
  assert.deepEqual(workflowConcurrency(flowSequenceOn), {
    group: "auto-release",
    "cancel-in-progress": "false"
  });

  assert.equal(workflowHasTrigger(childFlowOn, "workflow_dispatch"), true);
  assert.equal(workflowHasTrigger(childFlowOn, "schedule"), true);
  assert.deepEqual(workflowConcurrency(childFlowOn), {
    group: "auto-release",
    "cancel-in-progress": "false"
  });

  assert.equal(workflowHasTrigger(decoratedChildBlock, "workflow_dispatch"), true);
  assert.equal(workflowHasTrigger(decoratedChildBlock, "schedule"), true);
  assert.deepEqual(workflowConcurrency(decoratedChildBlock), {
    group: "auto-release",
    "cancel-in-progress": "false"
  });

  assert.equal(workflowHasTrigger(decoratedMultilineFlow, "workflow_dispatch"), true);
  assert.equal(workflowHasTrigger(decoratedMultilineFlow, "schedule"), true);
  assert.equal(workflowHasTrigger(decoratedMultilineFlow, "pull_request"), false);
  assert.deepEqual(workflowConcurrency(decoratedMultilineFlow), {
    group: "auto-release",
    "cancel-in-progress": "false"
  });

  assert.equal(workflowHasTrigger(sameLineOpenMultilineFlow, "workflow_dispatch"), true);
  assert.equal(workflowHasTrigger(sameLineOpenMultilineFlow, "schedule"), true);
  assert.equal(workflowHasTrigger(sameLineOpenMultilineFlow, "pull_request"), false);
  assert.deepEqual(workflowConcurrency(sameLineOpenMultilineFlow), {
    group: "auto-release",
    "cancel-in-progress": "false"
  });

  assert.equal(workflowHasTrigger(explicitFlowKeys, "workflow_dispatch"), true);
  assert.equal(workflowHasTrigger(explicitFlowKeys, "schedule"), true);
  assert.equal(workflowHasTrigger(explicitFlowKeys, "pull_request"), false);
  assert.deepEqual(workflowConcurrency(explicitFlowKeys), {
    group: "auto-release",
    "cancel-in-progress": "false"
  });

  assert.equal(workflowHasTrigger(explicitBlockKeys, "workflow_dispatch"), true);
  assert.equal(workflowHasTrigger(explicitBlockKeys, "schedule"), true);
  assert.equal(workflowHasTrigger(explicitBlockKeys, "pull_request"), false);
  assert.deepEqual(workflowConcurrency(explicitBlockKeys), {
    group: "auto-release",
    "cancel-in-progress": "false"
  });
});

test("workflow policy scanners handle top-level explicit mappings", () => {
  const workflow = `
? "on"
: [workflow_dispatch, schedule]
? permissions
:
  contents: read
? concurrency
: { group: "\${{ github.ref }}", cancel-in-progress: false }
? jobs
:
  release:
    permissions:
      contents: write
    steps:
      - run: echo \${{ secrets.FOO }}
`;
  const jobs = jobSections(workflow);

  assert.equal(workflowHasTrigger(workflow, "workflow_dispatch"), true);
  assert.equal(workflowHasTrigger(workflow, "schedule"), true);
  assert.deepEqual(workflowConcurrency(workflow), {
    group: "${{ github.ref }}",
    "cancel-in-progress": "false"
  });
  assert.deepEqual(jobs.map((job) => job.name), ["release"]);
  assert.deepEqual(
    runScriptSections(workflow).map((section) => section.text.trim()),
    ["echo ${{ secrets.FOO }}"]
  );
  assert.equal(hasEffectivePermission(workflow, jobs[0].text, "contents", "write"), true);
});

// Scheduled and manual scans keep the same stable key. A new request
// cannot replace a pending scheduled scan in GitHub's concurrency queue.
const reapGroup = "${{ github.event_name == 'repository_dispatch' && 'build-lock-reaper-requested' || 'build-lock-reaper' }}";

test("scheduled manual workflows declare stable concurrency", () => {
  const checkedWorkflows = [];

  for (const workflow of listWorkflows()) {
    const text = readWorkflow(workflow);
    if (!workflowHasTrigger(text, "schedule") || !workflowHasTrigger(text, "workflow_dispatch")) {
      continue;
    }

    checkedWorkflows.push(workflow);
    assert.ok(
      hasStableConcurrencyGroup(workflowConcurrency(text)) ||
        (workflow === "reap-stale-locks.yml" && workflowConcurrency(text)?.group === reapGroup),
      `${workflow} must declare a workflow-level concurrency group that is stable across scheduled and manual runs`
    );
  }

  assert.deepEqual(checkedWorkflows.sort(), [
    "auto-release.yml",
    "dx-unity-automation-audit.yml",
    "lock-recovery-audit.yml",
    "merge-policy-audit.yml",
    "reap-stale-locks.yml",
    "reaper-delivery-audit.yml",
    "repin-consumer-locks.yml"
  ]);
});

test("reap stale locks workflow is reaping-only and cannot cancel recovery", () => {
  const text = readWorkflow("reap-stale-locks.yml");
  const concurrency = workflowConcurrency(text);
  const reapSteps = workflowJobStepMaps(text, "reap");
  const reapActionStep = reapSteps.find((step) => step.uses === "./.github/actions/reap-stale-locks");

  assert.equal(workflowHasTrigger(text, "schedule"), true);
  assert.equal(workflowHasTrigger(text, "workflow_dispatch"), true);
  assert.equal(workflowHasTrigger(text, "repository_dispatch"), true);
  assert.match(text, /^  repository_dispatch:\s*\n    types: \[build-lock-runner-blocked\]$/m);
  assert.doesNotMatch(text, /client_payload|github\.event\.|inputs\./);
  assert.match(text, /^    if: github\.event_name != 'repository_dispatch' \|\| \(github\.ref == 'refs\/heads\/main' && github\.ref_protected\)$/m);
  assert.deepEqual(
    jobSections(text).map((job) => job.name),
    ["reap"]
  );
  assert.equal(concurrency.group, reapGroup);
  assert.equal(concurrency["cancel-in-progress"], "false");
  assert.ok(reapActionStep, "reap job must call the local reap-stale-locks action");
  assert.equal(reapActionStep.with["lock-name"], "wallstop-organization-builds");
  assert.equal(reapActionStep.with.operation, "reap");
  assert.equal(reapActionStep.with["github-token"], "${{ github.token }}");
  assert.equal(reapActionStep.with["reservation-id"], undefined);
  assert.equal(reapActionStep.with["resource-safe"], undefined);
  assert.equal(reapActionStep.with["incident-id"], undefined);
  assert.equal(reapActionStep.with["portal-cleanup-confirmed"], undefined);
  assert.equal(reapActionStep.env.BUILD_LOCK_APP_ID, "${{ secrets.BUILD_LOCK_APP_ID }}");
  assert.equal(
    reapActionStep.env.BUILD_LOCK_APP_PRIVATE_KEY,
    "${{ secrets.BUILD_LOCK_APP_PRIVATE_KEY }}"
  );
  assert.equal(reapActionStep.env.BUILD_LOCK_TOKEN, undefined);
  assert.doesNotMatch(text, /ORG_BUILD_LOCK_TOKEN/);
});

test("proof-bearing recovery uses an uncancellable workflow separate from scheduled reaping", () => {
  const text = readWorkflow("recover-build-lock.yml");
  const concurrency = workflowConcurrency(text);
  const recoverSteps = workflowJobStepMaps(text, "recover");
  const recoverActionStep = recoverSteps.find((step) => step.uses === "./.github/actions/reap-stale-locks");

  assert.equal(workflowHasTrigger(text, "schedule"), false);
  assert.equal(workflowHasTrigger(text, "workflow_dispatch"), true);
  assert.deepEqual(jobSections(text).map((job) => job.name), ["recover"]);
  assert.equal(concurrency, null, "proof-bearing recovery must not use automatic cancellation");
  assert.ok(recoverActionStep, "recovery job must call the local reap-stale-locks action");
  assert.equal(recoverActionStep.with["lock-name"], "wallstop-organization-builds");
  assert.equal(recoverActionStep.with.operation, "${{ inputs.operation }}");
  assert.match(recoverActionStep.with["reservation-id"], /inputs\['reservation-id'\]/);
  assert.match(recoverActionStep.with["resource-safe"], /inputs\['resource-safe'\]/);
  assert.match(recoverActionStep.with["incident-id"], /inputs\['incident-id'\]/);
  assert.match(recoverActionStep.with["portal-cleanup-confirmed"], /inputs\['portal-cleanup-confirmed'\]/);
  assert.equal(recoverActionStep.env.BUILD_LOCK_APP_ID, "${{ secrets.BUILD_LOCK_APP_ID }}");
  assert.equal(
    recoverActionStep.env.BUILD_LOCK_APP_PRIVATE_KEY,
    "${{ secrets.BUILD_LOCK_APP_PRIVATE_KEY }}"
  );
  assert.equal(recoverActionStep.env.BUILD_LOCK_READER_APP_ID, undefined);
  assert.equal(recoverActionStep.env.BUILD_LOCK_READER_APP_PRIVATE_KEY, undefined);
});

// Issue #387: a consumer or operator must be able to ask what blocks admission
// without a write and without an attestation.
test("recovery workflow offers a read-only status operation", () => {
  const text = readWorkflow("recover-build-lock.yml");
  const recoverActionStep = workflowJobStepMaps(text, "recover")
    .find((step) => step.uses === "./.github/actions/reap-stale-locks");

  assert.match(text, /^\s{6}operation:\s*$/m);
  assert.match(text, /^\s{10}- recover\s*$/m);
  assert.match(text, /^\s{10}- recover-incident\s*$/m);
  assert.match(text, /^\s{10}- status\s*$/m);
  assert.equal(recoverActionStep.with.operation, "${{ inputs.operation }}");
  assert.equal(recoverActionStep.with["github-token"], "${{ github.token }}");
  assert.ok(
    hasEffectivePermission(text, jobSections(text)[0].text, "actions", "read"),
    "the status read of the last reaper run needs actions: read"
  );
});

test("reaper delivery audit is independent, least privilege, and fail-closed", () => {
  const text = readWorkflow("reaper-delivery-audit.yml");
  const concurrency = workflowConcurrency(text);
  const jobs = jobSections(text);
  const steps = workflowJobStepMaps(text, "audit");
  const auditStep = steps.find((step) => step.name === "Audit scheduled reaper delivery");

  assert.equal(workflowHasTrigger(text, "schedule"), true);
  assert.equal(workflowHasTrigger(text, "workflow_dispatch"), true);
  assert.equal(workflowHasTrigger(text, "workflow_run"), true);
  assert.match(text, /workflows:\s*\["Reap stale build locks"\]/);
  assert.match(text, /types:\s*\[completed\]/);
  assert.deepEqual(jobs.map((job) => job.name), ["audit"]);
  assert.equal(concurrency.group, "reaper-delivery-audit");
  assert.equal(concurrency["cancel-in-progress"], "false");
  assert.equal(hasEffectivePermission(text, jobs[0].text, "actions", "read"), true);
  assert.equal(hasEffectivePermission(text, jobs[0].text, "issues", "write"), true);
  assert.equal(hasEffectivePermission(text, jobs[0].text, "contents", "read"), true);
  assert.ok(auditStep, "monitor workflow must run the committed audit command");
  assert.equal(auditStep.env.GITHUB_TOKEN, "${{ github.token }}");
  assert.equal(auditStep.env.GITHUB_REPOSITORY, "${{ github.repository }}");
  assert.equal(auditStep.env.GITHUB_API_URL, "${{ github.api_url }}");
  assert.match(auditStep.run, /--workflow=reap-stale-locks\.yml/);
  assert.match(auditStep.run, /--max-delivery-delay=30m/);
  assert.match(auditStep.run, /--max-run-duration=15m/);
  assert.doesNotMatch(auditStep.run, /\$\{\{\s*(?:secrets\.|github\.token)/);
  assert.doesNotMatch(text, /BUILD_LOCK_(?:APP|READER|TOKEN)/);
});

test("build lock incident recovery audit is independent, least privilege, and read-only", () => {
  const text = readWorkflow("lock-recovery-audit.yml");
  const facts = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "docs", "operations-facts.json"), "utf8")
  );
  const concurrency = workflowConcurrency(text);
  const jobs = jobSections(text);
  const steps = workflowJobStepMaps(text, "audit");
  const checkout = steps.find((step) => step.name === "Checkout");
  const auditStep = steps.find((step) => step.name === "Audit active build lock incident");

  assert.equal(workflowHasTrigger(text, "schedule"), true);
  assert.equal(workflowHasTrigger(text, "workflow_dispatch"), true);
  assert.deepEqual(jobs.map((job) => job.name), ["audit"]);
  assert.equal(concurrency.group, "build-lock-incident-recovery-audit");
  assert.equal(concurrency["cancel-in-progress"], "false");
  assert.equal(hasEffectivePermission(text, jobs[0].text, "contents", "read"), true);
  assert.equal(hasEffectivePermission(text, jobs[0].text, "issues", "write"), true);
  assert.equal(hasEffectivePermission(text, jobs[0].text, "actions", "read"), false);
  assert.ok(checkout, "audit job must check out the committed monitor source");
  assert.equal(checkout.with["persist-credentials"], "false");
  assert.ok(auditStep, "audit job must run the committed monitor command");
  assert.equal(auditStep.env.GITHUB_TOKEN, "${{ github.token }}");
  assert.equal(auditStep.env.GITHUB_API_URL, "${{ github.api_url }}");
  assert.equal(auditStep.env.GITHUB_SERVER_URL, "${{ github.server_url }}");
  assert.equal(auditStep.env.GITHUB_REPOSITORY, "${{ github.repository }}");
  assert.match(auditStep.run, /--lock=wallstop-organization-builds/);
  assert.match(auditStep.run, /--state-ref=lock-state/);
  assert.doesNotMatch(auditStep.run, /\$\{\{\s*(?:secrets\.|github\.token)/);
  assert.doesNotMatch(text, /BUILD_LOCK_(?:APP|READER|TOKEN)/);
  assert.match(
    text,
    new RegExp(`cron:\\s*"${escapeRegExp(facts.incidentRecoveryAudit.schedule)}"`),
    "monitor cadence must match the published operational fact"
  );
});

test("build lock incident recovery evidence is published only by the read-only monitor", () => {
  const monitor = fs.readFileSync(
    path.join(repoRoot, "cmd", "lock-recovery-audit", "main.go"),
    "utf8"
  );
  const facts = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "docs", "operations-facts.json"), "utf8")
  );

  assert.match(monitor, new RegExp(`alertMarker\\s*=\\s*"<!-- ${facts.incidentRecoveryAudit.alertMarker} -->"`));
  assert.equal(
    monitor.includes("BUILD_LOCK_APP") || monitor.includes("BUILD_LOCK_READER"),
    false,
    "the monitor must never reference writer or reader App credentials"
  );
  for (const mutation of ["http.MethodPut", "http.MethodDelete"]) {
    assert.equal(monitor.includes(mutation), false, `the monitor must never issue ${mutation} requests`);
  }
  assert.match(
    monitor,
    new RegExp(`recoveryWorkflowPath\\s*=\\s*"${escapeRegExp(facts.incidentRecoveryAudit.recoveryWorkflow)}"`),
    "the published recovery workflow path must match the operational fact"
  );
  assert.match(
    workflowJobStepMaps(readWorkflow("lock-recovery-audit.yml"), "audit").find(
      (step) => step.name === "Audit active build lock incident"
    ).run,
    new RegExp(`--state-ref=${escapeRegExp(facts.incidentRecoveryAudit.stateRef)}\\b`),
    "the audited state ref must match the operational fact"
  );
  assert.equal(
    workflowJobStepMaps(readWorkflow("lock-recovery-audit.yml"), "audit").some(
      (step) => step.uses === "./.github/actions/reap-stale-locks"
    ),
    false,
    "the monitor must never invoke the state-writing lock action"
  );
});

test("incident monitor stays bound to the committed runtime's incident contract", () => {
  // The monitor reads state the committed runtime writes. If the runtime raises
  // its schema ceiling or adds an incident field, the monitor would silently
  // classify every real incident as unprovable and stop publishing alerts, and
  // nothing else in the repository would fail.
  const runtime = fs.readFileSync(path.join(repoRoot, ".github", "dist", "build-lock.js"), "utf8");
  const monitor = fs.readFileSync(path.join(repoRoot, "cmd", "lock-recovery-audit", "main.go"), "utf8");

  const runtimeSchema = runtime.match(/const MAX_SCHEMA_VERSION = (\d+);/);
  const monitorSchema = monitor.match(/supportedSchemaVersion\s*=\s*(\d+)/);
  assert.ok(runtimeSchema && monitorSchema, "both schema ceilings must be declared as literals");
  assert.equal(
    monitorSchema[1],
    runtimeSchema[1],
    "the monitor's supported schema ceiling must track MAX_SCHEMA_VERSION"
  );

  const normalized = runtime.match(/function normalizeIncident\(incident\)[\s\S]*?const normalized = \{([\s\S]*?)\n {2}\};/);
  assert.ok(normalized, "normalizeIncident must keep a readable normalized field list");
  const runtimeFields = [...normalized[1].matchAll(/^\s{4}([A-Za-z]+):/gm)].map((match) => match[1]);
  const monitorFields = [
    ...monitor
      .match(/type incident struct \{([\s\S]*?)\n\}/)[1]
      .matchAll(/`json:"([A-Za-z]+)"`/g)
  ].map((match) => match[1]);

  assert.ok(runtimeFields.length > 0, "runtime incident fields must be discoverable");
  assert.deepEqual(
    monitorFields.slice().sort(),
    runtimeFields.slice().sort(),
    "the monitor's incident struct must accept exactly the runtime's incident fields"
  );

  // The digest is computed over a specific field list in a specific order. The
  // monitor's pinned digest vectors only bind it against its own past output, so
  // without this the runtime could add or reorder a digest field and every real
  // incident would silently classify as unprovable, leaving the alert unopened.
  const digestInput = runtime.match(
    /function incidentEvidenceDigest\(incident\)[\s\S]*?JSON\.stringify\(\{([\s\S]*?)\n {4}\}\)/
  );
  assert.ok(digestInput, "incidentEvidenceDigest must keep a readable stringify literal");
  const runtimeDigestFields = [...digestInput[1].matchAll(/^\s{6}([A-Za-z]+):/gm)].map((match) => match[1]);
  const monitorDigestFields = [
    ...monitor
      .match(/type digestPayload struct \{([\s\S]*?)\n\}/)[1]
      .matchAll(/`json:"([A-Za-z]+)"`/g)
  ].map((match) => match[1]);

  assert.ok(runtimeDigestFields.length > 0, "runtime digest fields must be discoverable");
  assert.deepEqual(
    monitorDigestFields,
    runtimeDigestFields,
    "the monitor's digest payload must match the runtime's digest input field-for-field, in order"
  );
});

test("semantic-release GitHub workflows declare required token permissions", () => {
  const releaseConfig = JSON.parse(fs.readFileSync(path.join(__dirname, "..", ".releaserc.json"), "utf8"));
  const plugins = Array.isArray(releaseConfig.plugins) ? releaseConfig.plugins : [];
  const usesGithubPlugin = plugins.some(isGithubReleasePlugin);

  if (!usesGithubPlugin) {
    return;
  }

  const checkedJobs = [];

  for (const workflow of listWorkflows()) {
    const text = readWorkflow(workflow);
    for (const job of jobSections(text)) {
      if (!/semantic-release/.test(job.text)) {
        continue;
      }

      checkedJobs.push(`${workflow}:${job.name}`);
      assert.ok(
        hasEffectivePermission(text, job.text, "contents", "write"),
        `${workflow} job ${job.name} must grant contents: write so @semantic-release/github can publish releases and tags`
      );
      assert.ok(
        hasEffectivePermission(text, job.text, "issues", "write"),
        `${workflow} job ${job.name} must grant issues: write for @semantic-release/github issue updates`
      );
      assert.ok(
        hasEffectivePermission(text, job.text, "pull-requests", "write"),
        `${workflow} job ${job.name} must grant pull-requests: write for @semantic-release/github PR updates`
      );
    }
  }

  assert.deepEqual(checkedJobs, ["auto-release.yml:release"]);
});

test("semantic-release workflows serialize releases without canceling active publishes", () => {
  const checkedWorkflows = [];

  for (const workflow of listWorkflows()) {
    const text = readWorkflow(workflow);
    if (!jobSections(text).some((job) => /semantic-release/.test(job.text))) {
      continue;
    }

    checkedWorkflows.push(workflow);
    const concurrency = workflowConcurrency(text);
    assert.ok(
      hasStableConcurrencyGroup(concurrency),
      `${workflow} must declare a workflow-level concurrency group so release jobs cannot overlap`
    );
    assert.equal(
      concurrency["cancel-in-progress"],
      "false",
      `${workflow} release concurrency must queue behind an active publish instead of canceling it mid-release`
    );
  }

  assert.deepEqual(checkedWorkflows, ["auto-release.yml"]);
});

test("semantic-release runtime and configured plugins are exact", () => {
  const text = readWorkflow("auto-release.yml");

  assert.match(text, /^\s*semantic_version:\s*25\.0\.9\s*$/m);
  for (const plugin of [
    "@semantic-release/commit-analyzer@13.0.1",
    "@semantic-release/release-notes-generator@14.1.1",
    "@semantic-release/github@12.0.10"
  ]) {
    assert.match(text, new RegExp(`^\\s*${plugin.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}\\s*$`, "m"));
  }
});

test("Dependabot auto-merge handles successful CI reruns", () => {
  const text = readWorkflow("dependabot-auto-merge.yml");

  assert.match(text, /^\s*workflow_run:\s*$/m);
  assert.match(text, /^\s*workflows:\s*\[Build lock CI\]\s*$/m);
  assert.match(text, /^\s*types:\s*\[completed\]\s*$/m);
  assert.match(text, /github\.event\.workflow_run\.conclusion == 'success'/);
  assert.match(text, /github\.event\.workflow_run\.head_repository\.full_name == github\.repository/);
});

test("Dependabot auto-merge CI gate is exact-head and workflow-filtered", () => {
  const text = readWorkflow("dependabot-auto-merge.yml");

  assert.match(text, /gh api -X GET "repos\/\$\{REPOSITORY\}\/actions\/runs"/);
  assert.match(text, /-f head_sha="\$\{PR_HEAD_SHA\}"/);
  assert.match(text, /map\(select\(\.workflow_id == \$\{ci_workflow_id\} and \.event == \\"pull_request\\"\)\)/);
  assert.match(text, /run_conclusion="\$\(jq -r '\.conclusion'/);
  assert.doesNotMatch(text, /actions\/workflows\/\$\{CI_WORKFLOW_FILE\}\/runs/);
  assert.doesNotMatch(text, /gh api[^\n]*\|\|\s*true/);
  assert.doesNotMatch(text, /@\s*tsv/);
});

test("Dependabot auto-merge uses one concurrency key for PR and CI completion triggers", () => {
  const text = readWorkflow("dependabot-auto-merge.yml");

  assert.match(text, /group:\s*dependabot-automerge-\$\{\{\s*github\.event\.pull_request\.head\.sha\s*\|\|\s*github\.event\.workflow_run\.head_sha\s*\|\|\s*github\.run_id\s*\}\}/);
  assert.doesNotMatch(text, /github\.event\.pull_request\.head\.ref\s*\|\|\s*github\.event\.workflow_run\.head_branch/);
  assert.doesNotMatch(text, /github\.event\.pull_request\.number\s*\|\|\s*github\.event\.workflow_run\.head_sha/);
  assert.match(text, /cancel-in-progress:\s*true/);
});

test("Dependabot auto-merge revalidates PR identity before merging", () => {
  const text = readWorkflow("dependabot-auto-merge.yml");

  assert.match(text, /pr_author="\$\(jq -r '\.user\.login'/);
  assert.match(text, /\$\{pr_author\}" != "dependabot\[bot\]"/);
  assert.match(text, /pr_draft="\$\(jq -r '\.draft'/);
  assert.match(text, /EVENT_PR_HEAD_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \|\| '' \}\}/);
  assert.match(text, /\$\{EVENT_NAME\}" == "pull_request_target" && "\$\{pr_head_sha\}" != "\$\{EVENT_PR_HEAD_SHA\}"/);
  assert.match(text, /event head \$\{EVENT_PR_HEAD_SHA\} is stale because the current head is \$\{pr_head_sha\}/);
  assert.match(text, /current_head_sha="\$\(jq -r '\.head\.sha'/);
  assert.match(text, /\$\{current_head_sha\}" != "\$\{PR_HEAD_SHA\}"/);
  assert.match(text, /skipping stale auto-merge attempt\."\s*\n\s*exit 0/);
  assert.match(text, /auto_merge_enabled="\$\(jq -r '\.auto_merge != null'/);
  assert.doesNotMatch(text, /refusing to enable auto-merge for stale CI[\s\S]*exit 1/);
});

test("privileged Dependabot auto-merge workflow does not check out PR code", () => {
  const text = readWorkflow("dependabot-auto-merge.yml");

  assert.match(text, /^\s*pull_request_target:\s*$/m);
  assert.doesNotMatch(text, /uses:\s*actions\/checkout@/);
});

test("enrollment required contexts stay synchronized with merge-policy expectations", () => {
  const policy = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "unity-enrollment-policy.json"), "utf8")
  );
  const expectations = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "merge-policy-expectations.json"), "utf8")
  );
  const audited = new Map(
    policy.repositories.map((repository) => [repository.repository, repository.requiredContexts ?? []])
  );
  const reviewed = new Map(
    expectations.repositories.map((repository) => [repository.repository, repository.requiredContexts ?? []])
  );
  assert.deepEqual(
    [...audited.keys()].sort(),
    [...reviewed.keys()].sort(),
    "the enrollment policy and merge-policy expectations must cover the same repositories"
  );
  for (const [repository, contexts] of audited) {
    assert.deepEqual(
      contexts,
      reviewed.get(repository),
      `${repository} required contexts must match merge-policy expectations`
    );
  }
});

// Every Go reader of reviewed evidence now imports internal/jsonstrict. A change
// confined to the guard must still re-run the audits that depend on it, or a
// commit that only edits the rule would leave both audits on the old behaviour.
test("audits that read the shared encoding guard trigger on a change to it", () => {
  const guardPath = "internal/jsonstrict/**";
  // The lock recovery audit runs on a schedule only, so it needs no filter.
  for (const file of [
    ".github/workflows/merge-policy-audit.yml",
    ".github/workflows/unity-enrollment-audit.yml"
  ]) {
    const source = fs.readFileSync(path.join(repoRoot, file), "utf8");
    const triggers = source.split(/^  schedule:/m)[0];
    assert.ok(
      triggers.split("\n").some((line) => line.trim() === `- "${guardPath}"`),
      `${file} must trigger on ${guardPath}`
    );
  }
});

test("only a reviewed manual run can inspect the watchdog and upload one ciphertext", () => {
  const text = readWorkflow("inspect-runner-watchdog.yml");
  assert.equal(workflowHasTrigger(text, "workflow_dispatch"), true);
  for (const trigger of ["pull_request", "pull_request_target", "workflow_run", "schedule", "push", "repository_dispatch"]) {
    assert.equal(workflowHasTrigger(text, trigger), false);
  }
  assert.match(text, /^permissions:\s+contents: read\n\njobs:/m);
  for (const job of jobSections(text)) {
    assert.match(job.text, /^    if: github\.ref == 'refs\/heads\/main' && github\.ref_protected && github\.sha == inputs\.expected-head-sha && github\.actor_id == '1045249' && github\.actor == github\.triggering_actor$/m);
    assert.match(job.text, /^    timeout-minutes: 5$/m);
    assert.doesNotMatch(job.text, /continue-on-error|permissions:|always\(\)/);
    if (job.name === "inspect") {
      assert.match(job.text, /^    needs: runner-preflight$/m);
      assert.ok(job.text.includes("    runs-on:\n      group: org/default\n      labels: ${{ fromJSON(needs.runner-preflight.outputs.labels) }}"));
      assert.doesNotMatch(job.text, /secrets\.|github\.token|BUILD_LOCK|UNITY_/i);
    }
  }
  const preflight = workflowJobStepMaps(text, "runner-preflight");
  assert.match(text, /runner-registration-freeze:\n        description: [^\n]+\n        type: boolean\n        required: true\n        default: false/);
  assert.equal(preflight[0].run, 'test "$GITHUB_REF" = refs/heads/main && test "$FROZEN" = true');
  assert.deepEqual(preflight[0].env, { FROZEN: "${{ inputs.runner-registration-freeze }}" });
  assert.equal(preflight.at(-1).run, "node .github/dist/watchdog-runners.js");
  assert.equal(preflight.at(-1).id, "check");
  assert.equal(preflight.at(-1).env.TARGET, "${{ inputs.target }}");
  assert.doesNotMatch(text, /inputs.recipient/);
  const [guard, ...steps] = workflowJobStepMaps(text, "inspect");
  assert.equal(guard.run, watchdogHostCheck);
  assert.equal(guard.shell, "pwsh");
  assert.deepEqual(guard.env, { TARGET: "${{ inputs.target }}" });
  assert.equal(guard.if, undefined);
  assert.equal(steps.length, 3);
  assert.match(steps[0].uses, /^actions\/checkout@[a-f0-9]{40}$/);
  assert.deepEqual(steps[0].with, { "persist-credentials": "false" });
  assert.equal(steps[1].run, "./tools/workflows/inspect-watchdog.ps1");
  assert.equal(steps[1].shell, "pwsh");
  assert.deepEqual(steps[1].env, {
    TARGET: "${{ inputs.target }}"
  });
  assert.match(steps[2].uses, /^actions\/upload-artifact@[a-f0-9]{40}$/);
  assert.deepEqual(steps[2].with, {
    name: "watchdog-${{ github.run_id }}-${{ github.run_attempt }}",
    path: "${{ runner.temp }}/watchdog-${{ github.run_id }}-${{ github.run_attempt }}.cms",
    "retention-days": "1",
    "if-no-files-found": "error"
  });
});
