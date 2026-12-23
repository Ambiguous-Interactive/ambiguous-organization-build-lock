"use strict";

const fs = require("node:fs");
const { api, createGitHubAppAuth } = require("./build-lock.js");
const {
  matchingRegisteredRunners,
  readAllRunnerGroups,
  readAllGroupRunners,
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
  // The owner freezes registrations, membership and labels from dispatch
  // through completion. Check every member, including non-matching hosts.
  function permittedMember(runner) {
    if (!runner || typeof runner.name !== "string" || !runner.name.trim() || runner.name !== runner.name.trim() ||
        typeof runner.os !== "string" || !Array.isArray(runner.labels) ||
        runner.labels.some((label) => !label || typeof label.name !== "string" ||
          !label.name.trim() || label.name.trim() !== label.name || /[\x00-\x1f\x7f]/.test(label.name))) {
      return false;
    }
    const os = runner.os.toLowerCase();
    const names = new Set(runner.labels.map((label) => label.name.toLowerCase()));
    if (os === "windows" || names.has("windows") || approved.includes(runner.name.toUpperCase())) {
      return os === "windows" && names.has("windows") && approved.includes(runner.name);
    }
    return (os === "linux" && names.has("linux")) ||
      (["macos", "osx"].includes(os) && names.has("macos"));
  }
  if (!Array.isArray(runners) || !runners.every(permittedMember) ||
      new Set(runners.map((runner) => runner.name.toLowerCase())).size !== runners.length) {
    throw new Error("Unexpected runner group membership.");
  }
  const matches = matchingRegisteredRunners(runners, labels.map((label) => label.toLowerCase()));
  const allowed = target === "Windows-pool" ? approved : [target];
  if (!matches.length || matches.some((runner) => !allowed.includes(runner.name))) {
    throw new Error("The labels must select only approved runners.");
  }
  return labels;
}

async function preflight() {
  const owner = "Ambiguous-Interactive";
  const repository = "ambiguous-organization-build-lock";
  const appId = process.env.BUILD_LOCK_READER_APP_ID;
  if (process.env.GITHUB_REF !== "refs/heads/main" ||
      process.env.GITHUB_REPOSITORY !== `${owner}/${repository}` || !/^[1-9][0-9]*$/.test(appId)) {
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
  // Match the workflow's org/default group. A repository runner with
  // the same labels must never receive the job.
  // This fleet fits on one page. Never combine changing inventories.
  const inventory = (field) => async (path) => {
    const page = await api("GET", path, undefined, auth, apiOptions);
    const rows = page?.[field];
    if (!Array.isArray(rows) || rows.length !== page.total_count || rows.length > 100 ||
        rows.some((row) => !Number.isSafeInteger(row?.id) || row.id <= 0 ||
          typeof row.name !== "string" || !row.name) ||
        new Set(rows.map((row) => row.id)).size !== rows.length) {
      throw new Error("Incomplete runner inventory.");
    }
    return page;
  };
  const groups = (await readAllRunnerGroups(owner, repository, inventory("runner_groups"), 1)).filter(
    (group) => group.name.toLowerCase() === "default" && group.inherited === false
  );
  if (groups.length !== 1 || groups[0].default !== true) {
    throw new Error("The approved runner group is missing or ambiguous.");
  }
  const runners = await readAllGroupRunners(owner, groups[0].id, inventory("runners"), 1);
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
