"use strict";

const fs = require("node:fs");
const { api, createGitHubAppAuth } = require("./build-lock.js");
const {
  matchingRegisteredRunners,
  readAccessibleOrganizationRunners,
  runnerInventoryApiOptions,
  RUNNER_INVENTORY_TIMEOUT_MS
} = require("./check-unity-runners.js");

// The ordinary registration action publishes every matching runner name.
// This one-off inspection returns only the reviewed scheduling labels.
function targetLabels(target, runners) {
  const approved = ["ELI-MACHINE", "DAD-MACHINE"];
  const labels = ["self-hosted", "Windows", "RAM-64GB"];
  if (approved.includes(target)) {
    labels.push(target === "ELI-MACHINE" ? "fast" : "DAD-MACHINE");
  } else if (target !== "Windows-pool") {
    throw new Error("Invalid target.");
  }
  if (runners.some((runner) => !Array.isArray(runner.labels) ||
    runner.labels.some((label) => !label || typeof label.name !== "string"))) {
    throw new Error("Incomplete runner inventory.");
  }
  const matches = matchingRegisteredRunners(runners, labels.map((label) => label.toLowerCase()));
  const allowed = target === "Windows-pool" ? approved : [target];
  if (!matches.length || matches.some((runner) => !allowed.includes(runner.name)) ||
      new Set(matches.map((runner) => runner.name)).size !== matches.length) {
    throw new Error("The labels must select only approved runners.");
  }
  return labels;
}

async function preflight() {
  const owner = "Ambiguous-Interactive";
  const repository = "ambiguous-organization-build-lock";
  const appId = process.env.BUILD_LOCK_READER_APP_ID;
  if (process.env.GITHUB_REPOSITORY !== `${owner}/${repository}` || !/^[1-9][0-9]*$/.test(appId)) {
    throw new Error("Invalid inspection context.");
  }
  // Shared retry warnings can include the group ID and API response.
  // Fail this manual inspection on the first error and emit only the fixed message.
  const apiOptions = runnerInventoryApiOptions(AbortSignal.timeout(RUNNER_INVENTORY_TIMEOUT_MS), { maxAttempts: 1 });
  const auth = createGitHubAppAuth({
    appId, owner, privateKey: process.env.BUILD_LOCK_READER_APP_PRIVATE_KEY,
    permissions: { organization_self_hosted_runners: "read" },
    apiOptions
  });
  const runners = await readAccessibleOrganizationRunners(owner, repository, (path) =>
    api("GET", path, undefined, auth, apiOptions)
  );
  const labels = targetLabels(process.env.TARGET, runners);
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `labels=${JSON.stringify(labels)}\n`);
}

if (require.main === module) {
  preflight().catch(() => {
    console.error("Cannot verify the approved runner set. Check inventory access and labels.");
    process.exitCode = 1;
  });
}

module.exports = { targetLabels, preflight };
