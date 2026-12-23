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

// Only errors that this module creates have a public explanation. Never
// print an API message, a response field or a credential error.
const explanations = new WeakMap();
function stop(explanation) {
  const error = new Error("Runner inspection stopped.");
  explanations.set(error, explanation);
  throw error;
}

function preflightMessage(error) {
  return "Cannot verify the approved runner set. " +
    (explanations.get(error) || "Unexpected inspection failure.");
}

// The ordinary registration action publishes every matching runner name.
// This one-off inspection returns only the reviewed scheduling labels.
function targetLabels(target, runners) {
  const approved = ["ELI-MACHINE", "DAD-MACHINE"];
  const platforms = ["windows", "linux", "macos"];
  const labels = ["self-hosted", "Windows", "RAM-64GB"];
  if (approved.includes(target)) {
    labels.push(target === "ELI-MACHINE" ? "fast" : "DAD-MACHINE");
  } else if (target !== "Windows-pool") {
    stop("The target is invalid.");
  }
  // The owner freezes registrations, membership and labels from dispatch
  // through completion. Check every member, including non-matching hosts.
  if (!Array.isArray(runners)) stop("The member list is incomplete or inconsistent.");
  const seen = new Set();
  for (const runner of runners) {
    if (!runner || typeof runner.name !== "string" || !runner.name.trim() || runner.name !== runner.name.trim()) {
      stop("A member record is incomplete.");
    }
    if (typeof runner.os !== "string") stop("A member platform is missing.");
    // Compare only printable ASCII labels. A different case fold can
    // otherwise hide a possible match on a different host.
    if (!Array.isArray(runner.labels) || runner.labels.some((label) => !label || typeof label.name !== "string" ||
        !label.name.trim() || label.name.trim() !== label.name || /[^\x20-\x7e]/.test(label.name))) {
      stop("A member has invalid labels.");
    }
    const key = runner.name.toLowerCase();
    if (seen.has(key)) stop("Member names are not unique.");
    seen.add(key);
    const os = runner.os.toLowerCase();
    const names = new Set(runner.labels.map((label) => label.name.toLowerCase()));
    const platform = os === "osx" ? "macos" : os;
    if (!platforms.includes(platform)) stop("A member platform is unsupported.");
    if (!names.has(platform) || platforms.some((label) => label !== platform && names.has(label))) {
      stop("A platform label is missing or inconsistent.");
    }
    if (approved.includes(runner.name.toUpperCase()) && (platform !== "windows" || !approved.includes(runner.name))) {
      stop("An approved member has an inconsistent identity.");
    }
  }
  // Group membership alone does not make a runner eligible. Require
  // all requested labels and include offline and busy registrations.
  const matches = matchingRegisteredRunners(runners, labels.map((label) => label.toLowerCase()));
  const allowed = target === "Windows-pool" ? approved : [target];
  if (!matches.length) stop("No approved runner matches the requested labels.");
  if (matches.some((runner) => !allowed.includes(runner.name))) {
    stop("The requested labels match a different runner.");
  }
  return labels;
}

async function preflight() {
  const owner = "Ambiguous-Interactive";
  const repository = "ambiguous-organization-build-lock";
  const appId = process.env.BUILD_LOCK_READER_APP_ID;
  if (process.env.GITHUB_REF !== "refs/heads/main" ||
      process.env.GITHUB_REPOSITORY !== `${owner}/${repository}` || !/^[1-9][0-9]*$/.test(appId)) {
    stop("The inspection context is invalid.");
  }
  // Shared retry warnings can include the group ID and API response.
  // Fail this manual inspection on the first error and emit only the fixed message.
  const apiOptions = runnerInventoryApiOptions(AbortSignal.timeout(RUNNER_INVENTORY_TIMEOUT_MS), { maxAttempts: 1 });
  let auth;
  try {
    auth = createGitHubAppAuth({
      appId, owner, privateKey: process.env.BUILD_LOCK_READER_APP_PRIVATE_KEY,
      permissions: { organization_self_hosted_runners: "read" },
      apiOptions
    });
  } catch {
    stop("Could not obtain reader access.");
  }
  // Match the workflow's org/default group. A repository runner with
  // the same labels must never receive the job.
  // This fleet fits on one page. Never combine changing inventories.
  const inventory = (field) => async (path) => {
    const groups = field === "runner_groups";
    // The client can request a new token after a 401. Track the source
    // here because the client can wrap the original error.
    let tokenFailed = false;
    const reader = {
      ...auth,
      async getToken(options) {
        try {
          return await auth.getToken(options);
        } catch (error) {
          tokenFailed = true;
          throw error;
        }
      }
    };
    let page;
    try {
      page = await api("GET", path, undefined, reader, apiOptions);
    } catch (error) {
      if (error?.status === 429 || (error?.status === 403 && error.retryable === true)) {
        if (tokenFailed) stop("GitHub limited reader authentication requests.");
        stop(groups ? "GitHub limited group list requests." : "GitHub limited member list requests.");
      }
      if (tokenFailed) stop("Could not obtain reader access.");
      if ([401, 403, 404].includes(error?.status)) {
        stop(groups ? "The reader cannot access the group list." : "The reader cannot access group members.");
      }
      stop(groups ? "Could not read the group list." : "Could not read group members.");
    }
    const rows = page?.[field];
    if (!Array.isArray(rows) || rows.length !== page.total_count || rows.length > 100 ||
        rows.some((row) => !Number.isSafeInteger(row?.id) || row.id <= 0 ||
          typeof row.name !== "string" || !row.name) ||
        new Set(rows.map((row) => row.id)).size !== rows.length) {
      stop(groups ? "The group list is incomplete or inconsistent." : "The member list is incomplete or inconsistent.");
    }
    return page;
  };
  const groups = await readAllRunnerGroups(owner, repository, inventory("runner_groups"), 1);
  const defaults = groups.filter((group) => group.name.trim().toLowerCase() === "default");
  if (!defaults.length) stop("The default group is not visible.");
  // Only an explicit inherited flag can rule out a second local match.
  if (defaults.some((group) => group.name !== group.name.trim())) stop("The group list is incomplete or inconsistent.");
  if (defaults.some((group) => typeof group.inherited !== "boolean")) stop("The default group has an unverified origin.");
  const local = defaults.filter((group) => group.inherited === false);
  if (!local.length) stop("The default group has an unverified origin.");
  if (local.length !== 1) stop("The default group name is ambiguous.");
  if (local[0].default !== true) stop("The default group flag is absent or incorrect.");
  const runners = await readAllGroupRunners(owner, local[0].id, inventory("runners"), 1);
  const labels = targetLabels(process.env.TARGET, runners);
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `labels=${JSON.stringify(labels)}\n`);
}

if (require.main === module) {
  preflight().catch((error) => {
    console.error(preflightMessage(error));
    process.exitCode = 1;
  });
}

module.exports = { targetLabels, preflight, preflightMessage };
