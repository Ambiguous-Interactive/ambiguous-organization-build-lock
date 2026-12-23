#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("node:path");
const crypto = require("crypto");
const { TextDecoder, isDeepStrictEqual } = require("node:util");
const { requireCurrentPrHead } = require("./require-current-pr-head.js");

const API_ROOT = process.env.GITHUB_API_URL || "https://api.github.com";
const MODE = process.env.BUILD_LOCK_MODE || process.argv[2] || "acquire";
// Schema 2 replaces the single `holder` with a `holders` array. Schema 3 adds a
// physical runner identity. Schema 4 adds capacity-consuming lifecycle reservations.
// Each upgrade is activated by reviewed configuration and remains one-way so a
// configuration outage cannot weaken protections already present in state.
const DEFAULT_SCHEMA_VERSION = 2;
const MAX_SCHEMA_VERSION = 5;
const DEFAULT_MAX_HOLDERS = 1;
const MAX_HOLDERS_CAP = 64;
const DEFAULT_CONFIG_TTL_MS = 5 * 60 * 1000;
const DEFAULT_API_MAX_ATTEMPTS = 5;
const DEFAULT_API_RETRY_BASE_MS = 1000;
const DEFAULT_API_RETRY_MAX_MS = 10000;
// A server-directed wait is an instruction, not backoff, so it has its own ceiling.
// GitHub's secondary rate limits routinely ask for 30-60 seconds; truncating that to
// the backoff cap retries straight back into the same limit.
const DEFAULT_API_RETRY_AFTER_MAX_MS = 60000;
// Acquire and release are not symmetric. Acquire must fail fast because waiting
// holds a runner and delays the queue before any work has started. Release runs
// after the guarded work finished and the licensed resource was already returned,
// so the only thing left is recording it: waiting costs this step's own clock,
// while failing costs the consumer a full matrix re-run. The release path is
// therefore bounded by wall clock instead of by a fixed attempt count.
const DEFAULT_RELEASE_RETRY_DEADLINE_SECONDS = 120;
// Smallest budget whose phases can still do their work. The narrowest slice is an
// eighth, so 30 seconds leaves it about 3.75 to mint a token and make one call,
// and leaves the lock-state write 22.5 - still more than the attempt-bounded
// budget it replaces. Below that a release performs worse than turning the
// deadline off entirely, so such a value is reported and ignored.
const MIN_RELEASE_RETRY_DEADLINE_SECONDS = 30;
// Share of the release budget the preparatory calls may spend before the
// lock-state read and write, which keep the remainder.
const RELEASE_PREPARATION_BUDGET_SHARE = 0.25;
// The peer timeline is correlation evidence for an operator, not safety
// evidence. It runs after the release write with its own small wall clock so a
// slow or failing history read can never delay or degrade the release itself.
const PEER_TIMELINE_DEADLINE_MS = 30 * 1000;
// Ceiling on in-session snapshots. A confirmed release can supply its own
// snapshot and save one contents read for earlier cleanup.
const PEER_TIMELINE_MAX_SNAPSHOTS = 25;
// Read only the nearest buffer commits for clock skew and same-runner
// context. They cannot consume the session snapshot cap.
const PEER_TIMELINE_BUFFER_SNAPSHOTS = 2;
const PRIOR_CLEANUP_READ_LIMIT_MS = 1000;
// Ceiling on published events so a pathological window cannot produce an
// unbounded output or summary.
const PEER_TIMELINE_MAX_EVENTS = 100;
// The commits listing filters by `since`, which is the acquirer's clock, while
// commit timestamps come from GitHub's clock. Allow for skew. A busy
// buffer can still hide the admission, so check the observed window.
const PEER_TIMELINE_CLOCK_SKEW_MS = 5 * 60 * 1000;
const DEFAULT_AUTH_GRACE_MS = 5 * 60 * 1000;
const DEFAULT_RELEASE_COOLDOWN_SECONDS = 6 * 60;
const DEFAULT_PR_HEAD_TTL_MS = 60 * 1000;
const DEFAULT_REAP_SCAN_BUDGET_MS = 8 * 60 * 1000;
const DEFAULT_REAP_TOTAL_BUDGET_MS = 9 * 60 * 1000;
const APP_TOKEN_REFRESH_MS = 5 * 60 * 1000;
const ACTIVE_RUN_STATUSES = new Set(["queued", "in_progress", "requested", "waiting", "pending"]);
const AUTHORIZED_OWNER = "Ambiguous-Interactive";
const AUTHORIZED_OWNER_ID = "212056428";
const LOCK_NAME = "wallstop-organization-builds";
const LOCK_REPOSITORY = "Ambiguous-Interactive/ambiguous-organization-build-lock";
const LOCK_REPOSITORY_ID = "1244796436";
const STATE_BRANCH = "lock-state";
// A read-only query of canonical lock state. It is the only reap-mode operation a
// consumer repository may run, and it never takes a write credential.
const STATUS_OPERATION = "status";
const REAP_WORKFLOW_FILE = "reap-stale-locks.yml";
const REAP_REQUEST_LIMIT_MS = 3000;
// Temporary compatibility fallback only. The dedicated reader App token covers
// every repository on its selected-repository installation, so new consumers do
// not require a code release here.
const COMPATIBILITY_READER_REPOSITORY_NAMES = [
  "DxMessaging",
  "unity-helpers",
  "DoxReloaded",
  "IshoBoy",
  "DepartmentOfArrangements"
];
const RESOURCE_REASON_CODES = new Set([
  "cleanup-confirmed",
  "cleanup-evidence-unknown",
  "unity-account-limit-20111",
  "unity-20113-unclassified",
  "unity-return-400006",
  "return-timeout",
  "return-log-truncated",
  "return-terminated",
  "return-command-failed",
  "return-missing-positive-evidence",
  "return-ulf-skipped",
  "activation-timeout",
  "activation-terminated"
]);
// Stable cleanup-result code for "the licensed resource was returned but the
// lock-state write could not be reached". Consumer gates treat it as unsafe like
// any other non-release result; it exists so the failure text names the condition.
const UNRECORDED_RELEASE_RESULT = "lock-release-unreachable";
// Environment overrides for the shared API retry budget, exposed as release action
// inputs so a consumer hitting a transient outage has a discoverable knob. The
// public inputs carry ranges the bare environment variables do not: a zero backoff
// under an active deadline would retry without pause for the whole budget, and a
// zero ceiling would also discard every server-directed Retry-After wait.
const API_RETRY_INPUTS = [
  { input: "api-max-attempts", environment: "BUILD_LOCK_API_MAX_ATTEMPTS", minimum: 1, maximum: 100 },
  { input: "api-retry-base-ms", environment: "BUILD_LOCK_API_RETRY_BASE_MS", minimum: 100, maximum: 60000 },
  { input: "api-retry-max-ms", environment: "BUILD_LOCK_API_RETRY_MAX_MS", minimum: 1000, maximum: 300000 }
];
const API_RETRY_KNOBS = new Map(API_RETRY_INPUTS.map((knob) => [knob.environment, knob]));

function input(name, fallback = "") {
  const key = `INPUT_${name.replace(/ /g, "_").toUpperCase()}`;
  const value = process.env[key];
  return value === undefined || value === "" ? fallback : value;
}

function requireInput(name) {
  const value = input(name);
  if (!value) {
    throw new Error(`Missing required input: ${name}`);
  }
  return value;
}

function integerInput(name, fallback, minimum = 1) {
  const raw = input(name, String(fallback));
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(`Input ${name} must be a positive integer.`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < minimum) {
    throw new Error(`Input ${name} must be >= ${minimum}.`);
  }
  return value;
}

function booleanInput(name, fallback = false) {
  const raw = input(name, String(fallback)).trim().toLowerCase();
  if (raw !== "true" && raw !== "false") {
    throw new Error(`Input ${name} must be true or false.`);
  }
  return raw === "true";
}

function rawInput(name) {
  const key = `INPUT_${name.replace(/ /g, "_").toUpperCase()}`;
  const value = process.env[key];
  return value === undefined || value === "" ? undefined : value;
}

function releaseReportValidationError(validationCode, message) {
  const error = new Error(message);
  error.validationCode = validationCode;
  return error;
}

function parseReleaseReport(values = {}) {
  const oldRaw = values.resourceSafe;
  let oldMapping = null;
  if (oldRaw !== undefined && oldRaw !== "") {
    const normalized = String(oldRaw).trim().toLowerCase();
    if (normalized !== "true" && normalized !== "false") {
      throw releaseReportValidationError(
        "invalid-resource-safe",
        "Input resource-safe must be true or false when supplied."
      );
    }
    oldMapping = normalized === "true"
      ? { cleanupStatus: "confirmed", health: "healthy" }
      : { cleanupStatus: "unknown", health: "healthy" };
  }

  const hasNew = [values.cleanupStatus, values.health, values.reason].some(
    (value) => value !== undefined && value !== ""
  );
  if (!hasNew) {
    const mapped = oldMapping || { cleanupStatus: "unknown", health: "healthy" };
    return {
      ...mapped,
      reason: mapped.cleanupStatus === "confirmed" ? "cleanup-confirmed" : "cleanup-evidence-unknown"
    };
  }

  const cleanupStatus = String(values.cleanupStatus || "").trim();
  const health = String(values.health || "").trim();
  const reason = String(values.reason || "").trim();
  if (cleanupStatus !== "confirmed" && cleanupStatus !== "unknown") {
    throw releaseReportValidationError(
      "invalid-resource-cleanup-status",
      "resource-cleanup-status must be confirmed or unknown."
    );
  }
  if (health !== "healthy" && health !== "blocked") {
    throw releaseReportValidationError(
      "invalid-resource-health",
      "resource-health must be healthy or blocked."
    );
  }
  if (!RESOURCE_REASON_CODES.has(reason)) {
    throw releaseReportValidationError(
      "invalid-resource-reason",
      "resource-reason is not an allowlisted stable reason code."
    );
  }
  if (health === "blocked" && reason !== "unity-account-limit-20111") {
    throw releaseReportValidationError(
      "blocked-health-reason-mismatch",
      "resource-health=blocked is reserved for confirmed unity-account-limit-20111 evidence."
    );
  }
  if (health === "healthy" && reason === "unity-account-limit-20111") {
    throw releaseReportValidationError(
      "account-limit-health-mismatch",
      "unity-account-limit-20111 requires resource-health=blocked."
    );
  }
  if (
    health === "blocked" &&
    reason === "unity-account-limit-20111" &&
    cleanupStatus !== "unknown"
  ) {
    throw releaseReportValidationError(
      "account-limit-cleanup-status-mismatch",
      "unity-account-limit-20111 requires resource-cleanup-status=unknown."
    );
  }
  if (health === "healthy" && cleanupStatus === "confirmed" && reason !== "cleanup-confirmed") {
    throw releaseReportValidationError(
      "confirmed-cleanup-reason-mismatch",
      "confirmed healthy cleanup requires resource-reason=cleanup-confirmed."
    );
  }
  if (cleanupStatus === "unknown" && reason === "cleanup-confirmed") {
    throw releaseReportValidationError(
      "cleanup-confirmed-status-mismatch",
      "resource-reason=cleanup-confirmed requires confirmed cleanup status."
    );
  }
  if (oldMapping && (oldMapping.cleanupStatus !== cleanupStatus || oldMapping.health !== health)) {
    throw releaseReportValidationError(
      "resource-safe-contradiction",
      "resource-safe contradicts the supplied resource cleanup status or health."
    );
  }
  return { cleanupStatus, health, reason };
}

function resolveReleaseReport(values = {}) {
  try {
    return {
      report: parseReleaseReport(values),
      degraded: false,
      validationError: ""
    };
  } catch (error) {
    if (!error.validationCode) {
      throw error;
    }
    return {
      report: {
        cleanupStatus: "unknown",
        health: "healthy",
        reason: "cleanup-evidence-unknown"
      },
      degraded: true,
      validationError: error.validationCode
    };
  }
}

function nonNegativeIntegerInput(name, fallback, maximum) {
  const raw = input(name, String(fallback));
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(`Input ${name} must be a non-negative integer.`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Input ${name} must be a non-negative integer.`);
  }
  if (maximum !== undefined && value > maximum) {
    throw new Error(`Input ${name} must be <= ${maximum}.`);
  }
  return value;
}

function holderIdSuffixInput() {
  const value = input("holder-id-suffix", "default");
  if (value !== value.trim() || /[\r\n]/.test(value)) {
    throw new Error("Input holder-id-suffix must not have leading/trailing whitespace or line breaks.");
  }
  return value;
}

function base64Url(value) {
  return Buffer.from(value).toString("base64url");
}

function maskSecret(value) {
  if (!value) {
    return;
  }
  const escaped = String(value).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  console.log(`::add-mask::${escaped}`);
}

function createAppJwt(appId, privateKey, now = Date.now()) {
  const nowSeconds = Math.floor(now / 1000);
  const encodedHeader = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const encodedPayload = base64Url(
    JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 9 * 60, iss: String(appId) })
  );
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto.sign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url");
  const jwt = `${signingInput}.${signature}`;
  return jwt;
}

function createGitHubAppAuth({
  appId,
  privateKey,
  owner,
  repository = "",
  repositories = null,
  permissions = null,
  now = () => Date.now(),
  apiOptions = {}
}) {
  const normalizedPrivateKey = String(privateKey).includes("\n")
    ? String(privateKey).trim()
    : String(privateKey).replace(/\\n/g, "\n").trim();
  let keyObject;
  try {
    keyObject = crypto.createPrivateKey(normalizedPrivateKey);
  } catch (_error) {
    throw new Error("BUILD_LOCK_APP_PRIVATE_KEY is not a valid private key.");
  }
  let installationId = null;
  let cachedToken = null;
  let sharedRefresh = null;

  async function jwtApi(method, path, body, signal, deadlineAt) {
    const overrides = { ...apiOptions, signal: signal || apiOptions.signal };
    if (Number.isFinite(deadlineAt)) {
      // Minting runs inside the call the caller is spending its budget on, so it
      // inherits that budget. A fixed inner budget would end an operation whose
      // own wall-clock deadline is almost entirely unspent, and a budget wider
      // than the calling phase's would let minting starve the call it serves.
      overrides.deadlineAt = deadlineAt;
    } else if (overrides.maxAttempts === undefined) {
      // Otherwise keep the small inner budget so a healthy run mints quickly.
      overrides.maxAttempts = 3;
    }
    return api(method, path, body, createAppJwt(appId, keyObject, now()), overrides);
  }

  async function lookupInstallation(signal, deadlineAt) {
    const installation = await jwtApi(
      "GET",
      repository
        ? `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/installation`
        : `/orgs/${encodeURIComponent(owner)}/installation`,
      undefined,
      signal,
      deadlineAt
    );
    installationId = installation && installation.id;
    if (!installationId) {
      throw new Error(`GitHub App installation for organization ${owner} did not return an installation id.`);
    }
  }

  async function mintToken(signal, deadlineAt) {
    if (!installationId) {
      await lookupInstallation(signal, deadlineAt);
    }
    let result;
    try {
      const tokenRequest = {
        ...(repositories ? { repositories: [...repositories] } : {}),
        ...(permissions ? { permissions: { ...permissions } } : {})
      };
      result = await jwtApi("POST", `/app/installations/${installationId}/access_tokens`, tokenRequest, signal, deadlineAt);
    } catch (error) {
      if (error.status !== 404) {
        throw error;
      }
      installationId = null;
      await lookupInstallation(signal, deadlineAt);
      const tokenRequest = {
        ...(repositories ? { repositories: [...repositories] } : {}),
        ...(permissions ? { permissions: { ...permissions } } : {})
      };
      result = await jwtApi("POST", `/app/installations/${installationId}/access_tokens`, tokenRequest, signal, deadlineAt);
    }
    const expiresAt = Date.parse(result && result.expires_at);
    if (!result || !result.token || !Number.isFinite(expiresAt) || expiresAt <= now()) {
      throw new Error("GitHub App installation token response was missing a valid token or expiry.");
    }
    maskSecret(result.token);
    cachedToken = { value: result.token, expiresAt };
    return cachedToken.value;
  }

  function waitForRefresh(refresh, signal) {
    throwIfAborted(signal);
    refresh.waiters++;
    return new Promise((resolve, reject) => {
      let settled = false;
      let soleWaiterTimeout = null;
      const finish = (callback, value, aborted = false) => {
        if (settled) {
          return;
        }
        settled = true;
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        refresh.waiters--;
        if (aborted && refresh.waiters === 0 && !refresh.controller.signal.aborted) {
          refresh.controller.abort(value);
        }
        callback(value);
      };
      const onAbort = () => {
        const reason = abortReason(signal);
        if (
          reason.name === "TimeoutError" &&
          refresh.waiters === 1 &&
          !refresh.controller.signal.aborted
        ) {
          // The inner API layer can attach the auth endpoint, last status, and
          // request ID after observing this abort. Keep the sole waiter attached
          // long enough to receive that structured error instead of a bare timeout.
          soleWaiterTimeout = reason;
          refresh.controller.abort(reason);
          return;
        }
        finish(reject, reason, true);
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      refresh.promise.then(
        (value) => soleWaiterTimeout
          ? finish(reject, soleWaiterTimeout)
          : finish(resolve, value),
        (error) => finish(reject, error)
      );
    });
  }

  return {
    renewable: true,
    getCachedToken() {
      return cachedToken && now() < cachedToken.expiresAt ? cachedToken.value : null;
    },
    async getToken(options = {}) {
      throwIfAborted(options.signal);
      if (cachedToken && now() + APP_TOKEN_REFRESH_MS < cachedToken.expiresAt) {
        return cachedToken.value;
      }
      if (!sharedRefresh) {
        const refresh = { controller: new AbortController(), promise: null, waiters: 0 };
        refresh.promise = mintToken(refresh.controller.signal, options.deadlineAt).finally(() => {
          if (sharedRefresh === refresh) {
            sharedRefresh = null;
          }
        });
        sharedRefresh = refresh;
      }
      return waitForRefresh(sharedRefresh, options.signal);
    },
    invalidateToken(rejectedToken) {
      if (cachedToken && cachedToken.value === rejectedToken) {
        cachedToken = null;
      }
    }
  };
}

function credential(lockRepo) {
  const appId = String(process.env.BUILD_LOCK_APP_ID || "").trim();
  const privateKey = process.env.BUILD_LOCK_APP_PRIVATE_KEY || "";
  if (Boolean(appId) !== Boolean(privateKey)) {
    throw new Error("BUILD_LOCK_APP_ID and BUILD_LOCK_APP_PRIVATE_KEY must be provided together.");
  }
  if (appId && privateKey) {
    return createGitHubAppAuth({
      appId,
      privateKey,
      owner: lockRepo.owner,
      repository: lockRepo.repo,
      repositories: [lockRepo.repo],
      permissions: { contents: "write" }
    });
  }
  throw new Error("Provide BUILD_LOCK_APP_ID with BUILD_LOCK_APP_PRIVATE_KEY.");
}

function readerCredential(owner) {
  let appId = String(process.env.BUILD_LOCK_READER_APP_ID || "").trim();
  let privateKey = process.env.BUILD_LOCK_READER_APP_PRIVATE_KEY || "";
  const dedicatedReader = Boolean(appId);
  if (Boolean(appId) !== Boolean(privateKey)) {
    throw new Error("BUILD_LOCK_READER_APP_ID and BUILD_LOCK_READER_APP_PRIVATE_KEY must be provided together.");
  }
  if (!appId) {
    appId = String(process.env.BUILD_LOCK_APP_ID || "").trim();
    privateKey = process.env.BUILD_LOCK_APP_PRIVATE_KEY || "";
    if (Boolean(appId) !== Boolean(privateKey)) {
      throw new Error("The reaper compatibility fallback requires BUILD_LOCK_APP_ID and BUILD_LOCK_APP_PRIVATE_KEY together.");
    }
    if (!appId) {
      throw new Error(
        "The central reaper requires dedicated reader App credentials or the temporary broad writer App compatibility fallback."
      );
    }
    console.log(
      "::warning::Dedicated reaper reader credentials are unavailable; minting a consumer-only Actions/Metadata token from the existing App during compatibility cutover."
    );
  }
  return createGitHubAppAuth({
    appId,
    privateKey,
    owner,
    repositories: dedicatedReader ? null : COMPATIBILITY_READER_REPOSITORY_NAMES,
    permissions: { actions: "read", metadata: "read" }
  });
}

function readerCredentialRequired(mode, operation) {
  return mode === "reap" && operation === "reap";
}

function canonicalId(name, value) {
  const normalized = String(value || "");
  if (!/^[1-9][0-9]*$/.test(normalized) || BigInt(normalized).toString() !== normalized) {
    throw new Error(`${name} must be a canonical positive decimal GitHub ID.`);
  }
  return normalized;
}

function centralCanaryCaller(mode) {
  const main = "refs/heads/main";
  if (
    process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    process.env.GITHUB_REF !== main ||
    process.env.GITHUB_REF_PROTECTED !== "true" ||
    process.env.GITHUB_WORKFLOW_REF !==
      `${LOCK_REPOSITORY}/.github/workflows/qualify-native-unity-license.yml@${main}` ||
    !/^[a-f0-9]{40}$/.test(process.env.GITHUB_SHA || "") ||
    process.env.GITHUB_WORKFLOW_SHA !== process.env.GITHUB_SHA
  ) {
    return false;
  }
  const job = process.env.GITHUB_JOB;
  if (job === "macos" || job === "linux") {
    return mode === "acquire" || mode === "release";
  }
  return job === "fallback" && mode === "release";
}

function authorizeCaller({
  lockName,
  lockRepository,
  stateBranch = STATE_BRANCH,
  mode = MODE,
  operation = ""
}) {
  if (lockName !== LOCK_NAME) {
    throw new Error(`lock-name is not authorized; expected ${LOCK_NAME}.`);
  }
  if (lockRepository !== LOCK_REPOSITORY) {
    throw new Error(`lock-repository is not authorized; expected ${LOCK_REPOSITORY}.`);
  }
  if (stateBranch !== STATE_BRANCH) {
    throw new Error(`state-branch is not authorized; expected ${STATE_BRANCH}.`);
  }
  const ownerId = canonicalId("GITHUB_REPOSITORY_OWNER_ID", process.env.GITHUB_REPOSITORY_OWNER_ID);
  const repositoryId = canonicalId("GITHUB_REPOSITORY_ID", process.env.GITHUB_REPOSITORY_ID);
  const repository = String(process.env.GITHUB_REPOSITORY || "");
  if (ownerId !== AUTHORIZED_OWNER_ID) {
    throw new Error("The calling GitHub organization is not authorized to use this lock.");
  }
  const parsedRepository = parseRepository(repository);
  if (parsedRepository.owner !== AUTHORIZED_OWNER) {
    throw new Error("The calling GitHub repository owner is not authorized to use this lock.");
  }
  if (repository === LOCK_REPOSITORY && repositoryId !== LOCK_REPOSITORY_ID) {
    throw new Error("The lock repository ID is not authorized.");
  }
  if (mode === "reap" && repository !== LOCK_REPOSITORY && operation !== STATUS_OPERATION) {
    throw new Error("Only the lock repository may run the central reaper.");
  }
  if (mode !== "reap" && repository === LOCK_REPOSITORY && !centralCanaryCaller(mode)) {
    throw new Error("The lock repository is authorized only for the central reaper or the protected native canary.");
  }
  return { ownerId, repositoryId, repository };
}

function validateLockName(lockName) {
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(lockName)) {
    throw new Error(
      "lock-name must be 1-80 characters and contain only letters, digits, dot, underscore, or hyphen."
    );
  }
}

function parseRepository(fullName) {
  const match = /^([^/\s]+)\/([^/\s]+)$/.exec(fullName);
  if (!match) {
    throw new Error(`Invalid repository name: ${fullName}`);
  }
  return { owner: match[1], repo: match[2] };
}

function nowIso() {
  return new Date().toISOString();
}

function parseTime(value) {
  const time = Date.parse(value || "");
  return Number.isFinite(time) ? time : 0;
}

function sleep(ms, options = {}) {
  const signal = options.signal;
  if (signal && signal.aborted) {
    return Promise.reject(abortReason(signal));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function abortReason(signal) {
  if (signal && signal.reason) {
    const reason = signal.reason;
    if (typeof reason === "object" && typeof reason.message === "string") {
      return reason;
    }
    const error = new Error(String(reason));
    error.name = "AbortError";
    return error;
  }
  const error = new Error("Operation aborted.");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    throw abortReason(signal);
  }
}

function isAbortError(error, signal) {
  return Boolean(
    (signal && signal.aborted) ||
      (error && (error.name === "AbortError" || error.name === "TimeoutError" || error.code === "ABORT_ERR"))
  );
}

function integerEnvironment(name, fallback, minimum = 0, maximum = Number.POSITIVE_INFINITY) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const range = Number.isFinite(maximum) ? `between ${minimum} and ${maximum}` : `>= ${minimum}`;
  if (!/^[0-9]+$/.test(raw)) {
    console.log(`::warning::Ignoring invalid ${name}=${workflowCommandData(raw)}; expected an integer ${range}.`);
    return fallback;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    console.log(`::warning::Ignoring invalid ${name}=${workflowCommandData(raw)}; expected an integer ${range}.`);
    return fallback;
  }
  return value;
}

// Resolve a pure-tuning input, reporting and ignoring a value outside its range
// instead of failing. These knobs only change how long a retry waits; refusing to
// run over one would abandon the holder cleanup that the release exists to
// perform, pinning a licensed seat until the reaper quarantines it. Safety
// evidence is validated strictly elsewhere - a tuning typo must not be punished
// harder than bad cleanup evidence, which already degrades rather than aborts.
function toleratedIntegerInput(name, fallback, minimum, maximum) {
  const raw = input(name);
  if (raw === "") {
    return fallback;
  }
  const value = /^[0-9]+$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    console.log(
      `::warning::Ignoring invalid ${name}=${workflowCommandData(raw)}; expected an integer between ` +
        `${minimum} and ${maximum}.`
    );
    return fallback;
  }
  return value;
}

// The retry budget is read from the environment deep inside every API call, so an
// action input that names the same knob is applied to that environment once, at
// configuration time. An explicit input wins over an inherited environment value.
function applyApiRetryInputs() {
  for (const knob of API_RETRY_INPUTS) {
    const value = toleratedIntegerInput(knob.input, null, knob.minimum, knob.maximum);
    if (value !== null) {
      process.env[knob.environment] = String(value);
    }
  }
}

// The environment channel carries the same ranges as the action inputs, so a knob
// cannot be widened past its contract by sidestepping the input. It warns and falls
// back to the default instead of failing, which is the established behavior for
// every other environment override in this runtime.
function apiRetryEnvironment(name, fallback) {
  const knob = API_RETRY_KNOBS.get(name);
  return integerEnvironment(name, fallback, knob.minimum, knob.maximum);
}

// The configured value for a retry knob when it is one the budget will honor, and
// null when it is unset or out of range. Reporting an ignored value as if it took
// effect would be worse than saying nothing, and the retry budget already reports
// the rejection itself, so this check stays silent.
function effectiveApiRetryEnvironment(name) {
  const knob = API_RETRY_KNOBS.get(name);
  // Matches integerEnvironment exactly, whitespace included: reporting a ceiling
  // the budget then rejects would be a contradiction in the same log.
  const raw = process.env[name];
  if (raw === undefined || !/^[0-9]+$/.test(raw)) {
    return null;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) && value >= knob.minimum && value <= knob.maximum ? value : null;
}

function definedEntries(values) {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

function releaseRetryDeadlineInput() {
  const seconds = toleratedIntegerInput(
    "release-retry-deadline-seconds",
    DEFAULT_RELEASE_RETRY_DEADLINE_SECONDS,
    0,
    3600
  );
  if (seconds === 0 || seconds >= MIN_RELEASE_RETRY_DEADLINE_SECONDS) {
    return seconds;
  }
  console.log(
    `::warning::Ignoring release-retry-deadline-seconds=${seconds}; a budget below ` +
      `${MIN_RELEASE_RETRY_DEADLINE_SECONDS} seconds leaves its smallest phase too little time to mint a ` +
      "token and make one call, which performs worse than no deadline at all. Use 0 for the " +
      "attempt-bounded budget."
  );
  return DEFAULT_RELEASE_RETRY_DEADLINE_SECONDS;
}

function apiRetryOptions(overrides = {}) {
  const retrySleep = overrides.sleep || sleep;
  const signal = overrides.signal;
  // A caller that supplies an absolute deadline is asking for a time-bounded
  // budget: keep retrying until the deadline instead of stopping after a fixed
  // number of backoffs. An explicitly configured attempt ceiling still wins.
  const timeBounded = Number.isFinite(overrides.deadlineAt);
  return {
    maxAttempts: apiRetryEnvironment(
      "BUILD_LOCK_API_MAX_ATTEMPTS",
      timeBounded ? Number.POSITIVE_INFINITY : DEFAULT_API_MAX_ATTEMPTS
    ),
    baseDelayMs: apiRetryEnvironment("BUILD_LOCK_API_RETRY_BASE_MS", DEFAULT_API_RETRY_BASE_MS),
    maxDelayMs: apiRetryEnvironment("BUILD_LOCK_API_RETRY_MAX_MS", DEFAULT_API_RETRY_MAX_MS),
    retryAfterMaxMs: DEFAULT_API_RETRY_AFTER_MAX_MS,
    deadlineAt: null,
    fullJitter: false,
    now: Date.now,
    random: Math.random,
    // Only defined overrides win. An explicit `undefined` from a caller building
    // options conditionally must not clobber a computed default and leave the
    // retry loop with no bound at all.
    ...definedEntries(overrides),
    sleep: (ms) => retrySleep(ms, { signal })
  };
}

// Decide whether one more attempt fits in the budget, and how long to wait first.
// An attempt-bounded budget stops after `maxAttempts`. A time-bounded budget keeps
// retrying until its deadline and shortens its last wait so the final attempt still
// starts inside the deadline instead of being skipped by a long backoff.
//
// The deadline and `maxAttempts` are both ceilings: whichever is reached first
// ends the budget, and a spent deadline ends it for every call that follows.
//
// There is deliberately no per-call attempt floor under the deadline. One would
// mean each call could spend a fresh attempt budget past the deadline, so a phase
// with several calls would overrun the budget by a multiple of it - the opposite
// of a wall-clock bound. The guarantee that matters is at the operation level and
// still holds: a release with the default deadline gets roughly eight times the
// total retry time of the attempt-bounded budget it replaces.
function apiRetryBudget(retry, attempt, proposeDelayMs) {
  if (attempt >= retry.maxAttempts) {
    return { exhausted: true, delayMs: 0, deadlineReason: null };
  }
  if (!Number.isFinite(retry.deadlineAt)) {
    return { exhausted: false, delayMs: proposeDelayMs(retry), deadlineReason: null };
  }
  const now = retry.now();
  if (now >= retry.deadlineAt) {
    return {
      exhausted: true,
      delayMs: 0,
      deadlineReason: `deadline ${new Date(retry.deadlineAt).toISOString()}`
    };
  }
  return {
    exhausted: false,
    delayMs: boundedRetryDelayMs(proposeDelayMs(retry), retry.deadlineAt, now),
    deadlineReason: null
  };
}

// Name the budget the next attempt is spending, so a retry warning stays readable
// whether the bound is an attempt ceiling or a wall-clock deadline.
function retryProgress(retry, attempt) {
  return Number.isFinite(retry.maxAttempts)
    ? `attempt ${attempt + 1}/${retry.maxAttempts}`
    : `attempt ${attempt + 1} before ${new Date(retry.deadlineAt).toISOString()}`;
}

function jitter(ms) {
  return ms + Math.floor(Math.random() * Math.max(250, Math.floor(ms / 3)));
}

function acquirePollDelayMs(baseDelayMs, reservations, now = Date.now(), random = Math.random) {
  const nextCooldownAt = reservations
    .filter((reservation) => reservation.state === "cooldown")
    .map((reservation) => parseTime(reservation.availableAt))
    .filter((availableAt) => availableAt > now)
    .reduce((earliest, availableAt) => Math.min(earliest, availableAt), Number.POSITIVE_INFINITY);
  const cooldownDelayMs = nextCooldownAt - now;
  if (Number.isFinite(cooldownDelayMs) && cooldownDelayMs < baseDelayMs) {
    return cooldownDelayMs + Math.floor(random() * 250);
  }
  return baseDelayMs + Math.floor(random() * Math.max(250, Math.floor(baseDelayMs / 3)));
}

function boundedRetryDelayMs(proposedDelayMs, deadline, now = Date.now()) {
  return Math.max(0, Math.min(proposedDelayMs, deadline - now));
}

function base64Encode(text) {
  return Buffer.from(text, "utf8").toString("base64");
}

function base64Decode(text) {
  return Buffer.from(text || "", "base64").toString("utf8");
}

// The lock state is decoded here, reshaped, and encoded again on the next
// write. A lossy decode replaces every byte it cannot read with U+FFFD, three
// bytes long, so a state file holding one would be repaired into corruption
// and committed without a word. Nothing this runtime writes can produce such a
// byte: `writeState` encodes `JSON.stringify` output, which is always valid
// UTF-8. One therefore means something else changed the state, and admission
// fails closed on evidence it cannot read exactly.
function base64DecodeState(text, statePath) {
  const bytes = Buffer.from(text || "", "base64");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(
      `Lock state at ${statePath} is not valid UTF-8; refusing to rewrite bytes this runtime cannot read.`
    );
  }
}

// The peer timeline reads historical commits of the same state file. A commit
// this runtime cannot read exactly is evidence it does not have, so it is a
// gap. It is never a wrong identity: a lossy decode would turn one undecodable
// byte in a holder id into U+FFFD and report a peer that does not exist.
function base64DecodeStateOrNull(text, statePath) {
  try {
    return base64DecodeState(text, statePath);
  } catch {
    return null;
  }
}

function writeOutput(name, value) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) {
    return;
  }
  fs.appendFileSync(outputPath, `${name}=${String(value)}\n`, "utf8");
}

function writeActionState(name, value) {
  const statePath = process.env.GITHUB_STATE;
  if (!statePath) {
    return;
  }
  fs.appendFileSync(statePath, `${name}=${String(value)}\n`, "utf8");
}

function appendSummary(line) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) {
    return;
  }
  fs.appendFileSync(summaryPath, `${line}\n`, "utf8");
}

function header(response, name) {
  return response && response.headers && typeof response.headers.get === "function"
    ? response.headers.get(name)
    : null;
}

function oneLine(value) {
  return String(value || "").replace(/[\r\n]+/g, " ").trim();
}

function workflowCommandData(value) {
  return oneLine(value).replace(/%/g, "%25");
}

function retryAfterMs(response, now = Date.now) {
  const value = header(response, "retry-after");
  if (!value) {
    return null;
  }
  const normalized = String(value).trim();
  if (/^[0-9]+$/.test(normalized)) {
    const seconds = Number(normalized);
    return Number.isFinite(seconds) ? seconds * 1000 : null;
  }
  if (
    !/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), [0-9]{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/.test(normalized)
  ) {
    return null;
  }
  const date = Date.parse(normalized);
  return Number.isFinite(date) && new Date(date).toUTCString() === normalized
    ? Math.max(0, date - now())
    : null;
}

function isRateLimitResponse(response, data) {
  const message = String((data && data.message) || "").toLowerCase();
  return (
    header(response, "retry-after") !== null ||
    header(response, "x-ratelimit-remaining") === "0" ||
    message.includes("rate limit") ||
    message.includes("secondary rate limit")
  );
}

function isTransientGitHubBadRequest(response, data) {
  if (response.status !== 400) {
    return false;
  }
  const contentType = String(header(response, "content-type") || "").toLowerCase();
  const message = String((data && data.message) || "").toLowerCase();
  return (
    contentType.includes("text/html") &&
    message.includes("<title>bad request") &&
    message.includes("github") &&
    message.includes("whoa there!") &&
    message.includes("invalid request")
  );
}

function isRetryableResponse(response, data) {
  if (response.status === 408 || response.status === 429 || response.status >= 500) {
    return true;
  }
  // GitHub intermittently rejects valid tokens with 401 "Bad credentials" (auth replica
  // lag); GitHub's guidance is to retry after a short delay. A 401 is rejected before the
  // request is processed, so retrying is also safe for mutations and cannot double-write.
  if (response.status === 401) {
    return true;
  }
  // GitHub occasionally serves a branded HTML interstitial with HTTP 400 for an
  // otherwise valid API request. It is generated before the API operation is
  // processed and has been observed to clear on retry. Match the complete,
  // distinctive interstitial instead of retrying ordinary JSON 400 responses.
  if (isTransientGitHubBadRequest(response, data)) {
    return true;
  }
  return response.status === 403 && isRateLimitResponse(response, data);
}

function isUnknownOutcomeMutationResponse(response) {
  return response.status === 408 || response.status >= 500;
}

// A primary rate limit sends no Retry-After, only the epoch second the hourly
// window resets. Without it a time-bounded budget spends its whole deadline on
// requests that cannot succeed yet, so read the reset as a server-directed wait.
// Only for a time-bounded caller. Unlike Retry-After this is inferred, not
// instructed, and an hourly window cannot reopen inside any attempt-bounded budget:
// waiting on it there would hold a runner through several minutes of retries that
// still cannot succeed, so those paths keep exponential backoff and fail fast.
function rateLimitResetMs(response, now = Date.now) {
  // Only a rate-limit rejection. Any retryable response can carry an exhausted
  // quota header, and treating a 401 replica lag that clears in about a second as
  // an hour-long wait would spend a whole budget on one attempt.
  if (!response || (response.status !== 403 && response.status !== 429)) {
    return null;
  }
  if (header(response, "x-ratelimit-remaining") !== "0") {
    return null;
  }
  const reset = String(header(response, "x-ratelimit-reset") || "").trim();
  if (!/^[0-9]+$/.test(reset)) {
    return null;
  }
  const resetAt = Number(reset) * 1000;
  if (!Number.isFinite(resetAt)) {
    return null;
  }
  // A reset already in the past carries no waiting information. Treating it as a
  // zero-length instruction would replace exponential backoff with a constant
  // minimum wait for the whole budget, against an endpoint that just limited us.
  const waitMs = resetAt - now();
  return waitMs > 0 ? waitMs : null;
}

function retryDelayMs(response, attempt, options) {
  const retryAfter = Number.isFinite(options.deadlineAt)
    ? retryAfterMs(response, options.now) ?? rateLimitResetMs(response, options.now)
    : retryAfterMs(response, options.now);
  if (retryAfter !== null) {
    // maxDelayMs exists to stop our own exponential backoff from growing without
    // bound. A Retry-After is a server instruction, not backoff: truncating it
    // retries back into the same secondary rate limit. It therefore has its own
    // ceiling, retryAfterMaxMs, and a deadline lifts even that because the deadline
    // already bounds the total wait.
    // The instruction may lengthen our backoff, never shorten it below the
    // configured base. GitHub sometimes sends 0 or an already-past HTTP date, which
    // would otherwise turn a time-bounded budget into an unthrottled retry loop.
    // Only the server's own number may exceed maxDelayMs; our floor is capped like
    // any other backoff we generate, and it is never cut short by the instruction's
    // ceiling either.
    const floor = Math.min(options.baseDelayMs, options.maxDelayMs);
    const instructed = Math.max(retryAfter, floor);
    return Number.isFinite(options.deadlineAt)
      ? instructed
      : Math.min(instructed, Math.max(options.retryAfterMaxMs, floor));
  }
  const exponential = options.baseDelayMs * 2 ** (attempt - 1);
  if (options.fullJitter) {
    const cap = Math.min(exponential, options.maxDelayMs);
    const random = Number(options.random());
    const sample = Number.isFinite(random)
      ? Math.min(Math.max(random, 0), 0.9999999999999999)
      : 0;
    return Math.floor(sample * (cap + 1));
  }
  return Math.min(jitter(exponential), options.maxDelayMs);
}

function responseDetails(response, data, fallbackText = "") {
  const details = [];
  const message = oneLine(data && data.message ? data.message : fallbackText);
  if (message) {
    details.push(message);
  }
  const requestId = oneLine(header(response, "x-github-request-id"));
  if (requestId) {
    details.push(`request-id=${requestId}`);
  }
  const retryAfter = oneLine(header(response, "retry-after"));
  if (retryAfter) {
    details.push(`retry-after=${retryAfter}`);
  }
  return details.length ? details.join("; ") : "empty response body";
}

function httpError(method, path, response, data, text) {
  const error = new Error(
    `${method} ${path} failed with HTTP ${response.status}: ${responseDetails(response, data, text)}`
  );
  error.status = response.status;
  error.data = data;
  error.requestId = header(response, "x-github-request-id") || "";
  return error;
}

function apiRetryExhaustedError(method, path, attempts, lastFailure, deadlineReason = null) {
  const deadline = deadlineReason
    ? ` because the bounded deadline elapsed (${oneLine(deadlineReason.message || deadlineReason)})`
    : "";
  const description = lastFailure
    ? lastFailure.description
    : "no response was received before the deadline";
  const error = new Error(
    `${method} ${path} exhausted its bounded GitHub API retry budget after ${attempts} attempt(s)${deadline}; ` +
      `last failure: ${description}.`
  );
  error.code = "GITHUB_API_RETRY_EXHAUSTED";
  error.retryable = true;
  error.attempts = attempts;
  error.path = path;
  error.status = lastFailure && lastFailure.status;
  error.requestId = (lastFailure && lastFailure.requestId) || "";
  return error;
}

async function fetchApi(method, path, body, authToken, options = {}) {
  // A read-only public path (status) passes no credential. Sending
  // `Authorization: Bearer null` would turn that read into a 401.
  const headers = {
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28"
  };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }
  const response = await fetch(`${API_ROOT}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: options.redirect,
    signal: options.signal
  });

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (_error) {
      data = { message: text };
    }
  }

  return { response, data, text };
}

async function api(method, path, body, authToken, options = {}) {
  const retry = apiRetryOptions(options);
  const mutationMethod = method === "PUT";
  let unknownOutcomeMutationFailure = false;
  let renewableRefreshUsed = false;
  let lastRetryableFailure = null;
  // Minting runs on its own budget nested inside this one, and a failure there
  // never reaches GitHub. Remember the exact error the credential provider threw
  // so this attempt can tell a credential outage apart from its own exhausted
  // budget and from a request that did leave the client. Identity, not a flag on
  // the error: concurrent callers can share one rejected refresh.
  let credentialError = null;
  const requestCredential = async () => {
    if (!(authToken && typeof authToken.getToken === "function")) {
      return authToken;
    }
    try {
      return await authToken.getToken({ signal: retry.signal, deadlineAt: retry.deadlineAt });
    } catch (error) {
      credentialError = error;
      throw error;
    }
  };
  for (let attempt = 1; attempt <= retry.maxAttempts; attempt++) {
    credentialError = null;
    try {
      throwIfAborted(retry.signal);
      let requestToken = await requestCredential();
      let result = await fetchApi(method, path, body, requestToken, retry);
      if (
        result.response.status === 401 &&
        authToken &&
        authToken.renewable &&
        !renewableRefreshUsed &&
        typeof authToken.invalidateToken === "function"
      ) {
        renewableRefreshUsed = true;
        authToken.invalidateToken(requestToken);
        requestToken = await requestCredential();
        result = await fetchApi(method, path, body, requestToken, retry);
      }
      const { response, data, text } = result;
      if (response.ok) {
        return data;
      }

      const retryableResponse = isRetryableResponse(response, data);
      if (retryableResponse) {
        lastRetryableFailure = {
          status: response.status,
          requestId: header(response, "x-github-request-id") || "",
          description: `HTTP ${response.status}: ${responseDetails(response, data, text)}`
        };
        if (mutationMethod && isUnknownOutcomeMutationResponse(response)) {
          unknownOutcomeMutationFailure = true;
        }
        const budget = apiRetryBudget(retry, attempt, (options) => retryDelayMs(response, attempt, options));
        if (budget.exhausted) {
          throw apiRetryExhaustedError(method, path, attempt, lastRetryableFailure, budget.deadlineReason);
        }
        const delay = budget.delayMs;
        throwIfAborted(retry.signal);
        console.log(
          `::warning::${method} ${path} returned HTTP ${response.status}; retrying in ${delay} ms ` +
            `(${retryProgress(retry, attempt)}; ${responseDetails(response, data, text)}).`
        );
        await retry.sleep(delay);
        continue;
      }

      const error = httpError(method, path, response, data, text);
      if (unknownOutcomeMutationFailure && (response.status === 409 || response.status === 422)) {
        error.acceptedWriteAmbiguous = true;
      }
      throw error;
    } catch (error) {
      // Nothing this attempt did reached GitHub if the credential provider is what
      // failed, whatever kind of error it raised.
      const fromCredential = Boolean(error) && error === credentialError;
      if (error && error.code === "GITHUB_API_RETRY_EXHAUSTED" && !fromCredential) {
        throw error;
      }
      if (fromCredential && error.code === "GITHUB_API_RETRY_EXHAUSTED") {
        if (isAbortError(error, retry.signal)) {
          // The whole operation is cancelled or past its deadline, so there is
          // nothing left to retry, and the nested error carries the richest
          // diagnosis of why the credential could not be minted.
          throw error;
        }
        // The credential subsystem is the one dependency every path shares, so its
        // small inner budget must not become the effective ceiling for the whole
        // operation. Spend this call's own budget instead and re-mint next attempt.
        // The request never left the client, so the mutation outcome stays known:
        // unknownOutcomeMutationFailure must not be set here.
        lastRetryableFailure = {
          status: error.status,
          requestId: error.requestId || "",
          description: `credential unavailable: ${oneLine(error.message)}`
        };
        const budget = apiRetryBudget(retry, attempt, (options) => retryDelayMs(null, attempt, options));
        if (budget.exhausted) {
          throw apiRetryExhaustedError(method, path, attempt, lastRetryableFailure, budget.deadlineReason);
        }
        const credentialDelay = budget.delayMs;
        throwIfAborted(retry.signal);
        console.log(
          `::warning::${method} ${path} could not mint a GitHub App token; retrying in ${credentialDelay} ms ` +
            `(${retryProgress(retry, attempt)}; ${oneLine(error.message)}).`
        );
        await retry.sleep(credentialDelay);
        continue;
      }
      if (isAbortError(error, retry.signal)) {
        const reason = retry.signal && retry.signal.aborted ? abortReason(retry.signal) : error;
        if (reason && reason.name === "TimeoutError") {
          throw apiRetryExhaustedError(method, path, attempt, lastRetryableFailure, reason);
        }
        throw retry.signal && retry.signal.aborted ? abortReason(retry.signal) : error;
      }
      if (error.status) {
        throw error;
      }
      lastRetryableFailure = {
        status: undefined,
        requestId: "",
        description: `transport error: ${oneLine(error.message)}`
      };
      const budget = apiRetryBudget(retry, attempt, (options) => retryDelayMs(null, attempt, options));
      if (budget.exhausted) {
        throw apiRetryExhaustedError(method, path, attempt, lastRetryableFailure, budget.deadlineReason);
      }
      // Only a request that left the client can have been applied without an
      // acknowledgement. A credential failure never sent one, so treating it as an
      // ambiguous write would make a later 409 or 422 look like an accepted write.
      if (mutationMethod && !fromCredential) {
        unknownOutcomeMutationFailure = true;
      }
      const delay = budget.delayMs;
      throwIfAborted(retry.signal);
      console.log(
        `::warning::${method} ${path} failed before receiving a response; retrying in ${delay} ms ` +
          `(${retryProgress(retry, attempt)}; ${oneLine(error.message)}).`
      );
      await retry.sleep(delay);
    }
  }

  throw new Error(`${method} ${path} failed after ${retry.maxAttempts} attempts.`);
}

async function ensureStateBranch(config, options = {}) {
  const { owner, repo } = config.lockRepo;
  try {
    await api("GET", `/repos/${owner}/${repo}/git/ref/heads/${config.stateBranch}`, undefined, config.token, options.apiOptions);
    return;
  } catch (error) {
    if (error.status !== 404) {
      throw error;
    }
  }

  const repoInfo = await api("GET", `/repos/${owner}/${repo}`, undefined, config.token, options.apiOptions);
  const defaultBranch = repoInfo.default_branch || "main";
  const defaultRef = await api(
    "GET",
    `/repos/${owner}/${repo}/git/ref/heads/${defaultBranch}`,
    undefined,
    config.token,
    options.apiOptions
  );

  try {
    await api(
      "POST",
      `/repos/${owner}/${repo}/git/refs`,
      {
        ref: `refs/heads/${config.stateBranch}`,
        sha: defaultRef.object.sha
      },
      config.token,
      options.apiOptions
    );
  } catch (error) {
    if (error.status !== 422) {
      throw error;
    }
  }
}

function emptyState(lockName, schemaVersion = DEFAULT_SCHEMA_VERSION) {
  return {
    schemaVersion,
    lock: lockName,
    holder: null,
    holders: [],
    queue: [],
    ...(schemaVersion >= 4 ? { reservations: [] } : {}),
    ...(schemaVersion >= 5 ? { activeIncident: null } : {}),
    updatedAt: nowIso()
  };
}

function incidentEvidenceDigest(incident) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({
      repository: incident.repository,
      workflow: incident.workflow,
      job: incident.job,
      runId: incident.runId,
      runAttempt: incident.runAttempt,
      runnerId: incident.runnerId,
      reason: incident.reason
    }))
    .digest("hex");
}

function githubServerOrigin() {
  const configured = String(process.env.GITHUB_SERVER_URL || "https://github.com").trim();
  let parsed;
  try {
    parsed = new URL(configured);
  } catch {
    throw new Error("GITHUB_SERVER_URL must be an absolute HTTP(S) origin.");
  }
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("GITHUB_SERVER_URL must be an absolute HTTP(S) origin.");
  }
  return parsed.origin;
}

function canonicalRunUrl(repository, runId) {
  return `${githubServerOrigin()}/${repository}/actions/runs/${runId}`;
}

function canonicalRepositoryName(repository) {
  return typeof repository === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) &&
    repository.split("/").every((segment) => segment !== "." && segment !== "..");
}

function normalizeIncident(incident) {
  if (incident === null) {
    return null;
  }
  if (!incident || typeof incident !== "object" || Array.isArray(incident)) {
    throw new Error("Schema 5 activeIncident must be null or an incident object.");
  }
  const normalized = {
    incidentId: String(incident.incidentId || "").trim(),
    repository: String(incident.repository || ""),
    workflow: String(incident.workflow || ""),
    job: String(incident.job || ""),
    runId: String(incident.runId || ""),
    runAttempt: String(incident.runAttempt || ""),
    runUrl: String(incident.runUrl || ""),
    runnerId: String(incident.runnerId || "").trim(),
    reportedAt: String(incident.reportedAt || ""),
    reason: String(incident.reason || ""),
    evidenceDigest: String(incident.evidenceDigest || "").trim()
  };
  const expectedRunUrl = canonicalRunUrl(normalized.repository, normalized.runId);
  const expectedEvidenceDigest = incidentEvidenceDigest(normalized);
  if (
    !/^incident-[a-f0-9]{24}$/.test(normalized.incidentId) ||
    !canonicalRepositoryName(normalized.repository) ||
    !normalized.workflow ||
    !normalized.job ||
    !/^[1-9][0-9]*$/.test(normalized.runId) ||
    !/^[1-9][0-9]*$/.test(normalized.runAttempt) ||
    normalized.runUrl !== expectedRunUrl ||
    !normalized.runnerId ||
    !parseTime(normalized.reportedAt) ||
    normalized.reason !== "unity-account-limit-20111" ||
    !/^[a-f0-9]{64}$/.test(normalized.evidenceDigest) ||
    normalized.evidenceDigest !== expectedEvidenceDigest ||
    normalized.incidentId !== `incident-${normalized.evidenceDigest.slice(0, 24)}`
  ) {
    throw new Error(
      "Schema 5 incidents require immutable run/runner provenance, a valid timestamp, the 20111 reason, and SHA-256 evidence digest."
    );
  }
  return normalized;
}

function incidentFromIdentity(identity, reason) {
  const evidenceDigest = incidentEvidenceDigest({ ...identity, reason });
  return {
    incidentId: `incident-${evidenceDigest.slice(0, 24)}`,
    repository: identity.repository,
    workflow: identity.workflow,
    job: identity.job,
    runId: identity.runId,
    runAttempt: identity.runAttempt,
    runUrl: identity.runUrl,
    runnerId: identity.runnerId,
    reportedAt: nowIso(),
    reason,
    evidenceDigest
  };
}

function normalizeStoredIdentityField(value, name) {
  if (value !== undefined && typeof value !== "string" && !Number.isSafeInteger(value)) {
    throw new Error(`Invalid stored ${name}. Expected a string or an integer.`);
  }
  return String(value || "");
}

function normalizeReservation(reservation) {
  if (!reservation || typeof reservation !== "object" || Array.isArray(reservation)) {
    return null;
  }
  const state = String(reservation.state || "");
  if (state !== "cooldown" && state !== "quarantine") {
    throw new Error(`Reservation ${String(reservation.reservationId || "<unknown>")} has invalid state ${JSON.stringify(state)}.`);
  }
  const normalized = {
    reservationId: String(reservation.reservationId || "").trim(),
    holderId: String(reservation.holderId || ""),
    repository: String(reservation.repository || ""),
    workflow: String(reservation.workflow || ""),
    job: String(reservation.job || ""),
    runId: normalizeStoredIdentityField(reservation.runId, "run ID"),
    runAttempt: normalizeStoredIdentityField(reservation.runAttempt, "run attempt"),
    runUrl: String(reservation.runUrl || ""),
    runnerId: normalizeStoredIdentityField(reservation.runnerId, "runnerId").trim(),
    state,
    reason: String(reservation.reason || ""),
    createdAt: String(reservation.createdAt || "")
  };
  if (
    !normalized.reservationId ||
    !normalized.holderId ||
    !normalized.repository ||
    !normalized.workflow ||
    !normalized.job ||
    !normalized.runId ||
    !normalized.runAttempt ||
    !normalized.runUrl ||
    !normalized.runnerId ||
    !normalized.reason ||
    !parseTime(normalized.createdAt)
  ) {
    throw new Error(
      "Schema 4 reservations require an ID, original holder/run metadata, runnerId, reason, and a valid createdAt."
    );
  }
  if (state === "cooldown") {
    normalized.availableAt = String(reservation.availableAt || "");
    if (!parseTime(normalized.availableAt) || parseTime(normalized.availableAt) <= parseTime(normalized.createdAt)) {
      throw new Error(`Cooldown reservation ${normalized.reservationId} requires availableAt after createdAt.`);
    }
  } else if (Object.hasOwn(reservation, "availableAt")) {
    throw new Error(`Quarantine reservation ${normalized.reservationId} must not define availableAt.`);
  }
  return normalized;
}

function positiveDecimal(value) {
  return (typeof value === "string" || Number.isSafeInteger(value)) && /^[1-9][0-9]*$/.test(value)
    ? String(value) : "";
}

function normalizeEntry(entry, schemaVersion = DEFAULT_SCHEMA_VERSION) {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const normalized = {
    holderId: String(entry.holderId || ""),
    repository: String(entry.repository || ""),
    workflow: String(entry.workflow || ""),
    job: String(entry.job || ""),
    runId: normalizeStoredIdentityField(entry.runId, "run ID"),
    runAttempt: normalizeStoredIdentityField(entry.runAttempt, "run attempt"),
    runUrl: String(entry.runUrl || ""),
    queuedAt: String(entry.queuedAt || entry.acquiredAt || nowIso())
  };
  if (schemaVersion >= 3) {
    normalized.runnerId = normalizeStoredIdentityField(entry.runnerId, "runnerId").trim();
    if (!normalized.runnerId) {
      throw new Error(`Schema ${schemaVersion} entry ${normalized.holderId || "<unknown>"} is missing runnerId.`);
    }
  }
  if (Object.hasOwn(entry, "jobId")) {
    normalized.jobId = positiveDecimal(entry.jobId);
    if (!normalized.jobId) {
      throw new Error(
        `Schema ${schemaVersion} entry ${normalized.holderId || "<unknown>"} has an invalid numeric Actions job ID.`
      );
    }
  }
  return normalized;
}

function normalizeHolder(holder, schemaVersion = DEFAULT_SCHEMA_VERSION) {
  const entry = normalizeEntry(holder, schemaVersion);
  if (!entry) {
    return null;
  }
  return {
    ...entry,
    // A missing admission time cannot identify a proposal made just now.
    acquiredAt: typeof holder.acquiredAt === "string" ? holder.acquiredAt : "",
    expiresAt: String(holder.expiresAt || "")
  };
}

function normalizeState(raw, lockName) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`State file for ${lockName} must contain a JSON object.`);
  }
  const state = raw;
  if (state.lock !== lockName) {
    throw new Error(`State file lock mismatch: expected ${lockName}, found ${state.lock}`);
  }
  const parsedSchemaVersion = state.schemaVersion === undefined ? 1 : Number(state.schemaVersion);
  if (!Number.isInteger(parsedSchemaVersion) || parsedSchemaVersion < 1 || parsedSchemaVersion > MAX_SCHEMA_VERSION) {
    throw new Error(
      `State file schema ${String(state.schemaVersion)} for ${lockName} is unsupported; ` +
        `expected an integer from 1 through ${MAX_SCHEMA_VERSION}.`
    );
  }
  const schemaVersion = parsedSchemaVersion >= 3 ? parsedSchemaVersion : DEFAULT_SCHEMA_VERSION;
  if (state.queue !== undefined && !Array.isArray(state.queue)) {
    throw new Error(`State file queue for ${lockName} must be an array.`);
  }
  if (parsedSchemaVersion >= 2 && !Array.isArray(state.holders)) {
    throw new Error(`State file holders for schema ${parsedSchemaVersion} must be an array.`);
  }
  if (parsedSchemaVersion >= 2 && !Object.hasOwn(state, "holder")) {
    throw new Error(`State file for schema ${parsedSchemaVersion} must contain the legacy holder mirror.`);
  }
  if (parsedSchemaVersion >= 4 && !Array.isArray(state.reservations)) {
    throw new Error(`State file reservations for schema ${parsedSchemaVersion} must be an array.`);
  }
  if (parsedSchemaVersion >= 5 && !Object.hasOwn(state, "activeIncident")) {
    throw new Error(`State file for schema 5 must contain activeIncident.`);
  }
  if (
    parsedSchemaVersion >= 4 &&
    state.reservations.some(
      (reservation) =>
        !reservation ||
        typeof reservation !== "object" ||
        Array.isArray(reservation) ||
        !String(reservation.reservationId || "").trim()
    )
  ) {
    throw new Error(`Schema 4 reservations for ${lockName} must be objects with a non-empty reservationId.`);
  }
  if (parsedSchemaVersion === 1 && !Object.hasOwn(state, "holder")) {
    throw new Error(`Schema 1 state for ${lockName} must contain a holder field.`);
  }
  const rawHolders = Array.isArray(state.holders) ? state.holders : [];
  const rawQueue = Array.isArray(state.queue) ? state.queue : [];
  for (const [kind, entries] of [["holder", rawHolders], ["queue", rawQueue]]) {
    if (entries.some((entry) => !entry || typeof entry !== "object" || !String(entry.holderId || "").trim())) {
      throw new Error(`${kind} entries for ${lockName} must be objects with a non-empty holderId.`);
    }
  }
  if (
    state.holder !== undefined &&
    state.holder !== null &&
    (typeof state.holder !== "object" || !String(state.holder.holderId || "").trim())
  ) {
    throw new Error(`Legacy holder for ${lockName} must be null or an object with a non-empty holderId.`);
  }
  // A legacy singleton can have an empty array. A nonempty array must
  // agree with it before the first copy replaces the other.
  if (parsedSchemaVersion >= 2 || rawHolders.length > 0) {
    const mirrorFields = [
      "holderId", "repository", "workflow", "job", "runId", "runAttempt", "runUrl",
      "queuedAt", "acquiredAt", "expiresAt", ...(schemaVersion >= 3 ? ["runnerId"] : []),
      ...(Object.hasOwn(rawHolders[0] || {}, "jobId") || Object.hasOwn(state.holder || {}, "jobId") ? ["jobId"] : [])
    ];
    const mirrorMatches = rawHolders.length
      ? state.holder && mirrorFields.every((field) => String(state.holder[field] || "") === String(rawHolders[0][field] || ""))
      : state.holder === null;
    if (!mirrorMatches) {
      throw new Error(`Legacy holder mirror for ${lockName} must match the first holder or be null when empty.`);
    }
  }
  const rawHolderIds = rawHolders.map((holder) => String((holder && holder.holderId) || "")).filter(Boolean);
  if (new Set(rawHolderIds).size !== rawHolderIds.length) {
    throw new Error(`State file holders for ${lockName} contain duplicate holderId values.`);
  }
  const queue = Array.isArray(state.queue)
    ? state.queue.map((entry) => normalizeEntry(entry, schemaVersion)).filter((entry) => entry && entry.holderId)
    : [];
  const reservations = schemaVersion >= 4
    ? state.reservations.map(normalizeReservation)
    : [];
  const activeIncident = schemaVersion >= 5 ? normalizeIncident(state.activeIncident) : null;
  // Merge the schema-2 holders array with the legacy/mirrored single holder and dedupe;
  // schema-1 files carry only `holder`, schema-2 files mirror holders[0] into `holder`.
  const seenHolderIds = new Set();
  const holders = [...(Array.isArray(state.holders) ? state.holders : []), state.holder]
    .map((holder) => normalizeHolder(holder, schemaVersion))
    .filter((holder) => holder && holder.holderId)
    .filter((holder) => {
      if (seenHolderIds.has(holder.holderId)) {
        return false;
      }
      seenHolderIds.add(holder.holderId);
      return true;
    });
  if (schemaVersion >= 3) {
    const activeRunnerIds = holders.map((holder) => holder.runnerId);
    if (new Set(activeRunnerIds).size !== activeRunnerIds.length) {
      throw new Error(`Schema 3 state for ${lockName} contains multiple active holders on one runnerId.`);
    }
  }
  // Check every copy before a write can hide another attempt or job ID.
  indexQueueEntries(queue, schemaVersion, lockName);
  if (schemaVersion >= 4) {
    const reservationIds = reservations.map((reservation) => reservation.reservationId);
    if (new Set(reservationIds).size !== reservationIds.length) {
      throw new Error(`Schema 4 reservations for ${lockName} contain duplicate reservationId values.`);
    }
    const reservedRunnerIds = reservations.map((reservation) => reservation.runnerId);
    if (new Set(reservedRunnerIds).size !== reservedRunnerIds.length) {
      throw new Error(`Schema 4 state for ${lockName} contains multiple reservations on one runnerId.`);
    }
    const holderRunnerIds = new Set(holders.map((holder) => holder.runnerId));
    if (reservations.some((reservation) => holderRunnerIds.has(reservation.runnerId))) {
      throw new Error(`Schema 4 state for ${lockName} contains a runnerId as both holder and reservation.`);
    }
  }
  return {
    schemaVersion,
    lock: lockName,
    holders,
    queue,
    ...(schemaVersion >= 4 ? { reservations } : {}),
    ...(schemaVersion >= 5 ? { activeIncident } : {}),
    updatedAt: String(state.updatedAt || nowIso())
  };
}

function stableState(state) {
  const schemaVersion = state.schemaVersion >= 3 ? state.schemaVersion : DEFAULT_SCHEMA_VERSION;
  const holders = state.holders.map((holder) => ({
    holderId: holder.holderId,
    repository: holder.repository,
    workflow: holder.workflow,
    job: holder.job,
    runId: holder.runId,
    runAttempt: holder.runAttempt,
    runUrl: holder.runUrl,
    queuedAt: holder.queuedAt,
    acquiredAt: holder.acquiredAt,
    expiresAt: holder.expiresAt,
    ...(schemaVersion >= 3 ? { runnerId: holder.runnerId } : {}),
    ...(holder.jobId ? { jobId: holder.jobId } : {})
  }));
  return {
    schemaVersion,
    lock: state.lock,
    // Legacy mirror: pre-semaphore clients read `holder` and wait while it is set. They
    // can only under-admit, never over-admit; see the max-holders rollout note in README.
    holder: holders[0] || null,
    holders,
    queue: state.queue.map((entry) => ({
      holderId: entry.holderId,
      repository: entry.repository,
      workflow: entry.workflow,
      job: entry.job,
      runId: entry.runId,
      runAttempt: entry.runAttempt,
      runUrl: entry.runUrl,
      queuedAt: entry.queuedAt,
      ...(schemaVersion >= 3 ? { runnerId: entry.runnerId } : {}),
      ...(entry.jobId ? { jobId: entry.jobId } : {})
    })),
    ...(schemaVersion >= 4 ? { reservations: state.reservations.map((reservation) => ({ ...reservation })) } : {}),
    ...(schemaVersion >= 5 ? { activeIncident: state.activeIncident ? { ...state.activeIncident } : null } : {}),
    updatedAt: state.updatedAt
  };
}

function stringifyState(state) {
  return `${JSON.stringify(stableState(state), null, 2)}\n`;
}

async function readState(config, options = {}) {
  const { owner, repo } = config.lockRepo;
  const encodedPath = config.statePath
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  try {
    const data = await api(
      "GET",
      `/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(config.stateBranch)}`,
      undefined,
      config.token,
      options.apiOptions
    );
    const text = base64DecodeState(data.content, config.statePath);
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`Lock state JSON is malformed at ${config.statePath}: ${error.message}`);
    }
    return { state: normalizeState(parsed, config.lockName), sha: data.sha || null };
  } catch (error) {
    if (error.status === 404) {
      return { state: emptyState(config.lockName), sha: null };
    }
    throw error;
  }
}

async function writeState(config, previousSha, state, message, options = {}) {
  const { owner, repo } = config.lockRepo;
  const encodedPath = config.statePath
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  const nextState = { ...state, updatedAt: nowIso() };
  const body = {
    message,
    content: base64Encode(stringifyState(nextState)),
    branch: config.stateBranch
  };
  if (previousSha) {
    body.sha = previousSha;
  }

  try {
    const data = await api(
      "PUT",
      `/repos/${owner}/${repo}/contents/${encodedPath}`,
      body,
      config.token,
      options.apiOptions
    );
    // Only explicit release keeps the bytes until its history read. Do not
    // attach state to the public result or reuse an ambiguous write.
    if (options.timelineWrite) {
      options.timelineWrite.commit = data.commit?.sha;
      options.timelineWrite.file = data.content;
      options.timelineWrite.content = body.content;
    }
    return { conflict: false, sha: data.content && data.content.sha ? data.content.sha : "" };
  } catch (error) {
    if (error.status === 409 || error.status === 422) {
      return { conflict: true, sha: "", ambiguous: Boolean(error.acceptedWriteAmbiguous) };
    }
    throw error;
  }
}

function normalizeMaxHolders(raw, sourcePath, options = {}) {
  if (raw === undefined || raw === null) {
    return DEFAULT_MAX_HOLDERS;
  }
  const value =
    typeof raw === "string" && /^[0-9]+$/.test(raw.trim()) ? Number.parseInt(raw.trim(), 10) : raw;
  if (!Number.isInteger(value) || value < 1 || value > MAX_HOLDERS_CAP) {
    if (options.strict) {
      return null;
    }
    console.log(
      `::warning::Ignoring invalid maxHolders=${JSON.stringify(raw)} in ${sourcePath}; ` +
        `expected an integer between 1 and ${MAX_HOLDERS_CAP}. Using max-holders=${DEFAULT_MAX_HOLDERS}.`
    );
    return DEFAULT_MAX_HOLDERS;
  }
  return value;
}

function normalizeBooleanConfig(raw, name, sourcePath) {
  if (raw === undefined || raw === null) {
    return false;
  }
  if (typeof raw !== "boolean") {
    console.log(
      `::warning::Ignoring invalid ${name}=${JSON.stringify(raw)} in ${sourcePath}; expected a boolean; ` +
        `using safe defaults (${defaultLockConfigSummary()}).`
    );
    return null;
  }
  return raw;
}

function normalizeReleaseCooldownSeconds(raw, sourcePath) {
  if (raw === undefined || raw === null) {
    return DEFAULT_RELEASE_COOLDOWN_SECONDS;
  }
  if (!Number.isInteger(raw) || raw < 0 || raw > 86400) {
    console.log(
      `::warning::Ignoring invalid releaseCooldownSeconds=${JSON.stringify(raw)} in ${sourcePath}; ` +
        `expected an integer between 0 and 86400. Using ${DEFAULT_RELEASE_COOLDOWN_SECONDS}.`
    );
    return DEFAULT_RELEASE_COOLDOWN_SECONDS;
  }
  return raw;
}

function defaultLockConfig() {
  return {
    maxHolders: DEFAULT_MAX_HOLDERS,
    runnerSerialization: false,
    resourceLifecycle: false,
    accountHealth: false,
    releaseCooldownSeconds: DEFAULT_RELEASE_COOLDOWN_SECONDS
  };
}

function defaultLockConfigSummary() {
  return (
    `max-holders=${DEFAULT_MAX_HOLDERS}, runner-serialization=false, ` +
    `resource-lifecycle=false, account-health=false, release-cooldown-seconds=${DEFAULT_RELEASE_COOLDOWN_SECONDS}`
  );
}

function assertAcquireConfigRequirements(config, lockConfig) {
  if (config.requireResourceLifecycle && !lockConfig.resourceLifecycle) {
    throw new Error(
      `Acquire requires resourceLifecycle=true, but the loaded lock config has resourceLifecycle=${lockConfig.resourceLifecycle}.`
    );
  }
  if (lockConfig.releaseCooldownSeconds < config.minimumReleaseCooldownSeconds) {
    throw new Error(
      `Acquire requires releaseCooldownSeconds >= ${config.minimumReleaseCooldownSeconds}, ` +
        `but the loaded value is ${lockConfig.releaseCooldownSeconds}.`
    );
  }
}

function configReadCanFailClosed(error, options = {}) {
  if (isAbortError(error, options.apiOptions && options.apiOptions.signal)) {
    return false;
  }
  return (
    !error.status ||
    error.status === 401 ||
    error.status === 403 ||
    error.status === 408 ||
    error.status === 429 ||
    error.status >= 500
  );
}

// Per-lock parallelism lives in locks/<lock-name>.config.json on the lock repository's
// DEFAULT branch (not the state branch): one PR-reviewable source of truth for every
// consumer repo. Missing or invalid config fails closed to a single holder, which can
// never over-run a license. Admission may proceed on those safe defaults, but a
// reporting path sets `requireProof`: it must not publish an unverified capacity.
async function readLockConfig(config, options = {}) {
  const { owner, repo } = config.lockRepo;
  const configPath = config.configPath || `locks/${config.lockName}.config.json`;
  const encodedPath = configPath
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  let data;
  try {
    data = await api("GET", `/repos/${owner}/${repo}/contents/${encodedPath}`, undefined, config.token, options.apiOptions);
  } catch (error) {
    if (error.status === 404) {
      return defaultLockConfig();
    }
    if (options.requireProof) {
      throw new Error(`Cannot prove lock config at ${configPath}: ${oneLine(error.message)}`);
    }
    if (configReadCanFailClosed(error, options)) {
      console.log(
        `::warning::Unable to read lock config at ${configPath}: ${oneLine(error.message)}; ` +
          `using safe defaults (${defaultLockConfigSummary()}).`
      );
      return defaultLockConfig();
    }
    throw error;
  }
  // A reporting path must not publish safe defaults as if it had read them.
  const unproven = (reason) => {
    if (options.requireProof) {
      throw new Error(`Cannot prove lock config at ${configPath}: ${reason}.`);
    }
    return defaultLockConfig();
  };
  let parsed;
  try {
    parsed = JSON.parse(base64Decode(data.content));
  } catch (error) {
    console.log(
      `::warning::Lock config at ${configPath} is not valid JSON (${oneLine(error.message)}); ` +
        `using safe defaults (${defaultLockConfigSummary()}).`
    );
    return unproven("it is not valid JSON");
  }
  const runnerSerialization = normalizeBooleanConfig(
    parsed && parsed.runnerSerialization,
    "runnerSerialization",
    configPath
  );
  if (runnerSerialization === null) {
    return unproven("runnerSerialization is invalid");
  }
  const resourceLifecycle = normalizeBooleanConfig(parsed && parsed.resourceLifecycle, "resourceLifecycle", configPath);
  if (resourceLifecycle === null) {
    return unproven("resourceLifecycle is invalid");
  }
  if (resourceLifecycle && !runnerSerialization) {
    console.log(
      `::warning::Ignoring resourceLifecycle=true in ${configPath}; runnerSerialization must also be true; ` +
        `using safe defaults (${defaultLockConfigSummary()}).`
    );
    return unproven("resourceLifecycle requires runnerSerialization");
  }
  const accountHealth = normalizeBooleanConfig(parsed && parsed.accountHealth, "accountHealth", configPath);
  if (accountHealth === null) {
    return unproven("accountHealth is invalid");
  }
  if (accountHealth && !resourceLifecycle) {
    console.log(
      `::warning::Ignoring accountHealth=true in ${configPath}; resourceLifecycle must also be true; ` +
        `using safe defaults (${defaultLockConfigSummary()}).`
    );
    return unproven("accountHealth requires resourceLifecycle");
  }
  const maxHolders = normalizeMaxHolders(parsed && parsed.maxHolders, configPath, {
    strict: Boolean(options.requireProof)
  });
  if (maxHolders === null) {
    return unproven("maxHolders is invalid");
  }
  return {
    maxHolders,
    runnerSerialization,
    resourceLifecycle,
    accountHealth,
    releaseCooldownSeconds: normalizeReleaseCooldownSeconds(parsed && parsed.releaseCooldownSeconds, configPath)
  };
}

function currentIdentity(config) {
  const repository = process.env.GITHUB_REPOSITORY || "unknown/unknown";
  const runId = process.env.GITHUB_RUN_ID || "0";
  const runAttempt = process.env.GITHUB_RUN_ATTEMPT || "0";
  const workflow = process.env.GITHUB_WORKFLOW || "unknown";
  const job = process.env.GITHUB_JOB || "unknown";
  // Exclude runAttempt so a rerun of the same workflow run can release a lock
  // left by the previous attempt instead of queueing behind itself.
  const holderId = [repository, runId, job, config.holderIdSuffix].join(":");
  return {
    holderId,
    repository,
    workflow,
    job,
    runId,
    runAttempt,
    runnerId: String(config.runnerId || "").trim(),
    runUrl: canonicalRunUrl(repository, runId),
    queuedAt: nowIso()
  };
}

function holderFromIdentity(identity, leaseMinutes) {
  const acquiredAt = nowIso();
  return {
    ...identity,
    acquiredAt,
    expiresAt: new Date(Date.parse(acquiredAt) + leaseMinutes * 60 * 1000).toISOString()
  };
}

function selectEligibleQueueEntries(holders, queue, freeSlots) {
  if (freeSlots <= 0) {
    return [];
  }
  const occupiedRunnerIds = new Set(holders.map((holder) => holder.runnerId));
  const selected = [];
  for (const entry of queue) {
    if (selected.length >= freeSlots) {
      break;
    }
    if (!occupiedRunnerIds.has(entry.runnerId)) {
      selected.push(entry);
      occupiedRunnerIds.add(entry.runnerId);
    }
  }
  return selected;
}

function identityIsNewer(existing, incoming, context, schemaVersion) {
  if (!/^[1-9][0-9]*$/.test(existing.runAttempt) || !/^[1-9][0-9]*$/.test(incoming.runAttempt)) {
    throw new Error(
      `${context} ${incoming.holderId} has invalid run attempts ` +
        `(stored=${JSON.stringify(existing.runAttempt)}, incoming=${JSON.stringify(incoming.runAttempt)}); ` +
        "expected positive decimal integers."
    );
  }
  const storedAttempt = BigInt(existing.runAttempt);
  const incomingAttempt = BigInt(incoming.runAttempt);
  if (incomingAttempt < storedAttempt) {
    return {
      compatible: false,
      newer: false,
      reason:
        `${context} ${incoming.holderId} is already owned by newer run attempt ${existing.runAttempt}; ` +
        `refusing stale attempt ${incoming.runAttempt}.`
    };
  }
  if (schemaVersion >= 3 && incomingAttempt === storedAttempt && existing.runnerId !== incoming.runnerId) {
    return {
      compatible: false,
      newer: false,
      reason:
        `${context} ${incoming.holderId} is already assigned to runner ${existing.runnerId} for this run attempt; ` +
        `refusing conflicting identity from ${incoming.runnerId}.`
    };
  }
  return { compatible: true, newer: incomingAttempt > storedAttempt, reason: "" };
}

function identityIsNewerOrThrow(existing, incoming, context, schemaVersion) {
  if (!sameRunIdentity(existing, incoming)) {
    throw new Error(`${context} ${incoming.holderId} has a different run identity.`);
  }
  const comparison = identityIsNewer(existing, incoming, context, schemaVersion);
  if (!comparison.compatible) {
    throw new Error(comparison.reason);
  }
  return comparison.newer;
}

function sameRunIdentity(entry, identity) {
  return entry.holderId === identity.holderId && entry.runId === identity.runId &&
    entry.repository === identity.repository && entry.job === identity.job;
}

function sameAcquireRun(entry, identity, schemaVersion) {
  return sameRunIdentity(entry, identity) && entry.runAttempt === identity.runAttempt &&
    (schemaVersion < 3 || entry.runnerId === identity.runnerId);
}

function matchesAcquireHolder(holder, identity, schemaVersion, proof) {
  return Boolean(holder && proof && proof.schemaVersion === schemaVersion &&
    typeof proof.fresh === "boolean" && holder.acquiredAt && holder.acquiredAt === proof.acquiredAt &&
    (holder.jobId || "") === proof.jobId && proof.jobId === (identity.jobId || "") &&
    sameAcquireRun(holder, identity, schemaVersion));
}

// A failed lookup cannot prove ownership of a job that the reaper can
// retire separately. Check all entries before incident cleanup or deduplication.
function assertAcquireJobBindings(state, identity) {
  const check = (entry, queued) => {
    if (entry.holderId !== identity.holderId) return;
    // A rerun can replace its earlier queue entry. It cannot inherit a holder.
    if (queued && identityIsNewerOrThrow(entry, identity, "Queued request", state.schemaVersion)) return;
    if (!entry.jobId || entry.jobId === identity.jobId) return;
    const reason = identity.jobId
      ? `Acquire is refusing conflicting exact job ${identity.jobId}.`
      : "Acquire cannot verify the current job ID.";
    throw new Error(
      `${queued ? "Queued request" : "Holder"} ${identity.holderId} is already bound to Actions job ${entry.jobId}. ${reason}`
    );
  };
  for (const holder of state.holders) check(holder, false);
  for (const entry of state.queue) check(entry, true);
}

function isActiveRunStatus(status) {
  return ACTIVE_RUN_STATUSES.has(status || "");
}

const ATTEMPT_JOB_PAGE_SIZE = 100;
const ATTEMPT_JOB_MAX_PAGES = 1000;

async function getRunAttemptJobs(identity, authToken, options = {}) {
  const parsed = parseRepository(identity.repository);
  const jobs = [];
  const ids = new Set();
  let totalCount;
  let page = 1;
  function inconsistent() {
    console.log(
      `::warning::Ignoring inconsistent workflow job list for ${identity.repository}/${identity.runId} ` +
        "and retaining workflow-run status as the fail-closed fallback."
    );
    return null;
  }
  do {
    const response = await api(
      "GET",
      `/repos/${parsed.owner}/${parsed.repo}/actions/runs/${encodeURIComponent(identity.runId)}` +
        `/attempts/${encodeURIComponent(identity.runAttempt)}/jobs?filter=all&per_page=${ATTEMPT_JOB_PAGE_SIZE}&page=${page}`,
      undefined,
      authToken,
      options.apiOptions
    );
    if (!response || !Array.isArray(response.jobs) || !Number.isInteger(response.total_count)) {
      throw new Error(`Malformed workflow jobs response for ${identity.repository}/${identity.runId}.`);
    }
    // A missing row or a repeated page can hide another job on this
    // runner. Validate the whole attempt before filtering by runner.
    totalCount ??= response.total_count;
    if (totalCount < 0 || totalCount > ATTEMPT_JOB_PAGE_SIZE * ATTEMPT_JOB_MAX_PAGES ||
        response.total_count !== totalCount ||
        response.jobs.length !== Math.min(ATTEMPT_JOB_PAGE_SIZE, totalCount - jobs.length)) {
      return inconsistent();
    }
    for (const job of response.jobs) {
      const id = positiveDecimal(job?.id);
      if (!id || ids.has(id) || !matchesJobRun(job, identity) ||
          (job.runner_name != null && typeof job.runner_name !== "string")) {
        return inconsistent();
      }
      ids.add(id);
      jobs.push(job);
    }
    page++;
  } while (jobs.length < totalCount);
  return jobs;
}

// The runner wait happens before this process starts. The exact job record read to prove
// the caller identity already carries that timeline, so the phase costs no extra API
// call.
//
// An unprovable timeline returns an empty string, never a zero. A zero would claim the
// job never waited for a runner, and the evidence does not support that claim.
// Date.parse is implementation-defined outside RFC 3339, so only the shape GitHub
// documents is accepted. GitHub sends a Z suffix today and documents date-time, which
// also permits a numeric offset, so both are read. A span past the bound is a corrupt
// record, not a measurement. The bound is a year because a self-hosted runner can be
// offline for days, so no plausible wait is discarded.
const RFC_3339_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const RUNNER_WAIT_MAX_MS = 365 * 24 * 60 * 60 * 1000;

function jobRunnerWaitMs(job) {
  const created = String((job && job.created_at) || "");
  const started = String((job && job.started_at) || "");
  if (!RFC_3339_TIMESTAMP.test(created) || !RFC_3339_TIMESTAMP.test(started)) {
    return "";
  }
  const waitMs = Date.parse(started) - Date.parse(created);
  if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > RUNNER_WAIT_MAX_MS) {
    return "";
  }
  return String(waitMs);
}

function matchesOptionalJobField(record, field, expected) {
  if (!Object.hasOwn(record, field)) {
    return true;
  }
  const value = positiveDecimal(record[field]);
  return value !== "" && value === expected;
}

function matchesJobRun(job, identity) {
  return matchesOptionalJobField(job, "run_id", identity.runId) &&
    matchesOptionalJobField(job, "run_attempt", identity.runAttempt);
}

// A stale list can still show the previous job on this runner. Require
// the current check run to confirm the job selected by runner.
function matchesCurrentCheckRun(jobs, current, repository, checkRunId) {
  const prefix = `https://api.github.com/repos/${repository}/check-runs/`;
  if (current.check_run_url !== prefix + checkRunId) return false;
  const links = new Set();
  for (const job of jobs) {
    if (!Object.hasOwn(job, "check_run_url")) continue;
    const link = job.check_run_url;
    if (typeof link !== "string" || !link.startsWith(prefix) ||
        !positiveDecimal(link.slice(prefix.length)) || links.has(link)) return false;
    links.add(link);
  }
  return true;
}

async function resolveCurrentJob(identity, authToken, options = {}) {
  const unresolved = { jobId: "", runnerWaitMs: "" };
  if (
    !authToken || !identity?.repository ||
    !/^[1-9][0-9]*$/.test(identity.runId || "") ||
    !/^[1-9][0-9]*$/.test(identity.runAttempt || "") ||
    typeof identity.runnerId !== "string" || !identity.runnerId || identity.runnerId !== identity.runnerId.trim()
  ) {
    console.log(
      "::warning::Cannot record the current numeric Actions job ID; github-token, run identity, and runner-id are required. " +
        "The central reaper will retain this identity while its workflow run remains active."
    );
    return unresolved;
  }

  const unverifiedCheckRun = () => {
    console.log(
      "::warning::Cannot verify the selected Actions job against the current check run. " +
        "Skipping the job ID and runner wait for this lookup."
    );
    return unresolved;
  };
  // No jobs response can prove a missing or invalid check ID.
  const { checkRunId } = options;
  if (typeof checkRunId !== "string" || !positiveDecimal(checkRunId)) return unverifiedCheckRun();

  let jobs;
  try {
    jobs = await getRunAttemptJobs(identity, authToken, options);
  } catch (error) {
    console.log(
      `::warning::Cannot record the current numeric Actions job ID for ${identity.repository}/${identity.runId} ` +
        `(${oneLine(error.message)}); the central reaper will retain this identity while its workflow run remains active.`
    );
    return unresolved;
  }

  if (!jobs) return unresolved;
  // Aliases can make a binding ambiguous but cannot prove it. An unnamed
  // job can also be the caller unless it is still waiting or has finished.
  const runnerKey = identity.runnerId.toLowerCase();
  const candidates = jobs.filter((job) => {
    if (job.status === "completed") return false;
    const runner = job.runner_name?.trim();
    if (!runner) return job.status === "in_progress" || !isActiveRunStatus(job.status);
    return runner.toLowerCase() === runnerKey;
  });
  const current = candidates[0];
  if (candidates.length !== 1 || current.runner_name !== identity.runnerId || current.status !== "in_progress") {
    console.log(
      `::warning::Current numeric Actions job lookup for ${identity.repository}/${identity.runId} found ` +
        `${candidates.length} unfinished jobs that may be on runner ${identity.runnerId}. ` +
        "Cannot identify one job in progress. The central reaper will retain this identity while its run is active."
    );
    return unresolved;
  }
  if (!matchesCurrentCheckRun(jobs, current, identity.repository, checkRunId)) return unverifiedCheckRun();
  console.log("Verified the Actions job against the current check run.");
  return { jobId: String(current.id), runnerWaitMs: jobRunnerWaitMs(current) };
}

async function getRunStatus({ repository, runId, runAttempt }, authToken, options = {}) {
  const parsed = parseRepository(repository);
  try {
    const run = await api(
      "GET",
      `/repos/${parsed.owner}/${parsed.repo}/actions/runs/${encodeURIComponent(runId)}`,
      undefined,
      authToken,
      options.apiOptions
    );
    if (!run || (!isActiveRunStatus(run.status) && run.status !== "completed")) {
      throw new Error(`Missing or unrecognized workflow run status for ${repository}/${runId}.`);
    }
    const reportedId = positiveDecimal(run.id);
    if (!reportedId || reportedId !== runId) {
      throw new Error(`Invalid or mismatched workflow run ID for ${repository}/${runId}.`);
    }
    const reportedAttempt = positiveDecimal(run.run_attempt);
    const storedAttempt = positiveDecimal(runAttempt);
    const checkAttempt = Object.hasOwn(run, "run_attempt") || (runAttempt && storedAttempt !== "1");
    if (checkAttempt && (
      !reportedAttempt || !storedAttempt || BigInt(reportedAttempt) < BigInt(storedAttempt)
    )) {
      throw new Error(`Invalid or older workflow run attempt for ${repository}/${runId}.`);
    }
    return {
      known: true,
      status: run.status,
      conclusion: run.conclusion || "",
      runAttempt: reportedAttempt
    };
  } catch (error) {
    // Retry exhaustion can carry a previous 401 even when a timeout ended the lookup.
    throwIfAborted(options.apiOptions?.signal);
    if (error.status === 404) {
      try {
        await api("GET", `/repos/${parsed.owner}/${parsed.repo}`, undefined, authToken, options.apiOptions);
        throwIfAborted(options.apiOptions?.signal);
      } catch (repoError) {
        if (repoError.status === 403 || repoError.status === 404) {
          throw new Error(
            `Unable to verify repository access for ${repository}. Ensure the build-lock credentials can read this repository and have actions: read access. ${repoError.message}`
          );
        }
        throw repoError;
      }
      return { known: false, status: "", conclusion: "" };
    }
    if (error.status === 403) {
      throw new Error(
        `Unable to read workflow run ${repository}/${runId}. Ensure the build-lock credentials have actions: read access. ${error.message}`
      );
    }
    // A 401 on this READ-ONLY holder-status poll is almost always transient: a brief GitHub
    // auth blip, or the polling token reaching its TTL during a long wait (the central lock
    // serializes every build, so a queued run can poll for longer than an installation token
    // lives). Aborting here nukes an otherwise-healthy wait and drops the queue slot. Report
    // the status as UNKNOWN so evaluateStale's lease-governed path keeps waiting and only
    // reclaims once the holder's lease actually expires; a genuinely dead token still fails
    // fast on the next CAS write (acquire/reclaim), where it cannot be worked around.
    if (error.status === 401) {
      console.log(
        `::warning::Holder-status poll for ${repository}/${runId} returned HTTP 401 ` +
          `(${oneLine(error.message)}); treating holder status as unknown and continuing to wait ` +
          `under the existing lease. Verify the build-lock credential permissions if this persists.`
      );
      return { known: false, status: "", conclusion: "" };
    }
    throw error;
  }
}

async function getIdentityJobStatus(identity, observedAt, authToken, options = {}) {
  const observedTime = parseTime(observedAt);
  if (
    !/^[1-9][0-9]*$/.test(identity.runAttempt || "") ||
    !identity.runnerId ||
    observedTime <= 0
  ) {
    return { known: false, status: "", conclusion: "", jobId: "" };
  }

  if (!/^[1-9][0-9]*$/.test(identity.jobId || "")) {
    console.log(
      `::warning::Exact holder-job lookup for ${identity.repository}/${identity.runId} has no recorded numeric job ID; ` +
        "retaining workflow-run status as the fail-closed fallback."
    );
    return { known: false, status: "", conclusion: "", jobId: "" };
  }

  let jobs;
  try {
    jobs = await getRunAttemptJobs(identity, authToken, options);
  } catch (error) {
    throwIfAborted(options.apiOptions?.signal);
    if (error.status === 401 || error.status === 404) {
      console.log(
        `::warning::Exact holder-job lookup for ${identity.repository}/${identity.runId} ` +
          `returned HTTP ${error.status}; retaining workflow-run status as the fail-closed fallback.`
      );
      return { known: false, status: "", conclusion: "", jobId: "" };
    }
    if (error.status === 403) {
      throw new Error(
        `Unable to read workflow jobs for ${identity.repository}/${identity.runId}. ` +
          `Ensure the reaper reader credentials have actions: read access. ${error.message}`
      );
    }
    throw error;
  }

  if (!jobs) return { known: false, status: "", conclusion: "", jobId: "" };
  const job = jobs.find((row) => row.runner_name === identity.runnerId && positiveDecimal(row.id) === identity.jobId);
  if (!job) {
    console.log(
      `::warning::Exact holder-job lookup for ${identity.repository}/${identity.runId} found ` +
        `0 jobs with ID ${identity.jobId} on runner ${identity.runnerId}. ` +
        "Retaining workflow-run status as the fail-closed fallback."
    );
    return { known: false, status: "", conclusion: "", jobId: "" };
  }

  const status = job.status;
  if (!isActiveRunStatus(status) && status !== "completed") {
    const reason = !status ? "a missing status"
      : typeof status === "string" ? `unrecognized status ${oneLine(status)}` : "an invalid status";
    console.log(
      `::warning::Exact holder-job lookup for ${identity.repository}/${identity.runId} returned ` +
        `${reason} for job ${identity.jobId}; ` +
        "retaining workflow-run status as the fail-closed fallback."
    );
    return { known: false, status: "", conclusion: "", jobId: "" };
  }
  return {
    known: true,
    status,
    conclusion: job.conclusion || "",
    jobId: identity.jobId
  };
}

function reaperEvidenceToken(config, repository) {
  return repository === LOCK_REPOSITORY && config.githubToken
    ? config.githubToken
    : config.readerToken;
}

async function evaluateStale(holder, authToken, options = {}) {
  if (!holder) {
    return { stale: true, reason: "no holder" };
  }
  const status = await getRunStatus(holder, authToken, options);
  if (status.known) {
    if (isActiveRunStatus(status.status)) {
      if (
        /^[1-9][0-9]*$/.test(holder.runAttempt) &&
        /^[1-9][0-9]*$/.test(status.runAttempt) &&
        BigInt(status.runAttempt) > BigInt(holder.runAttempt)
      ) {
        return {
          stale: true,
          reason: `workflow run advanced from attempt ${holder.runAttempt} to ${status.runAttempt}`
        };
      }
      const jobStatus = await getIdentityJobStatus(holder, holder.acquiredAt, authToken, options);
      if (jobStatus.known) {
        if (isActiveRunStatus(jobStatus.status)) {
          return { stale: false, reason: `holder job ${jobStatus.jobId} is ${jobStatus.status}` };
        }
        return { stale: true, reason: `holder job ${jobStatus.jobId} is ${jobStatus.status || "unknown"}` };
      }
      return { stale: false, reason: `holder run is ${status.status}` };
    }
    return { stale: true, reason: `holder run is ${status.status || "unknown"}` };
  }
  if (parseTime(holder.expiresAt) > 0 && parseTime(holder.expiresAt) < Date.now()) {
    return { stale: true, reason: "holder lease expired and run status is unavailable" };
  }
  return { stale: false, reason: "holder status unavailable before lease expiry" };
}

async function queueEntryIsFinished(entry, authToken, options = {}) {
  const status = await getRunStatus(entry, authToken, options);
  if (!status.known) {
    return false;
  }
  if (!isActiveRunStatus(status.status)) {
    return true;
  }
  if (
    /^[1-9][0-9]*$/.test(entry.runAttempt) &&
    /^[1-9][0-9]*$/.test(status.runAttempt) &&
    BigInt(status.runAttempt) > BigInt(entry.runAttempt)
  ) {
    return true;
  }
  const jobStatus = await getIdentityJobStatus(entry, entry.queuedAt, authToken, options);
  return jobStatus.known ? !isActiveRunStatus(jobStatus.status) : false;
}

function queuePosition(state, holderId) {
  const index = state.queue.findIndex((entry) => entry.holderId === holderId);
  return index === -1 ? 0 : index + 1;
}

// Keep FIFO order in one pass. Only matching legacy copies can share a slot.
function indexQueueEntries(queue, schemaVersion, lockName) {
  const firstQueued = new Map();
  for (const entry of queue) {
    if (!entry.holderId) continue;
    const first = firstQueued.get(entry.holderId);
    if (!first) {
      firstQueued.set(entry.holderId, entry);
      continue;
    }
    if (schemaVersion >= 3) {
      throw new Error(`Schema 3 queue for ${lockName} contains duplicate holderId values.`);
    }
    if (first.jobId !== entry.jobId || !sameAcquireRun(first, entry, schemaVersion)) {
      throw new Error(`Queue for ${lockName} contains conflicting Actions job IDs or run identities for one holder.`);
    }
  }
  return firstQueued;
}

function dedupeQueueEntries(queue, schemaVersion = DEFAULT_SCHEMA_VERSION, lockName = "legacy state") {
  return [...indexQueueEntries(queue, schemaVersion, lockName).values()];
}

function pruneExpiredCooldowns(state, now = Date.now()) {
  if (state.schemaVersion < 4) {
    return [];
  }
  const expired = state.reservations.filter(
    (reservation) => reservation.state === "cooldown" && parseTime(reservation.availableAt) <= now
  );
  if (expired.length) {
    const expiredIds = new Set(expired.map((reservation) => reservation.reservationId));
    state.reservations = state.reservations.filter((reservation) => !expiredIds.has(reservation.reservationId));
  }
  return expired;
}

function reservationFromHolder(holder, state, reason, releaseCooldownSeconds = DEFAULT_RELEASE_COOLDOWN_SECONDS) {
  const createdAt = nowIso();
  return {
    reservationId: crypto.randomUUID(),
    holderId: holder.holderId,
    repository: holder.repository,
    workflow: holder.workflow,
    job: holder.job,
    runId: holder.runId,
    runAttempt: holder.runAttempt,
    runUrl: holder.runUrl,
    runnerId: holder.runnerId,
    state,
    reason,
    createdAt,
    ...(state === "cooldown"
      ? { availableAt: new Date(Date.parse(createdAt) + releaseCooldownSeconds * 1000).toISOString() }
      : {})
  };
}

function cleanupResultName(result) {
  if (result.globalQuarantined) {
    return "global-quarantined";
  }
  if (result.reservationState === "cooldown") {
    return "cooldown-started";
  }
  if (result.reservationState === "quarantine") {
    return "quarantined";
  }
  if (result.released) {
    return "released";
  }
  if (result.queueCleaned) {
    return "queue-cleaned";
  }
  return "noop";
}

function explicitReleaseMessage(cleanupResult, lockName) {
  if (cleanupResult === "global-quarantined") {
    return `Removed lock ownership for ${lockName}; a global account incident blocks all new admission.`;
  }
  if (cleanupResult === "cooldown-started") {
    return `Removed lock ownership for ${lockName}; resource capacity entered cooldown.`;
  }
  if (cleanupResult === "quarantined") {
    return `Removed lock ownership for ${lockName}; resource capacity is quarantined.`;
  }
  if (cleanupResult === "released") {
    return `Released ${lockName}.`;
  }
  if (cleanupResult === "queue-cleaned") {
    return `Cleaned queued request for ${lockName}.`;
  }
  return `No release needed for ${lockName}.`;
}

function writeReleaseOutputs(config, identity, result, cleanupResult = cleanupResultName(result)) {
  writeOutput("released", String(result.released));
  writeOutput("queue-cleaned", String(result.queueCleaned));
  writeOutput("cleanup-result", cleanupResult);
  writeOutput("lock-name", config.lockName);
  writeOutput("holder-id", identity.holderId);
  writeOutput("state-sha", result.sha || "");
  writeOutput("held-by", result.heldBy || "");
  writeOutput("held-by-run-url", result.heldByRunUrl || "");
  writeOutput("reservation-id", result.reservationId || "");
  writeOutput("reservation-state", result.reservationState || "");
  writeOutput("available-at", result.availableAt || "");
  writeOutput("incident-id", result.incidentId || "");
  writeOutput("resource-health", result.resourceHealth || config.resourceReport?.health || "healthy");
  writeOutput("resource-reason", result.resourceReason || config.resourceReport?.reason || "");
  writeOutput("report-degraded", String(config.resourceReportDegraded === true));
  writeOutput("report-validation-error", config.resourceReportValidationError || "");
  // Every release publishes the peer-timeline output so consumers can key on
  // it unconditionally. Releases that never held a session report
  // not-applicable; an unreachable history reports unavailable.
  writeOutput(
    "peer-timeline",
    JSON.stringify(result.peerTimeline || { status: "unavailable", events: [] })
  );
}

function firstHolderContext(holders) {
  const holder = holders[0];
  return {
    heldBy: holder ? holder.holderId : "",
    heldByRunUrl: holder ? holder.runUrl : ""
  };
}

async function cleanupIdentity(config, identity, options = {}) {
  const maxAttempts = options.maxAttempts || 10;
  const conflictDelayMs = options.conflictDelayMs === undefined ? 1000 : options.conflictDelayMs;
  let ambiguousCleanup = null;
  // The held session's own admission time, captured from the first state read
  // that still shows the caller's holder entry. Release publishes the peer
  // timeline over [sessionAcquiredAt, release]; a noop or queue-only cleanup
  // has no held session and leaves this null.
  let sessionAcquiredAt = null;
  let sessionHolder = null;

  const reconcileAmbiguousCleanup = (current, state, sha, heldBy, heldByRunUrl) => {
    if (!ambiguousCleanup || current.reservationId) {
      return current;
    }
    const reconciled = {
      ...current,
      released: current.released || ambiguousCleanup.released,
      queueCleaned: current.queueCleaned || ambiguousCleanup.queueCleaned,
      sha,
      heldBy,
      heldByRunUrl
    };
    if (state.schemaVersion >= 4 && ambiguousCleanup.reservationId) {
      const persistedReservation = state.reservations.find(
        (candidate) => candidate.reservationId === ambiguousCleanup.reservationId
      ) || state.reservations.find(
        (candidate) => candidate.holderId === identity.holderId && candidate.runnerId === ambiguousCleanup.runnerId
      );
      reconciled.reservationId = persistedReservation ? persistedReservation.reservationId : "";
      reconciled.reservationState = persistedReservation ? persistedReservation.state : "";
      reconciled.availableAt = persistedReservation ? persistedReservation.availableAt || "" : "";
    } else {
      reconciled.reservationId = ambiguousCleanup.reservationId;
      reconciled.reservationState = ambiguousCleanup.reservationState;
      reconciled.availableAt = ambiguousCleanup.availableAt;
    }
    return reconciled;
  };

  for (let attempts = 1; attempts <= maxAttempts; attempts++) {
    const { state, sha } = await readState(config, options);
    // Acquire and its post step must still own any bound job on every retry.
    // Explicit release allows a fallback job to clean up on another runner.
    if (options.requireJobBinding) assertAcquireJobBindings(state, identity);
    if (state.schemaVersion >= 3 && !identity.runnerId) {
      throw new Error("runner-id is required to clean up schema 3 lock ownership.");
    }
    const ownsEntry = (entry) => {
      if (entry.holderId !== identity.holderId) {
        return false;
      }
      if (options.requireJobBinding) {
        // A queued caller has no evidence that it owns a holder. A failed
        // backfill cannot claim the old unbound holder either.
        if (Object.hasOwn(entry, "acquiredAt")) {
          return matchesAcquireHolder(entry, identity, state.schemaVersion, options.holderProof);
        }
        return sameAcquireRun(entry, identity, state.schemaVersion) && (entry.jobId || "") === (identity.jobId || "");
      }
      if (state.schemaVersion < 3) {
        return true;
      }
      if (!/^[1-9][0-9]*$/.test(entry.runAttempt) || !/^[1-9][0-9]*$/.test(identity.runAttempt)) {
        throw new Error(
          `Build-lock cleanup ${identity.holderId} has invalid run attempts ` +
            `(stored=${JSON.stringify(entry.runAttempt)}, caller=${JSON.stringify(identity.runAttempt)}); ` +
            "expected positive decimal integers."
        );
      }
      // runnerId controls admission, not cleanup ownership. A dead self-hosted
      // runner can be cleaned up by a same-attempt fallback job on another runner.
      // The attempt fence still prevents a late cleanup from deleting a newer rerun.
      return BigInt(identity.runAttempt) >= BigInt(entry.runAttempt);
    };
    // An incident preserves an existing holder. It can still retire this job's
    // queue entry or retract a fresh admission before activation.
    const queueOnly = options.queueOnly === true ||
      (options.requireJobBinding && state.activeIncident && !options.holderProof?.fresh);
    if (options.requireJobBinding && !state.queue.some(ownsEntry) &&
        (queueOnly || !state.holders.some(ownsEntry))) {
      const { heldBy, heldByRunUrl } = firstHolderContext(state.holders);
      return reconcileAmbiguousCleanup(
        { released: false, queueCleaned: false, sha: sha || "" }, state, sha || "", heldBy, heldByRunUrl
      );
    }
    // Capture the held session's own admission time from the first read that
    // still shows the entry. Release publishes the peer timeline over
    // [sessionAcquiredAt, release]; a later read never widens the window.
    if (sessionAcquiredAt === null) {
      const selfHolder = state.holders.find(ownsEntry);
      if (selfHolder) {
        sessionAcquiredAt = selfHolder.acquiredAt;
        if (state.schemaVersion >= 4) sessionHolder = selfHolder;
      }
    }
    let incident = state.schemaVersion >= 5 ? state.activeIncident : null;
    let incidentCreated = false;
    if (state.schemaVersion >= 5 && options.resourceHealth === "blocked") {
      if (options.resourceReason !== "unity-account-limit-20111") {
        throw new Error("Only confirmed unity-account-limit-20111 evidence may create a global incident.");
      }
      if (!incident) {
        incident = incidentFromIdentity(identity, options.resourceReason);
        state.activeIncident = incident;
        incidentCreated = true;
      }
    }
    const incidentResult = incident
      ? {
          globalQuarantined: true,
          incidentId: incident.incidentId,
          resourceHealth: options.resourceHealth || "healthy",
          resourceReason: options.resourceReason || ""
        }
      : {
          globalQuarantined: false,
          incidentId: "",
          resourceHealth: options.resourceHealth || "healthy",
          resourceReason: options.resourceReason || ""
        };
    const expiredCooldowns = pruneExpiredCooldowns(state);
    for (const reservation of expiredCooldowns) {
      console.log(`Expired cooldown reservation ${reservation.reservationId} for runner ${reservation.runnerId}.`);
    }
    const queueCleaned = state.queue.some(ownsEntry);
    state.queue = state.queue.filter((entry) => !ownsEntry(entry));
    const removedHolders = queueOnly ? [] : state.holders.filter(ownsEntry);
    // A retry can see a different admission under the same logical holder ID.
    // Keep the original event window, but drop conflicting runner evidence.
    if (sessionHolder) {
      const removed = removedHolders[0];
      sessionHolder = state.schemaVersion >= 4 && removed && sameTimelineAdmission(sessionHolder, removed)
        ? removed : null;
    }
    const remainingHolders = queueOnly
      ? state.holders
      : state.holders.filter((holder) => !ownsEntry(holder));
    const released = remainingHolders.length !== state.holders.length;
    state.holders = remainingHolders;
    let reservation = null;
    if (
      state.schemaVersion >= 4 &&
      removedHolders.length &&
      options.preActivationCleanup !== true &&
      !(state.schemaVersion >= 5 && options.resourceHealth === "blocked")
    ) {
      const reservationState = options.resourceSafe === true ? "cooldown" : "quarantine";
      // Resolve the cooldown explicitly (not `|| DEFAULT`) so a configured 0 is
      // honored rather than treated as falsy and replaced by the default.
      const effectiveCooldownSeconds = Number.isInteger(options.releaseCooldownSeconds)
        ? options.releaseCooldownSeconds
        : DEFAULT_RELEASE_COOLDOWN_SECONDS;
      // A zero-length cooldown means "no cooldown": a confirmed resource-safe
      // release frees its slot immediately. The Unity activation handoff is now
      // absorbed by consumer-side bounded activation retry (issue #57), so the
      // lock no longer needs to hold a slot warm after a proven-clean release.
      // Quarantines are unaffected: they are non-expiring and model unproven
      // cleanup, so a 0 cooldown never weakens the resource-leak protection.
      if (!(reservationState === "cooldown" && effectiveCooldownSeconds <= 0)) {
        const reason = options.reason ||
          (reservationState === "cooldown" ? "release cleanup confirmed resource-safe" : "release cleanup was not proven resource-safe");
        reservation = reservationFromHolder(
          removedHolders[0],
          reservationState,
          reason,
          effectiveCooldownSeconds
        );
        state.reservations.push(reservation);
      }
    }
    if (
      state.schemaVersion >= 4 &&
      removedHolders.length &&
      options.preActivationCleanup === true &&
      options.preActivationReservation
    ) {
      const restored = structuredClone(options.preActivationReservation);
      if (restored.runnerId !== removedHolders[0].runnerId || restored.state !== "quarantine") {
        throw new Error("Pre-activation cleanup reservation provenance does not match the admitted holder.");
      }
      if (state.reservations.some((candidate) => candidate.reservationId === restored.reservationId)) {
        throw new Error(`Pre-activation cleanup reservation ${restored.reservationId} already exists.`);
      }
      state.reservations.push(restored);
      reservation = restored;
    }
    // Public release outputs are singular; report the same first holder that legacy
    // clients see through the mirrored `holder` field.
    const { heldBy, heldByRunUrl } = firstHolderContext(state.holders);

    const changed = released || queueCleaned || expiredCooldowns.length > 0 || incidentCreated;
    if (!changed) {
      if (ambiguousCleanup) {
        return reconcileAmbiguousCleanup(
          { released: false, queueCleaned: false, sessionAcquiredAt, ...incidentResult },
          state,
          sha || "",
          heldBy,
          heldByRunUrl
        );
      }
      return {
        released: false,
        queueCleaned: false,
        sessionAcquiredAt,
        sha: sha || "",
        heldBy,
        heldByRunUrl,
        ...incidentResult
      };
    }

    const write = await writeState(config, sha, state, `Release ${config.lockName}`, options);
    if (write.conflict) {
      if (write.ambiguous) {
        const nextAmbiguousCleanup = {
          released,
          queueCleaned,
          sha: "",
          heldBy,
          heldByRunUrl,
          reservationId: reservation && reservation.reservationId,
          reservationState: reservation && reservation.state,
          availableAt: reservation && reservation.availableAt,
          runnerId: reservation && reservation.runnerId,
          ...incidentResult
        };
        ambiguousCleanup = ambiguousCleanup
          ? {
              ...nextAmbiguousCleanup,
              released: ambiguousCleanup.released || nextAmbiguousCleanup.released,
              queueCleaned: ambiguousCleanup.queueCleaned || nextAmbiguousCleanup.queueCleaned,
              reservationId: nextAmbiguousCleanup.reservationId || ambiguousCleanup.reservationId,
              reservationState: nextAmbiguousCleanup.reservationState || ambiguousCleanup.reservationState,
              availableAt: nextAmbiguousCleanup.availableAt || ambiguousCleanup.availableAt,
              runnerId: nextAmbiguousCleanup.runnerId || ambiguousCleanup.runnerId
            }
          : nextAmbiguousCleanup;
      }
      await sleep(jitter(conflictDelayMs), { signal: options.apiOptions && options.apiOptions.signal });
      continue;
    }

    return reconcileAmbiguousCleanup({
      released,
      queueCleaned,
      sessionAcquiredAt,
      sessionHolder,
      sha: write.sha,
      heldBy,
      heldByRunUrl,
      reservationId: reservation && reservation.reservationId,
      reservationState: reservation && reservation.state,
      availableAt: reservation && reservation.availableAt,
      ...incidentResult
    }, state, write.sha, heldBy, heldByRunUrl);
  }

  throw new Error(`Failed to clean up ${config.lockName} after repeated CAS conflicts.`);
}

// ---------------------------------------------------------------------------
// Peer timeline
//
// A licensed session that died inside the editor leaves a red required check
// whose cause no consumer can see: the assertion context lives in a redacted
// log, and the question "was another lock holder active during my session
// window?" lives only in lock-state history (issue #269, like #223 section 3
// before it). This section reconstructs that window from the lock-state
// branch's own commit history and publishes a redacted event list.
//
// This is correlation evidence only. It never changes a release outcome, it
// never blocks the release, and it publishes nothing that is not already
// public in the lock-state branch: holder IDs, runner IDs, reason codes, and
// timestamps. No logs, no credential material, no run URLs beyond those the
// state already carries.
// ---------------------------------------------------------------------------

function peerTimelineSnapshot(commitTime, rawText, sessionStart) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  // Schema-1 history carries a single mirrored `holder`; newer schema files
  // carry the `holders` array. Accept both so a migration-era window does not
  // misclassify peers.
  let holders = parsed.holders;
  const legacy = [undefined, 1, "1"].includes(parsed.schemaVersion);
  if (holders === undefined || (legacy && Array.isArray(holders) && !holders.length && parsed.holder)) {
    holders = parsed.holder === null ? [] : [parsed.holder];
  }
  const reservations = parsed.reservations === undefined ? [] : parsed.reservations;
  const incident = parsed.activeIncident ?? null;
  // Only pre-lifecycle history may omit the state timestamp. A commit
  // rounded to whole seconds can otherwise move admission out of view.
  const legacyTime = [undefined, 1, 2, 3, "1", "2", "3"].includes(parsed.schemaVersion);
  const time = legacyTime && parsed.updatedAt === undefined ? commitTime : parsed.updatedAt;
  const identified = (row, field) => typeof row?.[field] === "string" && row[field].trim();
  const observed = timelineTimestamp(time);
  if (!observed ||
      !Array.isArray(holders) || !holders.every((row) => identified(row, "holderId")) ||
      (parsed.holder !== undefined && parsed.holder !== null && !identified(parsed.holder, "holderId")) ||
      (parsed.holder !== undefined && parsed.holder?.holderId !== holders[0]?.holderId) ||
      !Array.isArray(reservations) || !reservations.every((row) => identified(row, "reservationId")) ||
      (incident !== null && !identified(incident, "incidentId"))) return null;

  // Only project scalar fields. An invalid earlier detail cannot prove a
  // cleanup, but it does not remove an otherwise readable session event.
  const readable = (row, fields) => fields.every((field) =>
    row[field] === undefined || row[field] === null || typeof row[field] === "string" || Number.isSafeInteger(row[field]));
  const optionalTime = (value) => value === undefined || Boolean(timelineTimestamp(value));
  const safe = holders.every((row) =>
    readable(row, ["runnerId", "runId", "repository"]) && optionalTime(row.acquiredAt)) &&
    reservations.every((row) => readable(row, ["holderId", "runnerId", "repository", "state", "reason"]) &&
      optionalTime(row.createdAt) && optionalTime(row.availableAt)) &&
    (!incident || (readable(incident, ["reason"]) && optionalTime(incident.reportedAt)));
  if (!safe && observed >= sessionStart) return null;
  return { time, lifecycle: safe && validLifecycleSnapshot(parsed), holders, reservations, incident };
}

// The runner that updated the state can have an earlier clock than
// its peer. Keep the raw event times and mark the coverage uncertain.
// A cooldown expiry can legitimately follow the snapshot.
function timelineClockConflict(snapshot) {
  const time = parseTime(snapshot.time);
  return snapshot.holders.some((row) => timelineTimestamp(row.acquiredAt) > time) ||
    snapshot.reservations.some((row) => timelineTimestamp(row.createdAt) > time) ||
    timelineTimestamp(snapshot.incident?.reportedAt) > time;
}

function peerTimelineRow(event) {
  return Object.fromEntries(
    Object.entries(event).filter(([, value]) => value !== undefined && value !== "")
  );
}

// Reduce oldest-first snapshots into redacted peer events. Only snapshots at
// or after the session start are reported: the commit listing reaches back by
// a clock-skew buffer, and peer activity that ends inside that buffer never
// overlapped the session. A peer observed at a reported snapshot is classified
// by its own state timestamp ("present" when it was admitted at or before the
// session start, "acquired" afterwards). Report each continuous observation
// once. A missing holder or reservation ends that observation. A rerun can
// acquire again with the same holder ID. The caller's own
// holder and its own release reservation are filtered out first, so a session
// never reports itself as peer activity.
function peerTimelineEvents(snapshots, selfHolderId, sessionStartMs) {
  const events = [];
  let truncated = false;
  let reportedSnapshots = 0;
  // An unusable session start reports every snapshot; the collector has
  // already refused to run without a parseable start, so this only guards
  // direct callers.
  const start = Number.isFinite(sessionStartMs) ? sessionStartMs : 0;
  const add = (event) => {
    if (events.length >= PEER_TIMELINE_MAX_EVENTS) {
      truncated = true;
      return;
    }
    events.push(peerTimelineRow(event));
  };
  const holderEvent = (kind, snapshot, holder) =>
    add({
      time: kind === "peer-returned" ? snapshot.time : String(holder.acquiredAt || snapshot.time),
      kind,
      holderId: holder.holderId,
      repository: holder.repository,
      runId: holder.runId,
      runnerId: holder.runnerId
    });
  const reservationEvent = (kind, snapshot, reservation) =>
    add({
      time: kind === "reservation-removed" ? snapshot.time : String(reservation.createdAt || snapshot.time),
      kind,
      reservationState: reservation.state,
      runnerId: reservation.runnerId,
      holderId: reservation.holderId,
      repository: reservation.repository,
      availableAt: reservation.availableAt,
      reason: reservation.reason
    });
  const incidentEvent = (kind, snapshot, incident) =>
    add({
      // Schema-5 incidents persist `reportedAt`, never `createdAt`.
      time: kind === "incident-created" ? String(incident.reportedAt || snapshot.time) : snapshot.time,
      kind,
      incidentId: incident.incidentId,
      reason: incident.reason
    });

  let reportedHolders = new Map();
  let reportedReservations = new Map();
  let previousIncidentId = "";
  snapshots.forEach((rawSnapshot) => {
    // Self exclusion happens once, here, for every event kind. The release
    // write that removes this holder and starts its cooldown reservation is
    // inside the replay window; without the filter the session would report
    // its own release as peer activity.
    const snapshot = {
      ...rawSnapshot,
      holders: rawSnapshot.holders.filter((holder) => holder.holderId !== selfHolderId),
      reservations: rawSnapshot.reservations.filter((reservation) => reservation.holderId !== selfHolderId)
    };
    if (parseTime(snapshot.time) < start) {
      return;
    }
    reportedSnapshots++;
    const seenHolders = new Map();
    const seenReservations = new Map();
    for (const holder of snapshot.holders) {
      if (seenHolders.has(holder.holderId)) continue;
      seenHolders.set(holder.holderId, holder);
      if (reportedHolders.has(holder.holderId)) continue;
      const kind = parseTime(holder.acquiredAt) <= start ? "peer-present" : "peer-acquired";
      holderEvent(kind, snapshot, holder);
    }
    for (const reservation of snapshot.reservations) {
      if (seenReservations.has(reservation.reservationId)) continue;
      seenReservations.set(reservation.reservationId, reservation);
      if (reportedReservations.has(reservation.reservationId)) continue;
      const kind =
        parseTime(reservation.createdAt) <= start ? "reservation-present" : "reservation-created";
      reservationEvent(kind, snapshot, reservation);
    }
    for (const [holderId, holder] of reportedHolders) {
      if (!seenHolders.has(holderId)) {
        holderEvent("peer-returned", snapshot, holder);
      }
    }
    for (const [reservationId, reservation] of reportedReservations) {
      if (!seenReservations.has(reservationId)) {
        reservationEvent("reservation-removed", snapshot, reservation);
      }
    }
    const incidentId = snapshot.incident ? String(snapshot.incident.incidentId) : "";
    if (incidentId && incidentId !== previousIncidentId) {
      // Incidents carry `reportedAt`; a missing value must not read as epoch
      // and silently force the "present" classification.
      const reportedAtMs = Date.parse(snapshot.incident.reportedAt || "");
      const kind = Number.isFinite(reportedAtMs) && reportedAtMs <= start
        ? "incident-present"
        : "incident-created";
      incidentEvent(kind, snapshot, snapshot.incident);
    }
    previousIncidentId = incidentId;
    reportedHolders = seenHolders;
    reportedReservations = seenReservations;
  });
  return { events, truncated, reportedSnapshots };
}

function lockTimestamp(value) {
  if (typeof value !== "string") return 0;
  const time = parseTime(value);
  return time && new Date(time).toISOString() === value ? time : 0;
}

// Keep the historical event format readable even if the snapshot cannot
// support the stronger claim about a recent cleanup on the licensed runner.
function validLifecycleSnapshot(state) {
  if (![4, 5].includes(state.schemaVersion) || !lockTimestamp(state.updatedAt)) return false;
  try {
    normalizeState(state, LOCK_NAME);
    return [...state.holders, ...state.reservations].every((row) =>
      typeof row.runnerId === "string" && row.runnerId === row.runnerId.trim()
    ) && state.reservations.every((row) =>
      typeof row.reservationId === "string" && row.reservationId === row.reservationId.trim()
    );
  } catch {
    return false;
  }
}

function timelineIdentityMatches(row) {
  if (!canonicalRepositoryName(row.repository) || typeof row.job !== "string" ||
      !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(row.job) || typeof row.workflow !== "string" || !row.workflow.trim() ||
      typeof row.runId !== "string" || !positiveDecimal(row.runId) || row.runId.length > 20 ||
      typeof row.runAttempt !== "string" || !positiveDecimal(row.runAttempt) || row.runAttempt.length > 20 ||
      row.runUrl !== canonicalRunUrl(row.repository, row.runId)) {
    return false;
  }
  const prefix = `${row.repository}:${row.runId}:${row.job}:`;
  if (typeof row.holderId !== "string" || !row.holderId.startsWith(prefix)) return false;
  const suffix = row.holderId.slice(prefix.length);
  return suffix.length > 0 && suffix === suffix.trim() && !/[\r\n]/.test(suffix);
}

// Acquire can backfill a missing Actions job ID. An existing ID cannot change.
function sameTimelineAdmission(earlier, later) {
  return ["holderId", "repository", "workflow", "job", "runId", "runAttempt", "runUrl", "runnerId", "acquiredAt"]
    .every((field) => earlier[field] === later[field]) &&
    (earlier.jobId === undefined || positiveDecimal(earlier.jobId) === positiveDecimal(later.jobId));
}

// The cooldown must appear in one continuous sequence before admission.
// No other holder or reservation can use its runner during that interval.
function consistentTimelineReservation(snapshots, row, recorded, expiry, start) {
  let last = -1;
  try {
    for (const [index, snapshot] of snapshots.entries()) {
      const time = lockTimestamp(snapshot.time);
      const copy = snapshot.reservations.find((entry) => entry.reservationId === row.reservationId);
      if (copy) {
        if (time < recorded || time >= start || (last >= 0 && index !== last + 1) ||
            !isDeepStrictEqual(copy, row)) return false;
        if (last < 0 && index > 0) {
          const prior = snapshots[index - 1];
          for (const holder of prior.holders) {
            if (holder.runnerId !== row.runnerId && holder.holderId !== row.holderId) continue;
            if (!timelineIdentityMatches(holder) || !sameRunIdentity(holder, row) ||
                holder.runAttempt !== row.runAttempt || holder.runnerId !== row.runnerId ||
                holder.workflow !== row.workflow || !lockTimestamp(holder.acquiredAt) ||
                lockTimestamp(holder.acquiredAt) > lockTimestamp(prior.time)) return false;
          }
        }
        last = index;
        continue;
      }
      if (last >= 0 && time < expiry) return false;
      const holder = snapshot.holders.find((entry) => entry.runnerId === row.runnerId);
      if (holder && time >= recorded && (time < expiry || lockTimestamp(holder.acquiredAt) < expiry)) return false;
      const other = snapshot.reservations.find((entry) => entry.runnerId === row.runnerId);
      if (other) {
        const from = lockTimestamp(other.createdAt);
        const until = other.state === "quarantine" ? Infinity : lockTimestamp(other.availableAt);
        if (!from || !until || (from < expiry && until > recorded)) return false;
      }
    }
    return last >= 0;
  } catch {
    // Deep extra fields can exceed the comparison stack. Keep the peer events.
    return false;
  }
}

// The release job can run on another machine. Match the recorded admission
// to the holder read during cleanup.
// A cleanup report time says nothing about when Unity changed a seat.
function priorRunnerCleanup(snapshots, identity, sessionAcquiredAt, sessionHolder) {
  const start = lockTimestamp(sessionAcquiredAt);
  if (!start || !sessionHolder || sessionHolder.holderId !== identity.holderId ||
      sessionHolder.acquiredAt !== sessionAcquiredAt || sessionHolder.runAttempt !== identity.runAttempt ||
      sessionHolder.runId !== identity.runId || sessionHolder.repository !== identity.repository) return null;
  const runner = sessionHolder.runnerId;
  let lastHolder = null;
  let first = -1;
  let previous = 0;
  let removed = false;
  for (const [index, snapshot] of snapshots.entries()) {
    const time = lockTimestamp(snapshot.time);
    if (!snapshot.lifecycle || time < previous || (time < start && timelineClockConflict(snapshot))) return null;
    previous = time;
    const own = snapshot.holders.find((holder) => holder.holderId === identity.holderId);
    if (!own) {
      if (lastHolder) removed = true;
      continue;
    }
    if (removed || time < start || !timelineIdentityMatches(own) ||
        (lastHolder && !sameTimelineAdmission(lastHolder, own))) return null;
    if (!lastHolder) first = index;
    lastHolder = own;
  }
  if (!lastHolder || !sameTimelineAdmission(lastHolder, sessionHolder)) return null;
  const earliest = start - PEER_TIMELINE_CLOCK_SKEW_MS;
  for (let index = first - 1; index >= 0; index--) {
    const snapshot = snapshots[index];
    const time = lockTimestamp(snapshot.time);
    if (time >= start || time < earliest || snapshot.holders.some((holder) => holder.runnerId === runner)) return null;
    const row = snapshot.reservations.find((entry) => entry.runnerId === runner);
    if (!row) continue;
    if (row.state !== "cooldown" || row.reason !== "cleanup-confirmed" || row.holderId === identity.holderId ||
        !timelineIdentityMatches(row)) return null;
    const recorded = lockTimestamp(row.createdAt);
    const expiry = lockTimestamp(row.availableAt);
    if (!recorded || recorded < earliest || expiry <= recorded || expiry > start ||
        !consistentTimelineReservation(snapshots, row, recorded, expiry, start)) return null;
    return { runId: row.runId, runAttempt: row.runAttempt, recordedAt: row.createdAt, beforeAdmissionMs: start - recorded };
  }
  return null;
}

function priorCleanupText(report) {
  return `Earlier same-runner cleanup report for run ${report.runId}, attempt ${report.runAttempt}, ` +
    `at ${report.recordedAt}, ${report.beforeAdmissionMs} ms before admission. This is a lock timestamp.`;
}

function timelineCommitId(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

// GitHub returns a commit ID and a separate Git blob ID. Reuse the
// submitted bytes only for that exact commit and file. If the local
// Git object format is unavailable, keep the normal history reads.
function confirmedReleaseCommit(write, path) {
  if (!timelineCommitId(write?.commit) ||
      write.file?.type !== "file" || write.file.path !== path) return null;
  try {
    const bytes = Buffer.from(write.content, "base64");
    const blob = crypto.createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    return write.file.sha === blob ? write.commit : null;
  } catch {
    return null;
  }
}

// Accept canonical UTC timestamps with seconds or milliseconds.
function timelineTimestamp(date) {
  return typeof date === "string" ? lockTimestamp(date.replace(/T(\d\d:\d\d:\d\d)Z$/, "T$1.000Z")) : 0;
}

function timelineCommitTime(commit) {
  return timelineTimestamp(commit?.commit?.author?.date);
}

// Require a unique commit in the requested buffer before spending a saved read.
function recentCommit(commit, commits, since) {
  return timelineCommitId(commit?.sha) &&
    timelineCommitTime(commit) >= Math.floor(Date.parse(since) / 1000) * 1000 &&
    commits.filter((row) => row?.sha === commit.sha).length === 1;
}

// Replay the lock-state branch history into a redacted event list.
// Failures affect the evidence status only.
async function collectPeerTimeline(config, identity, sessionAcquiredAt, sessionHolder, timelineWrite) {
  // A held session with no usable admission time carries an empty string.
  if (sessionAcquiredAt === null || sessionAcquiredAt === undefined) {
    return { status: "not-applicable", events: [] };
  }
  const parsedSessionStart = timelineTimestamp(sessionAcquiredAt);
  if (!parsedSessionStart) {
    return { status: "unavailable", reason: "session admission time is not a valid timestamp", events: [] };
  }
  const controller = new AbortController();
  const deadlineAt = Date.now() + PEER_TIMELINE_DEADLINE_MS;
  const timer = setTimeout(
    () => controller.abort(new Error("peer timeline budget elapsed")),
    PEER_TIMELINE_DEADLINE_MS
  );
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  // One absolute deadline bounds every read; a small attempt ceiling keeps a
  // fast-failing endpoint from burning the whole budget on backoff sleeps.
  const apiOptions = { signal: controller.signal, deadlineAt, maxAttempts: 2 };
  try {
    const since = new Date(parsedSessionStart - PEER_TIMELINE_CLOCK_SKEW_MS).toISOString();
    const encodedPath = config.statePath
      .split("/")
      .map((part) => encodeURIComponent(part))
      .join("/");
    const { owner, repo } = config.lockRepo;
    // Another runner can update the branch between release and this read.
    // Anchor the session at the verified release commit when available.
    const releaseCommit = confirmedReleaseCommit(timelineWrite, config.statePath);
    const commits = await api(
      "GET",
      `/repos/${owner}/${repo}/commits?path=${encodedPath}` +
        `&sha=${encodeURIComponent(releaseCommit || config.stateBranch)}` +
        `&since=${encodeURIComponent(since)}&per_page=100`,
      undefined,
      config.token,
      apiOptions
    );
    if (!Array.isArray(commits)) {
      return { status: "unavailable", reason: "lock-state commit listing was malformed", events: [] };
    }
    if (releaseCommit && (commits[0]?.sha !== releaseCommit ||
        commits.filter((row) => row?.sha === releaseCommit).length !== 1)) {
      // A conflicting endpoint cannot establish which events belong to this session.
      return { status: "partial", windowFrom: sessionAcquiredAt, truncated: true, events: [] };
    }
    // Keep the two nearest earlier commits separate so a busy clock-skew
    // buffer cannot displace in-session reads.
    const inWindow = [];
    const earlier = [];
    for (const [index, commit] of commits.entries()) {
      const date = commit?.commit?.author?.date;
      const time = typeof date === "string" ? parseTime(date) : 0;
      if (time >= parsedSessionStart) inWindow.push(index);
      else earlier.push(index);
    }
    const buffer = earlier.slice(0, PEER_TIMELINE_BUFFER_SNAPSHOTS);
    const truncatedBySnapshots = inWindow.length > PEER_TIMELINE_MAX_SNAPSHOTS;
    const truncatedByCommits = commits.length >= 100;
    // Author times choose which rows fit the budget. Reverse the API's
    // newest-first listing by position, even if a bad date crossed admission.
    const selected = [...buffer, ...inWindow.slice(-PEER_TIMELINE_MAX_SNAPSHOTS)]
      .sort((a, b) => b - a).map((index) => commits[index]);
    // Missing or reversed dates and skipped rows inside the selection
    // leave gaps. Ignore unused buffer rows.
    const ordered = selected.every((row, index) => {
      const time = timelineCommitTime(row);
      return time && row === commits[selected.length - index - 1] &&
        (!index || time >= timelineCommitTime(selected[index - 1]));
    });
    const snapshotPath = (commit) =>
      `/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(commit.sha)}`;
    const snapshotFrom = (commit, data) => peerTimelineSnapshot(
      commit.commit?.author?.date,
      base64DecodeStateOrNull(data && data.content, `${config.statePath}@${commit.sha}`),
      parsedSessionStart
    );
    const snapshots = [];
    const seen = new Set();
    let truncatedByBudget = false;
    let gaps = false;
    for (const commit of selected) {
      if (!timelineCommitId(commit?.sha) || seen.has(commit.sha)) {
        gaps = true;
        continue;
      }
      seen.add(commit.sha);
      if (controller.signal.aborted) {
        truncatedByBudget = true;
        break;
      }
      let snapshot;
      try {
        const data = releaseCommit && commit.sha === releaseCommit
          ? timelineWrite : await api("GET", snapshotPath(commit), undefined, config.token, apiOptions);
        snapshot = snapshotFrom(commit, data);
      } catch (readError) {
        if (isAbortError(readError, controller.signal)) {
          // The shared timeline budget is spent; keep what was collected.
          truncatedByBudget = true;
          break;
        }
        gaps = true;
        continue;
      }
      if (!snapshot) {
        gaps = true;
        continue;
      }
      // Runner clocks can disagree even when commit dates are in order.
      // Keep observations in commit order and mark uncertain session coverage.
      if (snapshots.length) {
        const previous = parseTime(snapshots.at(-1).time);
        if (previous >= parsedSessionStart && parseTime(snapshot.time) < previous) gaps = true;
      }
      if (parseTime(snapshot.time) >= parsedSessionStart && timelineClockConflict(snapshot)) gaps = true;
      snapshots.push(snapshot);
    }
    const { events, truncated, reportedSnapshots } = peerTimelineEvents(
      snapshots,
      identity.holderId,
      parsedSessionStart
    );
    // A verified release needs a matching admission. If that admission
    // also appears before its start, clock skew may have hidden peers.
    const admissions = releaseCommit && sessionHolder && snapshots.filter((snapshot) =>
      snapshot.holders.some((holder) => sameTimelineAdmission(holder, sessionHolder)));
    const uncertainAdmission = admissions && (!admissions.length ||
      admissions.some((snapshot) => parseTime(snapshot.time) < parsedSessionStart));
    // Clock skew can put the opening behind the two earlier reads.
    const unobservedWindow = reportedSnapshots === 0 || uncertainAdmission ||
      (earlier.length > buffer.length && parseTime(snapshots[0]?.time) > parsedSessionStart);
    const partial =
      truncated || truncatedBySnapshots || truncatedByCommits || truncatedByBudget || gaps || !ordered || unobservedWindow;
    let prior = partial ? null : priorRunnerCleanup(snapshots, identity, sessionAcquiredAt, sessionHolder);
    // Spend at most the saved read, after the peer events are complete.
    // A missing earlier snapshot cannot change their status.
    const extra = commits[earlier[PEER_TIMELINE_BUFFER_SNAPSHOTS]];
    if (!partial && !prior && sessionHolder && releaseCommit && inWindow.includes(0) &&
        extra === commits[selected.length] && recentCommit(extra, commits, since) &&
        timelineCommitTime(extra) <= timelineCommitTime(selected[0]) &&
        !controller.signal.aborted && Date.now() < deadlineAt) {
      try {
        // The optional read cannot cause retries, redirects or a token refresh.
        const token = typeof config.token === "string" ? config.token : config.token?.getCachedToken?.();
        if (token) {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(PRIOR_CLEANUP_READ_LIMIT_MS)]);
          const { response, data } = await fetchApi("GET", snapshotPath(extra), undefined, token, {
            signal, redirect: "error"
          });
          const snapshot = response.ok && !signal.aborted && Date.now() < deadlineAt && snapshotFrom(extra, data);
          if (snapshot) prior = priorRunnerCleanup([snapshot, ...snapshots], identity, sessionAcquiredAt, sessionHolder);
        }
      } catch {
        // Earlier cleanup remains unknown.
      }
    }
    return {
      status: partial ? "partial" : "ok",
      windowFrom: sessionAcquiredAt,
      ...(prior ? { priorRunnerCleanup: prior } : {}),
      ...(partial ? { truncated: true } : {}),
      events
    };
  } catch (error) {
    return { status: "unavailable", reason: oneLine(error.message), events: [] };
  } finally {
    clearTimeout(timer);
  }
}

// Holder IDs, runner IDs, and reason codes come from state that peers write, so every
// summary that renders them must escape. Render each as an inline code span so it cannot
// inject markdown, and escape pipes because GFM splits cells on them even inside code
// spans. This is the only rendering helper for peer-written values.
function summaryCell(value) {
  return value
    ? `\`${oneLine(value).replace(/`/g, "'").replace(/\|/g, "\\|")}\``
    : "";
}

function appendPeerTimelineSummary(peerTimeline, holderId) {
  if (!peerTimeline || peerTimeline.status === "not-applicable") {
    return;
  }
  const count = Array.isArray(peerTimeline.events) ? peerTimeline.events.length : 0;
  const header =
    `### Peer lock activity for ${summaryCell(holderId)}\n\n` +
    `Status: ${peerTimeline.status}${peerTimeline.reason ? ` (${summaryCell(peerTimeline.reason)})` : ""}; ` +
    `window from ${summaryCell(peerTimeline.windowFrom || "unknown")}; ${count} event(s).` +
    `${peerTimeline.truncated ? " The window was truncated; see the peer-timeline output." : ""}\n`;
  const lines = [header];
  if (count > 0) {
    lines.push("| time | kind | holder | runner | detail |", "| --- | --- | --- | --- | --- |");
    for (const event of peerTimeline.events) {
      const detail =
        event.reservationState || event.incidentId
          ? [event.reservationState, event.incidentId, event.reason].filter(Boolean).join(" ")
          : event.reason || "";
      lines.push(
        `| ${summaryCell(event.time)} | ${summaryCell(event.kind)} | ${summaryCell(event.holderId)} | ` +
        `${summaryCell(event.runnerId)} | ${summaryCell(detail)} |`
      );
    }
  } else if (peerTimeline.status === "partial") {
    lines.push("The replay is incomplete. Peer activity is unknown.\n");
  } else if (peerTimeline.status !== "unavailable") {
    lines.push("No peer holder, reservation, or incident activity was observed in the window.\n");
  }
  if (peerTimeline.priorRunnerCleanup) {
    const evidence = priorCleanupText(peerTimeline.priorRunnerCleanup);
    console.log(evidence);
    lines.push("", evidence);
  }
  appendSummary(lines.join("\n"));
}

// The runner wait happens before this process starts, so no outcome path can measure it
// on its own. Publish it on every terminal summary under the same name as the output, and
// name it unmeasured rather than zero when it cannot be proven.
function runnerWaitText(runnerWaitMs) {
  return `runner-wait-ms=${runnerWaitMs === "" ? "unmeasured" : runnerWaitMs}.`;
}

// A caller that was admitted on its first poll never waited, so there is nothing to
// explain. A caller that waited reports the last observation that withheld the lock,
// using the same vocabulary the timeout path already uses.
function acquireSummary({ config, waitMs, attempts, runnerWaitMs, blocker }) {
  const line =
    `Acquired ${config.lockName} after ${waitMs} ms and ${attempts} attempts. ` +
    runnerWaitText(runnerWaitMs);
  return blocker
    ? `${line} ${observationText(config, blocker, attempts, waitMs)}`
    : line;
}

// Every peer-written value is rendered through summaryCell, because this text reaches an
// operator-facing evidence document. A stored runUrl is included: the state file is not
// revalidated on read, so a run link is escaped even though the action builds it from
// validated inputs.
function observationText(config, observation, attempts, waitMs) {
  const details = [`attempts=${attempts}`, `wait-ms=${waitMs}`];
  if (observation && observation.holderId) {
    details.push(`holder=${summaryCell(observation.holderId)}`);
    if (observation.holderRunUrl) {
      details.push(`holder-run=${summaryCell(observation.holderRunUrl)}`);
    }
    details.push(`queue-position=${observation.queuePosition}`);
    details.push(`reason=${summaryCell(observation.reason)}`);
  } else if (observation) {
    details.push(`holder=<none>`);
    details.push(`queue-position=${observation.queuePosition}`);
    if (observation.reason) {
      details.push(`reason=${summaryCell(observation.reason)}`);
    }
  }
  return `${config.lockName} wait state: ${details.join("; ")}.`;
}

async function cleanupAfterAcquireFailure(config, identity, reason, options = {}) {
  try {
    const result = await cleanupIdentity(config, identity, { ...options, requireJobBinding: true });
    const name = cleanupResultName(result);
    if (name === "noop") {
      console.log(`::notice::No build-lock cleanup needed after ${reason}.`);
    } else {
      console.log(`::notice::Build-lock cleanup after ${reason}: ${name}.`);
    }
  } catch (error) {
    console.log(`::warning::Unable to clean up build-lock state after ${reason}: ${oneLine(error.message)}.`);
  }
}

function installAcquireSignalCleanup(cancellation) {
  const handler = (signal) => {
    const exitCode = signal === "SIGINT" ? 130 : 143;
    cancellation.signalName = signal;
    cancellation.exitCode = exitCode;

    if (cancellation.cleanupAbortController) {
      cancellation.cleanupAbortController.abort(new Error(`Build lock cleanup interrupted by ${signal}`));
      process.exit(exitCode);
      return;
    }

    if (cancellation.requested) {
      return;
    }

    cancellation.requested = true;
    cancellation.abortController.abort(new Error(`Build lock acquire cancelled by ${signal}`));
    console.log(`::warning::Received ${signal}; stopping acquire before build-lock cleanup.`);
  };

  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  return () => {
    process.off("SIGINT", handler);
    process.off("SIGTERM", handler);
  };
}

function createPostCleanupRecorder(config, identity, cancellation) {
  let recorded = false;
  let savedHolder;
  return () => {
    if (!config.registerPostCleanup) return;
    // A retry can move from a backfill to a separate admission. Replace the
    // full proof in one line, including when a stored timestamp is malformed.
    const holder = JSON.stringify(cancellation.holderProof);
    if (holder !== savedHolder) {
      writeActionState("build_lock_holder", holder || "null");
      savedHolder = holder;
    }
    if (recorded) return;
    if (identity.jobId) writeActionState("build_lock_job_id", identity.jobId);
    writeActionState("build_lock_cleanup", "enabled");
    recorded = true;
  };
}

function cancellationApiOptions(cancellation) {
  return { signal: cancellation.abortController.signal };
}

function isCancellationError(error, cancellation) {
  return cancellation.requested || cancellation.abortController.signal.aborted;
}

function throwIfCancellation(cancellation) {
  if (!cancellation.requested) {
    return;
  }
  const error = new Error(`Build lock acquire cancelled by ${cancellation.signalName || "signal"}.`);
  error.cancelled = true;
  throw error;
}

async function runCancellationCleanup(config, identity, cancellation) {
  const cleanupBudgetMs = cancellation.signalName === "SIGTERM" ? 1500 : 5000;
  const cleanupAbortController = new AbortController();
  cancellation.cleanupAbortController = cleanupAbortController;
  const timeout = setTimeout(() => {
    cleanupAbortController.abort(new Error("Build lock cancellation cleanup timed out."));
  }, cleanupBudgetMs);
  const cleanupOptions = {
    holderProof: cancellation.holderProof,
    maxAttempts: 2,
    conflictDelayMs: 250,
    apiOptions: {
      maxAttempts: 1,
      baseDelayMs: 0,
      maxDelayMs: 0,
      // This cleanup has 1.5-5 seconds total; a server-directed wait must not
      // outlive it even if the attempt ceiling is ever widened.
      retryAfterMaxMs: 0,
      signal: cleanupAbortController.signal
    }
  };

  try {
    await cleanupAfterAcquireFailure(config, identity, `signal ${cancellation.signalName}`, cleanupOptions);
    await sleep(250, { signal: cleanupAbortController.signal });
    await cleanupAfterAcquireFailure(config, identity, `signal ${cancellation.signalName} second pass`, cleanupOptions);
  } catch (error) {
    console.log(`::warning::Build-lock cancellation cleanup stopped: ${oneLine(error.message)}.`);
  } finally {
    clearTimeout(timeout);
    cancellation.cleanupAbortController = null;
  }
}

// The published queue position is where this caller stood in the organization FIFO, and
// 0 when it was never observed there. An admitted caller reports where it waited, which
// is the informative number. Every other outcome reports its last observed poll, so the
// output and the job summary never disagree.
function queuePositionAt(observation) {
  return observation ? observation.queuePosition : 0;
}

function writeAcquireOutputs({
  acquired,
  lockName,
  holderId,
  stateSha = "",
  waitMs,
  runnerWaitMs = "",
  queuePosition = queuePositionAt(null),
  attempts,
  staleRecovered = false,
  quarantineRecovered = false,
  admissionResult = acquired ? "acquired" : "timeout",
  incidentId = "",
  resourceHealth = "healthy",
  resourceReason = ""
}) {
  writeOutput("acquired", acquired ? "true" : "false");
  writeOutput("lock-name", lockName);
  writeOutput("holder-id", holderId);
  writeOutput("state-sha", stateSha);
  writeOutput("wait-ms", String(waitMs));
  writeOutput("runner-wait-ms", runnerWaitMs);
  writeOutput("queue-position", String(queuePosition));
  writeOutput("attempts", String(attempts));
  writeOutput("stale-recovered", String(staleRecovered));
  writeOutput("quarantine-recovered", String(quarantineRecovered));
  writeOutput("admission-result", admissionResult);
  writeOutput("incident-id", incidentId);
  writeOutput("resource-health", resourceHealth);
  writeOutput("resource-reason", resourceReason);
}

function writeReapOutputs({ reaped, stateSha = "" }) {
  writeOutput("reaped", String(reaped));
  writeOutput("state-sha", stateSha);
}

function activeIncidentAdmissionMessage(lockName, incident, options = {}) {
  const context =
    `Global account incident ${oneLine(incident.incidentId)} blocks new ${oneLine(lockName)} admission. ` +
      `Confirmed reason ${oneLine(incident.reason)} was reported by repository ${oneLine(incident.repository)}, ` +
      `workflow ${oneLine(incident.workflow)}, job ${oneLine(incident.job)}, run attempt ${oneLine(incident.runAttempt)}, ` +
      `runner ${oneLine(incident.runnerId)}, at ${oneLine(incident.reportedAt)}; source run ${oneLine(incident.runUrl)}. ` +
      `This is a fail-closed denial: do not start licensed work or edit lock state manually. `;
  if (options.cleanupFailed) {
    return oneLine(
      context +
        `Exact build-lock cleanup could not be confirmed (${oneLine(options.cleanupError)}). ` +
        `First, use supported release, post-action, or fallback cleanup to remove caller ` +
        `${oneLine(options.holderId)} from both holders and queue, and confirm that removal with a fresh ` +
        `lock-state read. After caller removal is confirmed, reconcile every Unity Portal activation. ` +
        `Then dispatch Recover build lock (.github/workflows/recover-build-lock.yml) with operation=recover-incident, ` +
        `incident-id=${oneLine(incident.incidentId)}, and portal-cleanup-confirmed=true. ` +
        `Only then rerun the consumer.`
    );
  }
  return oneLine(
    context +
      `After reconciling every Unity Portal activation, dispatch Recover build lock ` +
      `(.github/workflows/recover-build-lock.yml) with ` +
      `operation=recover-incident, incident-id=${oneLine(incident.incidentId)}, and ` +
      `portal-cleanup-confirmed=true; then rerun the consumer.`
  );
}

// A new job on the same runner can arrive long before the next scheduled
// scan. Only the central reaper can check whether the older job finished.
// Send one hint inside the normal poll delay. A lost reply must not cause a
// retry or change admission. No runner, job or repository data is sent.
async function requestRunnerReap(config, pollEndsAt, cancellation) {
  const now = Date.now();
  const deadlineAt = Math.min(pollEndsAt, now + REAP_REQUEST_LIMIT_MS);
  if (now >= deadlineAt) {
    return;
  }
  throwIfCancellation(cancellation);
  const signal = AbortSignal.any([
    cancellation.abortController.signal, AbortSignal.timeout(deadlineAt - now)
  ]);
  let accepted = false;
  try {
    // A cancelled refresh here could consume the first cancellation cleanup pass.
    // Use the current writer token without starting or joining a refresh.
    const token = typeof config.token === "string" ? config.token : config.token?.getCachedToken?.();
    if (token && !signal.aborted && Date.now() < deadlineAt) {
      const { response } = await fetchApi(
        "POST", `/repos/${LOCK_REPOSITORY}/dispatches`,
        { event_type: "build-lock-runner-blocked" }, token, { signal, redirect: "error" }
      );
      accepted = response.status === 204;
    }
  } catch {
    // A request failure or timeout leaves the scheduled path in charge.
  }
  throwIfCancellation(cancellation);
  console.log(accepted
    ? "GitHub accepted an early reaper request for a busy runner. Waiting for lock state."
    : "::warning::Early reaper request unconfirmed. Waiting for normal lock reconciliation.");
}

async function acquire(config) {
  validateLockName(config.lockName);
  const identity = currentIdentity(config);
  const cancellation = {
    requested: false,
    signalName: "",
    exitCode: 0,
    abortController: new AbortController(),
    cleanupAbortController: null
  };
  const apiOptions = cancellationApiOptions(cancellation);
  const removeSignalCleanup = installAcquireSignalCleanup(cancellation);
  const recordPostCleanupNeeded = createPostCleanupRecorder(config, identity, cancellation);

  try {
    let lockConfig = null;
    // Two clocks, both published. `started` is the first thing this routine does, so
    // wait-ms covers every moment from there to the outcome, on every path. The wait
    // budget gets its own origin after the setup reads below, so timeout-minutes still
    // bounds the organization FIFO wait and not the setup.
    const started = Date.now();
    let attempts = 0;
    const staleRecovered = false;
    let quarantineRecovered = false;
    let lastObservation = null;
    let lastBlocker = null;
    let requestedRunnerReap = false;
    let authFailureSince = null;
    let lastPrHeadCheckAt = 0;
    let lockStateMayNeedCleanup = false;
    let preActivationReservation = null;

    const currentJob = await resolveCurrentJob(identity, config.githubToken, {
      apiOptions, checkRunId: config.checkRunId
    });
    const runnerWaitMs = currentJob.runnerWaitMs;
    if (currentJob.jobId) {
      identity.jobId = currentJob.jobId;
      console.log(`Recorded exact Actions job ID ${identity.jobId} for central stale-state verification.`);
    }
    console.log(
      `GitHub runner wait before this step: ${runnerWaitMs === "" ? "unmeasured" : `${runnerWaitMs} ms`}. ` +
        "The organization FIFO wait is reported as wait-ms."
    );

    const cleanupBeforeActivation = async (reason, options = {}) => {
      const result = await cleanupIdentity(config, identity, {
        requireJobBinding: true,
        holderProof: cancellation.holderProof,
        maxAttempts: 3,
        conflictDelayMs: 500,
        queueOnly: options.queueOnly === true,
        preActivationCleanup: cancellation.holderProof?.fresh === true,
        preActivationReservation,
        resourceSafe: false,
        releaseCooldownSeconds: lockConfig?.releaseCooldownSeconds ?? DEFAULT_RELEASE_COOLDOWN_SECONDS,
        reason,
        apiOptions: { signal: apiOptions.signal }
      });
      console.log(`::notice::Build-lock cleanup before activation: ${cleanupResultName(result)}.`);
      return result;
    };

    const rejectForActiveIncident = async (state, observedStateSha) => {
      const incident = state.activeIncident;
      let message = activeIncidentAdmissionMessage(config.lockName, incident);
      let cleanup = lockStateMayNeedCleanup || state.queue.some((entry) => entry.holderId === identity.holderId);
      try {
        assertAcquireJobBindings(state, identity);
      } catch (error) {
        // Report the incident even when this caller cannot claim the entry.
        cleanup = false;
        message += " " + oneLine(error.message);
      }
      let cleanupResult = null;
      if (cleanup) {
        try {
          cleanupResult = await cleanupBeforeActivation("global account incident blocked admission", {
            queueOnly: !cancellation.holderProof?.fresh
          });
        } catch (cleanupError) {
          const waitMs = Date.now() - started;
          writeAcquireOutputs({
            acquired: false,
            lockName: config.lockName,
            holderId: identity.holderId,
            waitMs,
            runnerWaitMs,
            queuePosition: queuePositionAt(lastObservation),
            attempts,
            admissionResult: "account-blocked-cleanup-failed",
            incidentId: incident.incidentId,
            resourceHealth: "blocked",
            resourceReason: incident.reason
          });
          throw new Error(activeIncidentAdmissionMessage(config.lockName, incident, {
            cleanupFailed: true,
            cleanupError: cleanupError.message,
            holderId: identity.holderId
          }), { cause: cleanupError });
        }
      }
      const waitMs = Date.now() - started;
      writeAcquireOutputs({
        acquired: false,
        lockName: config.lockName,
        holderId: identity.holderId,
        stateSha: cleanupResult?.sha || observedStateSha || "",
        waitMs,
        runnerWaitMs,
        queuePosition: queuePositionAt(lastObservation),
        attempts,
        admissionResult: "account-blocked",
        incidentId: incident.incidentId,
        resourceHealth: "blocked",
        resourceReason: incident.reason
      });
      appendSummary(`${runnerWaitText(runnerWaitMs)} ${message}`);
      throw new Error(message);
    };

    const hasPrScope = ["pull_request", "pull_request_target"].includes(
      String(process.env.GITHUB_EVENT_NAME || "").trim()
    ) || Boolean(config.pullRequestNumber || config.expectedHeadSha);
    const revalidatePrHead = async ({ force = false, cleanup = false } = {}) => {
      if (!hasPrScope) {
        return;
      }
      const now = Date.now();
      if (!force && lastPrHeadCheckAt && now - lastPrHeadCheckAt < DEFAULT_PR_HEAD_TTL_MS) {
        return;
      }

      let result;
      try {
        result = await requireCurrentPrHead({
          env: {
            ...process.env,
            "INPUT_GITHUB-TOKEN": config.githubToken || "",
            "INPUT_PULL-REQUEST-NUMBER": config.pullRequestNumber || "",
            "INPUT_EXPECTED-HEAD-SHA": config.expectedHeadSha || ""
          },
          // Acquire revalidates on its own wait loop with its own budgeted
          // bookkeeping, so it keeps the shorter PR-read budget the standalone
          // guard used before #349 instead of inheriting the wider action
          // default. A transient outage here fails admission closed, and a
          // rerun rejoins the queue; a long stall at this checkpoint would
          // delay admission past the caller's own wait budget.
          timeoutMs: 30_000,
          signal: apiOptions.signal,
          writeOutputs: false,
          throwOnStale: false,
          log: () => {}
        });
        throwIfCancellation(cancellation);
        lastPrHeadCheckAt = Date.now();
      } catch (error) {
        if (isCancellationError(error, cancellation)) {
          throw error;
        }
        let cleanupResult = null;
        if (cleanup && lockStateMayNeedCleanup) {
          try {
            cleanupResult = await cleanupBeforeActivation(
              "pull request identity became unverifiable before activation"
            );
            throwIfCancellation(cancellation);
          } catch (cleanupError) {
            if (isCancellationError(cleanupError, cancellation)) {
              throw cleanupError;
            }
            const waitMs = Date.now() - started;
            writeAcquireOutputs({
              acquired: false,
              lockName: config.lockName,
              holderId: identity.holderId,
              waitMs,
              runnerWaitMs,
              queuePosition: queuePositionAt(lastObservation),
              attempts,
              staleRecovered,
              quarantineRecovered,
              admissionResult: "pr-head-cleanup-failed"
            });
            const message =
              `Pull request head validation failed (${oneLine(error.message)}), and exact pre-activation ` +
              `build-lock cleanup could not be confirmed (${oneLine(cleanupError.message)}).`;
            appendSummary(`${runnerWaitText(runnerWaitMs)} ${message}`);
            throw new Error(message, { cause: cleanupError });
          }
        }
        const waitMs = Date.now() - started;
        writeAcquireOutputs({
          acquired: false,
          lockName: config.lockName,
          holderId: identity.holderId,
          waitMs,
          runnerWaitMs,
          queuePosition: queuePositionAt(lastObservation),
          attempts,
          staleRecovered,
          quarantineRecovered,
          stateSha: cleanupResult?.sha || "",
          admissionResult: "pr-head-check-failed"
        });
        const message = `Pull request head validation failed before ${config.lockName} admission: ${oneLine(error.message)}.`;
        appendSummary(`${runnerWaitText(runnerWaitMs)} ${message}`);
        const terminalError = new Error(message, { cause: error });
        terminalError.prHeadValidationFailed = true;
        throw terminalError;
      }

      if (result.isCurrent) {
        return;
      }

      let cleanupResult = null;
      if (cleanup && lockStateMayNeedCleanup) {
        try {
          cleanupResult = await cleanupBeforeActivation("pull request superseded before activation");
          throwIfCancellation(cancellation);
        } catch (cleanupError) {
          if (isCancellationError(cleanupError, cancellation)) {
            throw cleanupError;
          }
          const waitMs = Date.now() - started;
          writeAcquireOutputs({
            acquired: false,
            lockName: config.lockName,
            holderId: identity.holderId,
            waitMs,
            runnerWaitMs,
            queuePosition: queuePositionAt(lastObservation),
            attempts,
            staleRecovered,
            quarantineRecovered,
            admissionResult: "pr-head-cleanup-failed"
          });
          const message =
            `Pull request ${config.pullRequestNumber} was superseded, and exact pre-activation build-lock ` +
            `cleanup could not be confirmed (${oneLine(cleanupError.message)}).`;
          appendSummary(`${runnerWaitText(runnerWaitMs)} ${message}`);
          throw new Error(message, { cause: cleanupError });
        }
      }
      const waitMs = Date.now() - started;
      writeAcquireOutputs({
        acquired: false,
        lockName: config.lockName,
        holderId: identity.holderId,
        waitMs,
        runnerWaitMs,
        queuePosition: queuePositionAt(lastObservation),
        attempts,
        staleRecovered,
        quarantineRecovered,
        stateSha: cleanupResult?.sha || "",
        admissionResult: "superseded"
      });
      const message =
        `Stale pull request run for ${config.expectedHeadSha}; pull request #${config.pullRequestNumber} ` +
        `now points to ${result.currentHeadSha}`;
      appendSummary(`${runnerWaitText(runnerWaitMs)} ${message}. No licensed work was admitted.`);
      throw new Error(message);
    };

    await revalidatePrHead({ force: true });
    lockConfig = await readLockConfig(config, { apiOptions });
    assertAcquireConfigRequirements(config, lockConfig);
    await ensureStateBranch(config, { apiOptions });
    let lockConfigReadAt = Date.now();
    // The wait budget starts here, so timeout-minutes bounds the organization FIFO wait
    // and not the setup reads above.
    const deadline = lockConfigReadAt + config.timeoutMinutes * 60 * 1000;

    console.log(`::group::Acquire build lock ${config.lockName}`);
    console.log(`Lock repository: ${config.lockRepository}`);
    console.log(`Holder: ${identity.holderId}`);
    console.log(`Max concurrent holders: ${lockConfig.maxHolders}`);

    while (Date.now() < deadline) {
      throwIfCancellation(cancellation);
      attempts++;
      try {
        await revalidatePrHead({ cleanup: true });
        // Re-read the parallelism config on a TTL so long waits pick up limit changes
        // without adding a contents read to every poll.
        const configTtlMs = integerEnvironment("BUILD_LOCK_CONFIG_TTL_MS", DEFAULT_CONFIG_TTL_MS);
        if (Date.now() - lockConfigReadAt >= configTtlMs) {
          const refreshed = await readLockConfig(config, { apiOptions });
          assertAcquireConfigRequirements(config, refreshed);
          if (refreshed.maxHolders !== lockConfig.maxHolders) {
            console.log(`Max concurrent holders changed from ${lockConfig.maxHolders} to ${refreshed.maxHolders}.`);
          }
          if (refreshed.runnerSerialization !== lockConfig.runnerSerialization) {
            console.log(
              `Runner serialization changed from ${lockConfig.runnerSerialization} to ${refreshed.runnerSerialization}.`
            );
          }
          if (refreshed.resourceLifecycle !== lockConfig.resourceLifecycle) {
            console.log(`Resource lifecycle changed from ${lockConfig.resourceLifecycle} to ${refreshed.resourceLifecycle}.`);
          }
          lockConfig = refreshed;
          lockConfigReadAt = Date.now();
        }
        const { state, sha } = await readState(config, { apiOptions });
        const observedSchemaVersion = state.schemaVersion;
        authFailureSince = null;
        throwIfCancellation(cancellation);
        const runnerSerialization = lockConfig.runnerSerialization || state.schemaVersion >= 3;
        if (runnerSerialization && !identity.runnerId) {
          throw new Error(
            "runner-id is required after runner serialization is activated; pass the same physical runner identity to acquire and release."
          );
        }
        let changed = false;
        if (lockConfig.runnerSerialization && state.schemaVersion < 3) {
          if (state.holders.length || state.queue.length) {
            throw new Error(
              "Cannot activate runner serialization while schema 2 has holders or queued requests; drain the lock before enabling it."
            );
          }
          state.schemaVersion = 3;
          changed = true;
        }
        if (lockConfig.resourceLifecycle && state.schemaVersion < 4) {
          if (observedSchemaVersion !== 3 || state.holders.length || state.queue.length) {
            throw new Error(
              "Cannot activate resource lifecycle until the lock is drained on schema 3; drain or complete migration before enabling it."
            );
          }
          state.schemaVersion = 4;
          state.reservations = [];
          changed = true;
        }
        if (lockConfig.accountHealth && state.schemaVersion < 5) {
          if (
            observedSchemaVersion !== 4 ||
            state.holders.length ||
            state.queue.length ||
            state.reservations.length
          ) {
            throw new Error(
              "Cannot activate account health until schema 4 holders, queue entries, and reservations are fully drained."
            );
          }
          state.schemaVersion = 5;
          state.activeIncident = null;
          changed = true;
        }
        const resourceLifecycle = state.schemaVersion >= 4;
        if (state.activeIncident) await rejectForActiveIncident(state, sha);
        assertAcquireJobBindings(state, identity);
        const expiredCooldowns = pruneExpiredCooldowns(state);
        if (expiredCooldowns.length) {
          changed = true;
          for (const reservation of expiredCooldowns) {
            console.log(`Expired cooldown reservation ${reservation.reservationId} for runner ${reservation.runnerId}.`);
          }
        }
        // Consumer credentials are deliberately unable to inspect Actions state in
        // other repositories. Only the central reaper may decide that a holder or
        // queue entry is stale. Until it does, acquire treats every observed entry as
        // live and therefore fails closed if the reaper is unavailable.
        const staleness = new Map(
          state.holders.map((holder) => [
            holder.holderId,
            { stale: false, reason: "awaiting central reaper; consumer status reads are disabled" }
          ])
        );
        const myHolder = state.holders.find((holder) => holder.holderId === identity.holderId);
        if (myHolder) {
          if (identityIsNewerOrThrow(myHolder, identity, "Holder", state.schemaVersion)) {
            throw new Error(
              `Holder ${identity.holderId} belongs to an earlier run attempt; ` +
                "the central reaper must reconcile it before a rerun can acquire."
            );
          }
          if (!myHolder.acquiredAt) {
            throw new Error(`Holder ${identity.holderId} has a missing admission time.`);
          }
          const backfillHolderJobId = Boolean(identity.jobId && !myHolder.jobId);
          if (!matchesAcquireHolder(myHolder, identity, state.schemaVersion, cancellation.holderProof)) {
            // An older holder may need a job ID. It is never a fresh admission
            // just because an earlier write had an uncertain result.
            cancellation.holderProof = {
              schemaVersion: state.schemaVersion, acquiredAt: myHolder.acquiredAt, jobId: identity.jobId || "", fresh: false
            };
            preActivationReservation = null;
          }
          lockStateMayNeedCleanup = true;
          await revalidatePrHead({ force: true, cleanup: true });
          throwIfCancellation(cancellation);
          recordPostCleanupNeeded();
          let acquiredStateSha = sha || "";
          if (backfillHolderJobId) {
            myHolder.jobId = identity.jobId;
            const write = await writeState(config, sha, state, `Backfill exact job for ${config.lockName}`, { apiOptions });
            throwIfCancellation(cancellation);
            if (write.conflict) {
              await sleep(boundedRetryDelayMs(jitter(1000), deadline), { signal: apiOptions.signal });
              continue;
            }
            const verified = await readState(config, { apiOptions });
            throwIfCancellation(cancellation);
            if (verified.state.activeIncident) await rejectForActiveIncident(verified.state, verified.sha);
            const verifiedHolder = verified.state.holders.find(
              (holder) => holder.holderId === identity.holderId
            );
            if (!matchesAcquireHolder(verifiedHolder, identity, verified.state.schemaVersion, cancellation.holderProof)) {
              await sleep(boundedRetryDelayMs(jitter(1000), deadline), { signal: apiOptions.signal });
              continue;
            }
            assertAcquireJobBindings(verified.state, identity);
            acquiredStateSha = verified.sha || write.sha;
            console.log(`Backfilled exact Actions job ID ${identity.jobId} into the existing holder.`);
          }
          const waitMs = Date.now() - started;
          // This identity is a holder, so it has no queue position. Reporting the
          // findIndex result of a holder would print a position for an entity that
          // is not queued.
          console.log(
            `Attempt ${attempts}: already holds ${config.lockName} not-queued ` +
              `reason=${staleness.get(identity.holderId).reason}`
          );
          writeAcquireOutputs({
            acquired: true,
            lockName: config.lockName,
            holderId: identity.holderId,
            stateSha: acquiredStateSha,
            waitMs,
            runnerWaitMs,
            queuePosition: queuePositionAt(lastBlocker),
            attempts,
            staleRecovered,
            quarantineRecovered
          });
          appendSummary(acquireSummary({ config, waitMs, attempts, runnerWaitMs, blocker: lastBlocker }));
          console.log(`Already holds ${config.lockName}; treating acquire as successful.`);
          console.log("::endgroup::");
          return;
        }

        cancellation.holderProof = undefined;
        preActivationReservation = null;
        const dedupedQueue = dedupeQueueEntries(state.queue, state.schemaVersion, config.lockName);
        state.queue = [];
        for (const entry of dedupedQueue) {
          if (entry.holderId === identity.holderId) {
            // assertAcquireJobBindings has checked every copy and rejected stale callers.
            const attemptAdvanced = entry.runAttempt !== identity.runAttempt;
            const refreshedEntry = {
              ...identity,
              queuedAt: attemptAdvanced ? identity.queuedAt : entry.queuedAt
            };
            if (
              entry.runnerId !== refreshedEntry.runnerId ||
              entry.runAttempt !== refreshedEntry.runAttempt ||
              String(entry.jobId || "") !== String(refreshedEntry.jobId || "")
            ) {
              changed = true;
            }
            state.queue.push(refreshedEntry);
          } else {
            state.queue.push(entry);
          }
        }

        if (!state.queue.some((entry) => entry.holderId === identity.holderId)) {
          state.queue.push(identity);
          changed = true;
        } else {
          lockStateMayNeedCleanup = true;
          recordPostCleanupNeeded();
        }

        const freshHolders = state.holders;

        const reservations = resourceLifecycle ? state.reservations : [];
        const reservationDetails = reservations.map((reservation) => {
          const availability = reservation.availableAt ? ` available-at=${reservation.availableAt}` : "";
          return `${reservation.reservationId}:${reservation.state}:runner=${reservation.runnerId}${availability}`;
        }).join(",");
        const position = queuePosition(state, identity.holderId);
        if (state.holders.length) {
          const holderIds = state.holders.map((holder) => holder.holderId).join(",");
          const holderRuns = state.holders.map((holder) => holder.runUrl).join(",");
          const holderReasons = state.holders.map((holder) => staleness.get(holder.holderId).reason).join(",");
          const reasons = reservationDetails
            ? `${holderReasons}; capacity reserved by ${reservationDetails}`
            : holderReasons;
          lastObservation = {
            holderId: holderIds,
            holderRunUrl: holderRuns,
            queuePosition: position,
            reason: reasons
          };
          console.log(
            `Attempt ${attempts}: holders=${freshHolders.length}/${lockConfig.maxHolders} holder=${holderIds} ` +
              `run=${holderRuns} reservations=${reservationDetails || "<none>"} ` +
              `queue-position=${position} reason=${reasons}`
          );
        } else if (reservations.length) {
          lastObservation = {
            holderId: "",
            holderRunUrl: "",
            queuePosition: position,
            reason: `capacity reserved by ${reservationDetails}`
          };
          console.log(
            `Attempt ${attempts}: holders=0/${lockConfig.maxHolders} reservations=${reservationDetails} ` +
              `queue-position=${position}`
          );
        } else {
          lastObservation = {
            holderId: "",
            holderRunUrl: "",
            queuePosition: position,
            reason: "lock is free"
          };
          console.log(
            `Attempt ${attempts}: lock is free queue-position=${position} max-holders=${lockConfig.maxHolders}`
          );
        }

        // Slot admission: after ignoring stale holders, the first `freeSlots` queue
        // entries may each take a slot. Every waiter only ever admits itself; the CAS
        // write plus the verification read keep concurrent admissions consistent.
        const matchingQuarantine = reservations.find(
          (reservation) => reservation.state === "quarantine" && reservation.runnerId === identity.runnerId
        );
        const firstForRunner = state.queue.find((entry) => entry.runnerId === identity.runnerId);
        const freeSlots = lockConfig.maxHolders - freshHolders.length - reservations.length;
        // A quarantine belongs to the physical runner, not one logical job. The first
        // queued job on that runner may swap it for a holder, but never while a reviewed
        // maxHolders reduction has left the state over capacity.
        const canRecoverQuarantine = Boolean(
          matchingQuarantine &&
          firstForRunner &&
          firstForRunner.holderId === identity.holderId &&
          freeSlots >= 0
        );
        const occupiedCapacity = [...freshHolders, ...reservations.map((reservation) => ({ runnerId: reservation.runnerId }))];
        const eligibleEntries = runnerSerialization
          ? selectEligibleQueueEntries(occupiedCapacity, state.queue, freeSlots)
          : state.queue.slice(0, Math.max(0, freeSlots));
        const eligible = canRecoverQuarantine || eligibleEntries.some((entry) => entry.holderId === identity.holderId);
        if ((freeSlots > 0 || canRecoverQuarantine) && eligible) {
          await revalidatePrHead({ force: true, cleanup: true });
          const admissionReservation = canRecoverQuarantine ? structuredClone(matchingQuarantine) : null;
          if (canRecoverQuarantine) {
            console.log(
              `Recovering quarantine ${matchingQuarantine.reservationId} on original runner ${identity.runnerId}.`
            );
            state.reservations = state.reservations.filter(
              (reservation) => reservation.reservationId !== matchingQuarantine.reservationId
            );
          }
          const proposal = holderFromIdentity(identity, config.leaseMinutes);
          state.holders = [...freshHolders, proposal];
          state.queue = state.queue.filter((entry) => entry.holderId !== identity.holderId);
          changed = true;

          throwIfCancellation(cancellation);
          cancellation.holderProof = {
            schemaVersion: state.schemaVersion, acquiredAt: proposal.acquiredAt, jobId: identity.jobId || "", fresh: true
          };
          preActivationReservation = admissionReservation;
          recordPostCleanupNeeded();
          const write = await writeState(config, sha, state, `Acquire ${config.lockName}`, { apiOptions });
          if (write.conflict) {
            if (write.ambiguous) {
              lockStateMayNeedCleanup = true;
              if (canRecoverQuarantine) {
                quarantineRecovered = true;
              }
            } else {
              cancellation.holderProof = undefined;
              preActivationReservation = null;
              recordPostCleanupNeeded();
            }
            await sleep(boundedRetryDelayMs(jitter(1000), deadline), { signal: apiOptions.signal });
            continue;
          }
          if (canRecoverQuarantine) {
            quarantineRecovered = true;
          }
          lockStateMayNeedCleanup = true;
          throwIfCancellation(cancellation);
          const verified = await readState(config, { apiOptions });
          throwIfCancellation(cancellation);
          if (verified.state.activeIncident) await rejectForActiveIncident(verified.state, verified.sha);
          const verifiedHolder = verified.state.holders.find((holder) => holder.holderId === identity.holderId);
          if (!matchesAcquireHolder(verifiedHolder, identity, verified.state.schemaVersion, cancellation.holderProof)) {
            await sleep(boundedRetryDelayMs(jitter(1000), deadline), { signal: apiOptions.signal });
            continue;
          }
          assertAcquireJobBindings(verified.state, identity);
          await revalidatePrHead({ force: true, cleanup: true });
          throwIfCancellation(cancellation);
          const waitMs = Date.now() - started;
          writeAcquireOutputs({
            acquired: true,
            lockName: config.lockName,
            holderId: identity.holderId,
            stateSha: write.sha,
            waitMs,
            runnerWaitMs,
            queuePosition: queuePositionAt(lastBlocker),
            attempts,
            staleRecovered,
            quarantineRecovered
          });
          appendSummary(acquireSummary({ config, waitMs, attempts, runnerWaitMs, blocker: lastBlocker }));
          console.log(`Acquired ${config.lockName}.`);
          console.log("::endgroup::");
          return;
        }

        // Reaching here means the caller was not admitted, so it is still waiting in the
        // organization FIFO. This observation is the wait it is living through, and it is
        // the last one on any path that ends without an admission. An admitted caller
        // therefore reports the position and the blocker that ended its wait, which is the
        // same value the queue-position output publishes.
        lastBlocker = lastObservation;

        if (changed) {
          throwIfCancellation(cancellation);
          const write = await writeState(config, sha, state, `Queue for ${config.lockName}`, { apiOptions });
          if (write.conflict) {
            if (write.ambiguous) {
              lockStateMayNeedCleanup = true;
              recordPostCleanupNeeded();
            }
            await sleep(boundedRetryDelayMs(jitter(1000), deadline), { signal: apiOptions.signal });
            continue;
          }
          lockStateMayNeedCleanup = true;
          recordPostCleanupNeeded();
        }

        const pollNow = Date.now();
        const pollDelayMs = acquirePollDelayMs(config.pollSeconds * 1000, reservations, pollNow);
        let delay = boundedRetryDelayMs(pollDelayMs, deadline, pollNow);
        if (!requestedRunnerReap && runnerSerialization && config.lockRepository === LOCK_REPOSITORY &&
            freshHolders.some((holder) => holder.runnerId === identity.runnerId)) {
          requestedRunnerReap = true;
          const pollEndsAt = pollNow + delay;
          await requestRunnerReap(config, pollEndsAt, cancellation);
          delay = boundedRetryDelayMs(delay, pollEndsAt);
        }
        await sleep(delay, { signal: apiOptions.signal });
      } catch (error) {
        if (isCancellationError(error, cancellation)) {
          throw error;
        }
        // A transient 401 that survived api()'s own retries usually means a longer GitHub
        // auth incident (see issue #12; the same token had just authenticated successfully).
        // The whole point of this loop is to wait, so keep polling under a bounded grace
        // window instead of failing the build; genuinely bad credentials still fail once
        // the grace window is exhausted.
        if (error.status === 401) {
          const authGraceMs = integerEnvironment("BUILD_LOCK_AUTH_GRACE_MS", DEFAULT_AUTH_GRACE_MS);
          const now = Date.now();
          if (authFailureSince === null) {
            authFailureSince = now;
          }
          const authFailureMs = now - authFailureSince;
          if (authFailureMs < authGraceMs && now < deadline) {
            console.log(
              `::warning::Lock-state access for ${config.lockName} failed with HTTP 401 ` +
                `(${oneLine(error.message)}); treating it as transient and continuing to wait ` +
                `(${Math.max(0, authGraceMs - authFailureMs)} ms of auth grace remaining). ` +
                `Verify build-lock credential permissions if this persists.`
            );
            const authDeadline = Math.min(deadline, authFailureSince + authGraceMs);
            await sleep(
              boundedRetryDelayMs(jitter(config.pollSeconds * 1000), authDeadline, now),
              { signal: apiOptions.signal }
            );
            continue;
          }
        }
        throw error;
      }
    }

    const waitMs = Date.now() - started;
    const details = observationText(config, lastObservation, attempts, waitMs);
    writeAcquireOutputs({
      acquired: false,
      lockName: config.lockName,
      holderId: identity.holderId,
      waitMs,
      runnerWaitMs,
      queuePosition: queuePositionAt(lastObservation),
      attempts,
      staleRecovered,
      quarantineRecovered
    });
    appendSummary(`Timed out waiting for ${config.lockName}. ${runnerWaitText(runnerWaitMs)} ${details}`);
    await cleanupAfterAcquireFailure(config, identity, "timeout", {
      holderProof: cancellation.holderProof,
      maxAttempts: 3,
      conflictDelayMs: 500,
      apiOptions: { signal: apiOptions.signal }
    });
    throw new Error(`Timed out waiting for build lock ${config.lockName}. ${details}`);
  } catch (error) {
    if (isCancellationError(error, cancellation)) {
      await runCancellationCleanup(config, identity, cancellation);
      process.exit(cancellation.exitCode || 143);
    }
    throw error;
  } finally {
    removeSignalCleanup();
  }
}

// The lock-state write is the last thing a release does, and it is pure
// bookkeeping: the licensed resource has already been returned. Bound it by wall
// clock so a transient GitHub outage that outlasts a handful of backoffs cannot red
// an otherwise successful consumer matrix. `0` restores the attempt-bounded budget.
//
// The budget is split, never shared, because every call here degrades on failure
// and a shared deadline lets whichever runs first consume the others' budget. The
// preparatory calls need a share at all because an outage broad enough to matter
// hits them first, and the lock-config read needs its own share within that: left
// with nothing it silently falls back to default lock configuration, which applies
// the default release cooldown to freed capacity instead of the configured one.
// Every deadline is absolute, so a phase that finishes early hands its remainder
// forward, and all of them end no later than the one deadline the caller set.
function releaseRetryApiOptions(config, now = Date.now()) {
  const seconds = Number.isInteger(config.releaseRetryDeadlineSeconds)
    ? config.releaseRetryDeadlineSeconds
    : DEFAULT_RELEASE_RETRY_DEADLINE_SECONDS;
  if (seconds <= 0) {
    return { seconds, stateBranch: undefined, lockConfig: undefined, cleanup: undefined };
  }
  const totalMs = seconds * 1000;
  // Computed in milliseconds and kept strictly inside the total so the smallest
  // legal deadline still leaves the lock-state write the larger share.
  const preparationMs = Math.max(
    1,
    Math.min(Math.round(totalMs * RELEASE_PREPARATION_BUDGET_SHARE), totalMs - 1)
  );
  const stateBranchMs = Math.max(1, Math.round(preparationMs / 2));
  // Pair every deadline with an abort signal. A deadline consulted only between
  // attempts is not a wall-clock bound: one connection that stalls inside fetch
  // would outlast the whole budget and take the step's timeout with it, losing the
  // typed outputs this change exists to produce. The reaper already works this way.
  return {
    seconds,
    stateBranch: { deadlineAt: now + stateBranchMs, signal: AbortSignal.timeout(stateBranchMs) },
    lockConfig: { deadlineAt: now + preparationMs, signal: AbortSignal.timeout(preparationMs) },
    cleanup: { deadlineAt: now + totalMs, signal: AbortSignal.timeout(totalMs) }
  };
}

// A release whose record cannot be confirmed after confirmed cleanup is not a lock
// in an unknown state: the licensed resource was returned, and only the bookkeeping
// is in doubt. Report it under its own stable code so one line tells an operator the
// resource is safe. Restricted to an exhausted API budget: a mutation that GitHub
// may have applied without acknowledging is covered by the conditional wording of
// the failure text, which never asserts that a stale holder entry exists.
// Compare-and-swap exhaustion is excluded because it means the opposite - reads and
// writes reached the file but lost a contention race, so another writer is actively
// changing state and no claim about this run's record is warranted.
function isUnrecordedReleaseError(error) {
  return (
    Boolean(error) &&
    (error.code === "GITHUB_API_RETRY_EXHAUSTED" ||
      error.code === "LOCK_STATE_UNVERIFIED" ||
      // A phase deadline that fires mid-request aborts it. Same meaning as an
      // exhausted budget: the file was not reached inside the time allowed.
      error.name === "TimeoutError")
  );
}

async function release(config) {
  validateLockName(config.lockName);
  const identity = currentIdentity(config);
  if (config.targetHolderId) {
    const targetHolderId = String(config.targetHolderId).trim();
    const expectedPrefix = `${identity.repository}:${identity.runId}:`;
    const targetSuffix = targetHolderId.slice(expectedPrefix.length);
    const jobSeparator = targetSuffix.indexOf(":");
    if (
      !targetHolderId.startsWith(expectedPrefix) ||
      /[\r\n]/.test(targetHolderId) ||
      jobSeparator <= 0 ||
      jobSeparator === targetSuffix.length - 1
    ) {
      throw new Error(
        `holder-id must identify a job in the current repository and workflow run (${expectedPrefix}<job>:<suffix>).`
      );
    }
    identity.holderId = targetHolderId;
  }
  console.log(`::group::Release build lock ${config.lockName}`);
  if (config.resourceReportDegraded) {
    console.log(
      `::warning::Cleanup report validation failed (${workflowCommandData(config.resourceReportValidationError)}); ` +
        "exact holder and queue cleanup will be attempted with evidence degraded to unknown; " +
        "removed held capacity will be quarantined when lifecycle state supports it."
    );
  }

  const resourceReport = config.resourceReport || {
    cleanupStatus: config.resourceSafe === true ? "confirmed" : "unknown",
    health: "healthy",
    reason: config.resourceSafe === true ? "cleanup-confirmed" : "cleanup-evidence-unknown"
  };
  const retryBudget = releaseRetryApiOptions(config);
  // Both bounds bind, so a configured attempt ceiling caps the deadline. Say so
  // once, and only when the value is one that actually takes effect: an inherited
  // environment value is otherwise invisible in the log, while an out-of-range one
  // is already reported and ignored by the retry budget itself.
  const attemptCeiling = effectiveApiRetryEnvironment("BUILD_LOCK_API_MAX_ATTEMPTS");
  if (retryBudget.cleanup && attemptCeiling !== null) {
    console.log(
      `::warning::An attempt ceiling of ${attemptCeiling} bounds the ${retryBudget.seconds}s release retry ` +
        "deadline; whichever is reached first ends the budget. Unset api-max-attempts, or the inherited " +
        "BUILD_LOCK_API_MAX_ATTEMPTS, to let the deadline be the only bound."
    );
  }
  let result;
  try {
    // The state branch is a permanent fixture; this call only bootstraps a
    // repository that has never held lock state. An unreachable check must not
    // fail the release before the write is attempted, so degrade like the lock
    // config read does and let the lock-state read and write report the real
    // outcome. Degrading here cannot become a false success: an unverified branch
    // makes an empty read indistinguishable from a missing branch, which the
    // guard below refuses rather than reporting as "nothing to release".
    let stateBranchVerified = true;
    try {
      await ensureStateBranch(config, { apiOptions: retryBudget.stateBranch });
    } catch (error) {
      if (!isUnrecordedReleaseError(error)) {
        throw error;
      }
      stateBranchVerified = false;
      console.log(
        `::warning::Could not verify the ${config.stateBranch} branch (${workflowCommandData(error.message)}); ` +
          "continuing to the lock-state read and write."
      );
    }
    let lockConfig;
    try {
      lockConfig = await readLockConfig(config, { apiOptions: retryBudget.lockConfig });
    } catch (error) {
      // readLockConfig degrades for the statuses it enumerates, but not for an
      // exhausted budget or an elapsed phase deadline. Release must not fail on
      // either: safe defaults hold freed capacity longer, which is the direction
      // that cannot over-run a license.
      if (!isUnrecordedReleaseError(error)) {
        throw error;
      }
      console.log(
        `::warning::Unable to read lock config for ${config.lockName} ` +
          `(${workflowCommandData(error.message)}); using safe defaults (${defaultLockConfigSummary()}).`
      );
      lockConfig = defaultLockConfig();
    }
    const timelineWrite = {};
    result = await cleanupIdentity(config, identity, {
      timelineWrite,
      resourceSafe: resourceReport.cleanupStatus === "confirmed",
      resourceHealth: resourceReport.health,
      resourceReason: resourceReport.reason,
      releaseCooldownSeconds: lockConfig.releaseCooldownSeconds,
      reason: resourceReport.reason,
      apiOptions: retryBudget.cleanup
    });
    // An empty state SHA means the lock-state file was not there to read. With the
    // branch unverified that is exactly what a missing or unreachable branch looks
    // like, so "no lock state to clean" is not provable and must not be reported as
    // a completed release.
    if (!stateBranchVerified && !result.sha && cleanupResultName(result) === "noop") {
      const unverified = new Error(
        `the ${config.stateBranch} branch could not be verified and no lock state was readable`
      );
      unverified.code = "LOCK_STATE_UNVERIFIED";
      throw unverified;
    }
    // The release is recorded; now publish the correlation evidence. This runs
    // after the state write with its own budget and can never alter the
    // release result above.
    result.peerTimeline = await collectPeerTimeline(
      config, identity, result.sessionAcquiredAt, result.sessionHolder, timelineWrite
    );
  } catch (error) {
    if (
      isUnrecordedReleaseError(error) &&
      resourceReport.cleanupStatus === "confirmed" &&
      config.resourceReportDegraded !== true
    ) {
      writeReleaseOutputs(
        config,
        identity,
        {
          released: false,
          queueCleaned: false,
          sha: "",
          heldBy: "",
          heldByRunUrl: "",
          globalQuarantined: false,
          incidentId: "",
          resourceHealth: resourceReport.health,
          resourceReason: resourceReport.reason,
          // The history that would prove a session window was never read, so this is
          // unavailable, not not-applicable. Claiming no session would be a fact this
          // path cannot support, and the manifest promises a reason with unavailable.
          peerTimeline: { status: "unavailable", events: [], reason: UNRECORDED_RELEASE_RESULT }
        },
        UNRECORDED_RELEASE_RESULT
      );
      throw new Error(
        `Could not confirm the release of ${config.lockName} for ${identity.holderId}: ${oneLine(error.message)}. ` +
          "External cleanup was confirmed and the licensed resource is not held; only the lock-state record is in " +
          `doubt (${UNRECORDED_RELEASE_RESULT}). If the removal did not land, the scheduled reaper quarantines the ` +
          "stale holder entry, which keeps consuming lock capacity until an acquire on the same physical runner " +
          "reclaims it or an operator runs the central recovery runbook.",
        { cause: error }
      );
    }
    throw error;
  }
  writeReleaseOutputs(config, identity, result);
  const cleanupResult = cleanupResultName(result);
  if (result.heldBy) {
    console.log(`Lock is held by ${result.heldBy}; this run is ${identity.holderId}.`);
  } else if (cleanupResult === "noop") {
    console.log("Lock is already free.");
  }

  if (cleanupResult === "queue-cleaned") {
    console.log(
      `::notice::Removed queued request for ${config.lockName}; this run did not hold the lock. ` +
        "Guard licensed work with the acquire action's acquired output."
    );
  }

  const releaseMessage = explicitReleaseMessage(cleanupResult, config.lockName);
  appendSummary(releaseMessage);
  console.log(releaseMessage);
  if (result.peerTimeline && result.peerTimeline.status !== "not-applicable") {
    const timelineEventCount = Array.isArray(result.peerTimeline.events)
      ? result.peerTimeline.events.length
      : 0;
    console.log(
      `Peer timeline: status=${result.peerTimeline.status} events=${timelineEventCount}.`
    );
  }
  appendPeerTimelineSummary(result.peerTimeline, identity.holderId);
  console.log("::endgroup::");
  if (config.resourceReportDegraded) {
    throw new Error(
      `Build lock exact cleanup completed with cleanup-result=${cleanupResult} after report validation failed: ` +
        `${config.resourceReportValidationError}.`
    );
  }
}

async function postCleanup(config) {
  if (process.env.STATE_build_lock_cleanup !== "enabled") {
    console.log("No build-lock post cleanup state recorded; nothing to do.");
    return;
  }

  validateLockName(config.lockName);
  const identity = currentIdentity(config);
  identity.jobId = positiveDecimal(process.env.STATE_build_lock_job_id);
  console.log(`::group::Post cleanup build lock ${config.lockName}`);
  try {
    await ensureStateBranch(config);
    const result = await cleanupIdentity(config, identity, {
      requireJobBinding: true,
      holderProof: JSON.parse(process.env.STATE_build_lock_holder || "null"),
      maxAttempts: 3,
      conflictDelayMs: 500,
      resourceSafe: false,
      reason: "post-action cleanup cannot prove external resource cleanup"
    });
    const cleanupResult = cleanupResultName(result);
    if (cleanupResult === "noop") {
      console.log(`No post cleanup needed for ${config.lockName}.`);
      appendSummary(`No post cleanup needed for ${config.lockName}.`);
    } else {
      console.log(`::notice::Post cleanup for ${config.lockName}: ${cleanupResult}.`);
      appendSummary(`Post cleanup for ${config.lockName}: ${cleanupResult}.`);
    }
  } catch (error) {
    console.log(`::warning::Post cleanup for ${config.lockName} failed: ${oneLine(error.message)}.`);
    appendSummary(`Build lock post cleanup failed: ${oneLine(error.message)}`);
  }
  console.log("::endgroup::");
}

async function runPostCleanup() {
  if (process.env.STATE_build_lock_cleanup !== "enabled") {
    console.log("No build-lock post cleanup state recorded; nothing to do.");
    return;
  }

  try {
    await postCleanup(config());
  } catch (error) {
    console.log(`::warning::Build lock post cleanup could not start: ${oneLine(error.message)}.`);
    appendSummary(`Build lock post cleanup could not start: ${oneLine(error.message)}`);
  }
}

function reapDeadlineError(phase) {
  const error = new Error(
    `Central reaper ${phase} deadline elapsed; unverified lock entries were retained fail-closed.`
  );
  error.code = "REAP_DEADLINE_ELAPSED";
  return error;
}

function reapDeadlineElapsed(error, signal) {
  return Boolean(
    signal &&
      signal.aborted &&
      (isAbortError(error, signal) || (error && error.code === "GITHUB_API_RETRY_EXHAUSTED"))
  );
}

function reapDeadlineBudgets() {
  return {
    scanMs: DEFAULT_REAP_SCAN_BUDGET_MS,
    totalMs: DEFAULT_REAP_TOTAL_BUDGET_MS
  };
}

function sameReapRunVersion(candidate, proven) {
  return [
    "holderId",
    "repository",
    "workflow",
    "job",
    "runId",
    "runAttempt",
    "runUrl",
    "queuedAt",
    "acquiredAt",
    "expiresAt",
    "runnerId",
    "jobId"
  ].every((field) => String(candidate[field] || "") === String(proven[field] || ""));
}

function sameReapReservationVersion(candidate, proven) {
  return [
    "reservationId",
    "holderId",
    "repository",
    "workflow",
    "job",
    "runId",
    "runAttempt",
    "runUrl",
    "runnerId",
    "state",
    "reason",
    "createdAt",
    "availableAt"
  ].every((field) => String(candidate[field] || "") === String(proven[field] || ""));
}

function requireCheckpointSha(sha) {
  if (typeof sha !== "string" || !sha.trim()) {
    throw new Error("Cannot checkpoint with a missing lock state SHA.");
  }
}

async function retryReapCheckpoint(config, message, apiOptions, applyProvenChanges) {
  let ambiguous = false;
  for (let attempts = 2; attempts <= 10; attempts++) {
    await sleep(jitter(1000), { signal: apiOptions.signal });
    const { state, sha } = await readState(config, { apiOptions });
    if (!applyProvenChanges(state)) {
      return { conflict: false, sha: sha || "", changed: false, ambiguous, state };
    }
    requireCheckpointSha(sha);
    const write = await writeState(config, sha, state, message, { apiOptions });
    if (!write.conflict) {
      return { ...write, changed: true, ambiguous, state };
    }
    ambiguous = ambiguous || Boolean(write.ambiguous);
  }
  throw new Error(`Failed to checkpoint reap of ${config.lockName} after repeated CAS conflicts.`);
}

// Scan the original set once. Save each proven transition before the next
// lookup, which can consume the rest of the scan budget. After a conflict,
// continue only from the snapshot paired with the reconciled file SHA.
async function reapCapacity(config, snapshot, expiredCooldowns, scanApiOptions, writeApiOptions) {
  const { schemaVersion } = snapshot.state;
  const candidates = snapshot.state.holders.slice();
  const message = `Reap capacity-critical stale state for ${config.lockName}`;
  let lastCheckpoint = null;
  let reaped = false;
  let unprovenHolders = 0;

  async function checkpoint(holder, reason) {
    const reservation = holder && schemaVersion >= 4
      ? normalizeReservation(reservationFromHolder(holder, "quarantine", `central stale reaping: ${reason}`))
      : null;
    const expired = lastCheckpoint ? [] : expiredCooldowns;
    function apply(current) {
      if (current.schemaVersion !== schemaVersion) {
        throw new Error("Lock schema changed during the holder scan. Run the reaper again.");
      }
      let changed = false;
      if (expired.length) {
        const before = current.reservations.length;
        current.reservations = current.reservations.filter(
          (candidate) => !expired.some((entry) => sameReapReservationVersion(candidate, entry))
        );
        changed = before !== current.reservations.length;
      }
      if (holder) {
        const index = current.holders.findIndex((candidate) => sameReapRunVersion(candidate, holder));
        if (index !== -1) {
          current.holders.splice(index, 1);
          if (reservation) {
            current.reservations.push(reservation);
          }
          changed = true;
        }
      }
      return changed;
    }

    // The initial read already pruned expired cooldowns. A retry must
    // remove only the exact versions from that read.
    requireCheckpointSha(snapshot.sha);
    apply(snapshot.state);
    let write = await writeState(config, snapshot.sha, snapshot.state, message, { apiOptions: writeApiOptions });
    let ambiguous = false;
    if (write.conflict) {
      ambiguous = write.ambiguous;
      write = await retryReapCheckpoint(config, message, writeApiOptions, apply);
      ambiguous ||= write.ambiguous;
      snapshot.state = write.state;
    }
    requireCheckpointSha(write.sha);
    reaped ||= write.changed !== false || (ambiguous && (reservation
      ? snapshot.state.reservations.some((candidate) => sameReapReservationVersion(candidate, reservation))
      : !holder || !snapshot.state.holders.some((candidate) => candidate.holderId === holder.holderId)));
    snapshot.sha = write.sha;
    lastCheckpoint = write;
  }

  const { signal } = scanApiOptions;
  try {
    for (const holder of candidates) {
      if (!snapshot.state.holders.some((candidate) => sameReapRunVersion(candidate, holder))) {
        continue;
      }
      let stale;
      try {
        stale = await evaluateStale(
          holder, reaperEvidenceToken(config, holder.repository), { apiOptions: scanApiOptions }
        );
      } catch (error) {
        if (reapDeadlineElapsed(error, signal)) {
          break;
        }
        throw error;
      }
      if (stale.stale) {
        console.log(`${schemaVersion >= 4 ? "Quarantining" : "Reaping"} holder ${holder.holderId}: ${stale.reason}.`);
        await checkpoint(holder, stale.reason);
      } else {
        console.log(`Keeping holder ${holder.holderId}: ${stale.reason}.`);
        if (stale.reason === "holder status unavailable before lease expiry") {
          unprovenHolders++;
        }
      }
      if (signal.aborted) {
        break;
      }
    }
    if (!lastCheckpoint && expiredCooldowns.length) {
      await checkpoint();
    }
    if (signal.aborted) {
      throw reapDeadlineError(lastCheckpoint ? "holder scan after checkpoint" : "holder scan");
    }
    return Boolean(lastCheckpoint);
  } finally {
    if (unprovenHolders) {
      appendSummary(`Kept ${unprovenHolders} holder(s) whose run status is unavailable before lease expiry. Their hold remains unchanged.`);
    }
    if (lastCheckpoint) {
      writeReapOutputs({ reaped, stateSha: lastCheckpoint.sha });
      appendSummary(reaped
        ? `Checkpointed capacity for ${config.lockName}. This scan did not change the queue.`
        : `Skipped stale holder checkpoint for ${config.lockName}. The proven version changed.`);
    }
  }
}

// Issue #387: consumers and operators need to ask whether an incident or a
// quarantine blocks admission without dispatching a write. The lock-state branch
// of this public repository already holds that evidence, so status reads it with
// GET requests only, mints no token, and never creates or writes the branch.
function statusHolderLine(holder) {
  return [
    `holder=${oneLine(holder.holderId)}`,
    `repository=${oneLine(holder.repository)}`,
    `workflow=${oneLine(holder.workflow)}`,
    `job=${oneLine(holder.job)}`,
    `run=${oneLine(holder.runId)}`,
    `attempt=${oneLine(holder.runAttempt)}`,
    `runner=${oneLine(holder.runnerId)}`,
    `acquired-at=${oneLine(holder.acquiredAt)}`,
    `expires-at=${oneLine(holder.expiresAt)}`,
    `source=${oneLine(holder.runUrl)}`
  ].join(" ");
}

function statusReservationLine(reservation) {
  return [
    `reservation=${oneLine(reservation.reservationId)}`,
    `runner=${oneLine(reservation.runnerId)}`,
    `repository=${oneLine(reservation.repository)}`,
    `workflow=${oneLine(reservation.workflow)}`,
    `job=${oneLine(reservation.job)}`,
    `run=${oneLine(reservation.runId)}`,
    `attempt=${oneLine(reservation.runAttempt)}`,
    `created-at=${oneLine(reservation.createdAt)}`,
    ...(reservation.availableAt ? [`available-at=${oneLine(reservation.availableAt)}`] : []),
    `reason=${oneLine(reservation.reason)}`,
    `source=${oneLine(reservation.runUrl)}`
  ].join(" ");
}

function statusQueueLine(entry) {
  return [
    `queued=${oneLine(entry.holderId)}`,
    `repository=${oneLine(entry.repository)}`,
    `workflow=${oneLine(entry.workflow)}`,
    `job=${oneLine(entry.job)}`,
    `run=${oneLine(entry.runId)}`,
    `attempt=${oneLine(entry.runAttempt)}`,
    `runner=${oneLine(entry.runnerId)}`,
    `queued-at=${oneLine(entry.queuedAt)}`,
    `source=${oneLine(entry.runUrl)}`
  ].join(" ");
}

// The last successful *scheduled* reaper run is published by the Actions API, not
// by lock state, because the reaper writes state only when it changes something.
// A failed or rate-limited read leaves the fact unproven; it never fails the report.
// A caller token removes GitHub's anonymous read limit only when it can read this
// repository's Actions history. A refused token is retried anonymously, so a
// mis-scoped credential never leaves the fact less proven than no token at all.
async function lastSuccessfulReaperRun(config) {
  const { owner, repo } = config.lockRepo;
  const path = `/repos/${owner}/${repo}/actions/workflows/${REAP_WORKFLOW_FILE}` +
    "/runs?per_page=1&status=success&event=schedule";
  const credentials = config.githubToken ? [config.githubToken, null] : [null];
  const failures = [];
  for (const credential of credentials) {
    try {
      const data = await api("GET", path, undefined, credential);
      const run = data && Array.isArray(data.workflow_runs) ? data.workflow_runs[0] : null;
      if (!run || run.conclusion !== "success" || run.event !== "schedule" || !parseTime(run.created_at)) {
        return { proven: false, at: "", detail: "no successful scheduled reaper run is published" };
      }
      return {
        proven: true,
        at: String(run.created_at),
        detail: `run ${oneLine(run.id)} at ${oneLine(run.created_at)}` +
          `${run.html_url ? ` (${oneLine(run.html_url)})` : ""}`
      };
    } catch (error) {
      failures.push(oneLine(error.message));
      // Only a refused credential can be answered by dropping it. A transient
      // failure already spent its bounded retry budget, so it stops here.
      if (![401, 403, 404].includes(error.status)) {
        break;
      }
    }
  }
  return {
    proven: false,
    at: "",
    detail: failures.length > 1
      ? `unproven: ${failures[0]} (anonymous retry: ${failures[1]})`
      : `unproven: ${failures[0]}`
  };
}

// readState treats a missing lock-state file as an empty lock. An unreadable
// repository also answers 404 without a credential, so status must prove the
// repository is readable before it may report an empty lock as open.
async function proveStatusSourceReadable(config) {
  const { owner, repo } = config.lockRepo;
  try {
    await api("GET", `/repos/${owner}/${repo}`, undefined, null);
  } catch (error) {
    throw new Error(
      `Status cannot prove that ${owner}/${repo} is readable (${oneLine(error.message)}); ` +
        "it will not report an unproven lock state as open."
    );
  }
}

async function reportLockStatus(config) {
  console.log(`::group::Build lock status ${config.lockName}`);
  await proveStatusSourceReadable(config);
  const { state, sha } = await readState(config);
  const lockConfig = await readLockConfig(config, { requireProof: true });
  const expiredCooldowns = pruneExpiredCooldowns(state);
  const holders = state.holders;
  const reservations = state.reservations || [];
  const quarantines = reservations.filter((reservation) => reservation.state === "quarantine");
  const cooldowns = reservations.filter((reservation) => reservation.state === "cooldown");
  const incident = state.activeIncident || null;
  const freeCapacity = lockConfig.maxHolders - holders.length - reservations.length;
  const blockingCause = incident ? "incident" : freeCapacity <= 0 ? "capacity" : "none";
  // Recovery accepts a quarantine only, so a cooldown is never named as the thing
  // an operator could recover.
  const blockingQuarantines = blockingCause === "capacity" ? quarantines : [];
  const lastReap = await lastSuccessfulReaperRun(config);

  const admission =
    blockingCause === "none"
      ? "open; no incident blocks admission and at least one slot is free"
      : blockingCause === "incident"
        ? `blocked by global account incident ${oneLine(incident.incidentId)} ` +
          `(reason ${oneLine(incident.reason)}, reported ${oneLine(incident.reportedAt)} by ` +
          `${oneLine(incident.repository)} run ${oneLine(incident.runId)} on runner ${oneLine(incident.runnerId)})`
        : `blocked; holders and reservations consume every slot (max-holders=${lockConfig.maxHolders})`;
  const lines = [
    `Lock ${oneLine(config.lockName)}; schema ${state.schemaVersion}; ` +
      `state ${sha ? `sha ${oneLine(sha)}` : "file not published yet"}; ` +
      `updated ${oneLine(state.updatedAt)}`,
    `Capacity max-holders=${lockConfig.maxHolders} holders=${holders.length} ` +
      `reservations=${reservations.length} free=${freeCapacity}`,
    `Admission ${admission}`,
    incident
      ? `Incident ${oneLine(incident.incidentId)}; reason ${oneLine(incident.reason)}; ` +
        `repository ${oneLine(incident.repository)}; workflow ${oneLine(incident.workflow)}; ` +
        `job ${oneLine(incident.job)}; run ${oneLine(incident.runId)}; ` +
        `attempt ${oneLine(incident.runAttempt)}; runner ${oneLine(incident.runnerId)}; ` +
        `reported-at ${oneLine(incident.reportedAt)}; source ${oneLine(incident.runUrl)}`
      : "Incident none",
    ...(quarantines.length
      ? quarantines.map((reservation) => `Quarantine ${statusReservationLine(reservation)}`)
      : ["Quarantine none"]),
    ...(cooldowns.length
      ? cooldowns.map((reservation) => `Cooldown ${statusReservationLine(reservation)}`)
      : []),
    ...(holders.length
      ? holders.map((holder) => `Holder ${statusHolderLine(holder)}`)
      : ["Holder none"]),
    `Queue ${state.queue.length} waiting` +
      (state.queue.length ? `; next ${statusQueueLine(state.queue[0])}` : ""),
    `Last-reaper ${lastReap.detail}`,
    ...(expiredCooldowns.length
      ? [`Expired-cooldowns ${expiredCooldowns.length} aged out and hold no capacity`]
      : [])
  ];
  for (const line of lines) {
    console.log(line);
  }
  console.log("::endgroup::");

  writeOutput("admission", blockingCause === "none" ? "open" : "blocked");
  writeOutput("blocking-cause", blockingCause);
  writeOutput("incident-id", incident ? incident.incidentId : "");
  writeOutput(
    "blocking-reservation-ids",
    blockingQuarantines.map((reservation) => reservation.reservationId).join(",")
  );
  writeOutput("free-capacity", String(freeCapacity));
  writeOutput("last-reaper-at", lastReap.at);
  appendSummary(
    `### Build lock status for ${summaryCell(config.lockName)}\n\n` +
      lines.map((line) => `- ${summaryCell(line)}`).join("\n")
  );
}

async function reap(config, options = {}) {
  validateLockName(config.lockName);
  config.operation = config.operation || "reap";
  if (config.operation === STATUS_OPERATION) {
    await reportLockStatus(config);
    return;
  }
  if (config.operation !== "reap" && config.operation !== "recover" && config.operation !== "recover-incident") {
    throw new Error("operation must be reap, status, recover, or recover-incident.");
  }
  const scheduledReap = config.operation === "reap";
  const reapBudgets = reapDeadlineBudgets();
  const scanSignal = scheduledReap
    ? options.scanSignal || AbortSignal.timeout(reapBudgets.scanMs)
    : undefined;
  const totalSignal = scheduledReap
    ? options.writeSignal || AbortSignal.timeout(reapBudgets.totalMs)
    : undefined;
  const scanApiOptions = scanSignal ? { signal: scanSignal } : undefined;
  const writeApiOptions = () => {
    if (!scheduledReap) {
      return undefined;
    }
    return { signal: totalSignal };
  };
  await ensureStateBranch(config, { apiOptions: scanApiOptions });
  console.log(`::group::Reap stale build lock ${config.lockName}`);
  let ambiguousReap = false;
  let boundIncidentId = config.incidentId || "";

  for (let attempts = 1; attempts <= 10; attempts++) {
    const { state, sha } = await readState(config, { apiOptions: scanApiOptions });
    const expiredCooldowns = pruneExpiredCooldowns(state);
    for (const reservation of expiredCooldowns) {
      console.log(`Expired cooldown reservation ${reservation.reservationId} for runner ${reservation.runnerId}.`);
    }
    if (config.operation === "recover-incident") {
      if (state.schemaVersion < 5) {
        throw new Error("Global incident recovery requires schema 5 state.");
      }
      if (!config.portalCleanupConfirmed) {
        throw new Error("Global incident recovery requires portal-cleanup-confirmed=true proof.");
      }
      const incident = state.activeIncident;
      if (!boundIncidentId) {
        boundIncidentId = incident?.incidentId || "";
      }
      const incidentId = boundIncidentId;
      if (!incidentId) {
        throw new Error("Global incident recovery requires an active incident to bind as the exact incident-id.");
      }
      if (ambiguousReap && !incident) {
        writeReapOutputs({ reaped: true, stateSha: sha || "" });
        appendSummary(`Recovered global incident ${incidentId}; ${config.lockName} entered cooldown.`);
        console.log("::endgroup::");
        return;
      }
      if (!incident || incident.incidentId !== incidentId) {
        throw new Error(`Active global incident ${incidentId} was not found.`);
      }
      if (state.reservations.some((reservation) => reservation.runnerId === incident.runnerId)) {
        throw new Error(`Runner ${incident.runnerId} already has a lifecycle reservation; drain it before incident recovery.`);
      }
      const lockConfig = await readLockConfig(config);
      const recoveryHolder = {
        holderId: `${incident.repository}:${incident.runId}:${incident.job}:incident-recovery`,
        repository: incident.repository,
        workflow: incident.workflow,
        job: incident.job,
        runId: incident.runId,
        runAttempt: incident.runAttempt,
        runUrl: incident.runUrl,
        runnerId: incident.runnerId
      };
      state.reservations.push(
        reservationFromHolder(
          recoveryHolder,
          "cooldown",
          `portal cleanup confirmed for ${incident.incidentId}`,
          lockConfig.releaseCooldownSeconds
        )
      );
      state.activeIncident = null;
      const write = await writeState(config, sha, state, `Recover global incident ${incidentId}`);
      if (write.conflict) {
        if (write.ambiguous) {
          ambiguousReap = true;
        }
        await sleep(jitter(1000));
        continue;
      }
      writeReapOutputs({ reaped: true, stateSha: write.sha });
      appendSummary(`Recovered global incident ${incidentId}; ${config.lockName} entered cooldown.`);
      console.log("::endgroup::");
      return;
    }
    if (config.operation === "recover") {
      if (state.schemaVersion < 4) {
        throw new Error("Manual reservation recovery requires schema 4 state.");
      }
      if (!config.resourceSafe) {
        throw new Error("Manual reservation recovery requires resource-safe=true confirmation.");
      }
      if (!config.reservationId) {
        throw new Error("Manual reservation recovery requires the exact reservation-id.");
      }
      const reservation = state.reservations.find((entry) => entry.reservationId === config.reservationId);
      if (ambiguousReap && (!reservation || reservation.state === "cooldown")) {
        if (expiredCooldowns.length) {
          const write = await writeState(config, sha, state, `Prune recovered reservation ${config.reservationId}`);
          if (write.conflict) {
            await sleep(jitter(1000));
            continue;
          }
          writeReapOutputs({ reaped: true, stateSha: write.sha });
        } else {
          writeReapOutputs({ reaped: true, stateSha: sha || "" });
        }
        appendSummary(`Moved quarantine ${config.reservationId} to cooldown for ${config.lockName}.`);
        console.log("::endgroup::");
        return;
      }
      if (!reservation || reservation.state !== "quarantine") {
        throw new Error(`Active quarantine reservation ${config.reservationId} was not found.`);
      }
      const lockConfig = await readLockConfig(config);
      reservation.state = "cooldown";
      reservation.reason = "operator confirmed external resource cleanup";
      reservation.availableAt = new Date(Date.now() + lockConfig.releaseCooldownSeconds * 1000).toISOString();
      const write = await writeState(config, sha, state, `Recover reservation ${config.reservationId}`);
      if (write.conflict) {
        if (write.ambiguous) {
          ambiguousReap = true;
        }
        await sleep(jitter(1000));
        continue;
      }
      writeReapOutputs({ reaped: true, stateSha: write.sha });
      appendSummary(`Moved quarantine ${config.reservationId} to cooldown for ${config.lockName}.`);
      console.log("::endgroup::");
      return;
    }
    if (await reapCapacity(config, { state, sha }, expiredCooldowns, scanApiOptions, writeApiOptions())) {
      console.log("::endgroup::");
      return;
    }

    // Auto-recover stale quarantines (issue #61). A quarantine tied to an ephemeral
    // (GitHub-hosted) runner can never be same-runner-reclaimed, and before consumer
    // activation retry (#57) only an operator could clear it -- so it pinned capacity
    // indefinitely. The reaper converts such a quarantine to a cooldown once it confirms
    // the owning run is terminal AND the reservation has aged past the lease (giving a
    // same-runner reclaim, which actually returns the seat, first chance).
    //
    // Gated to schema 5 (accountHealth) ON PURPOSE: the backstop for a genuinely leaked
    // seat is the confirmed-`20111` GLOBAL INCIDENT, which only exists at schema 5. Freeing
    // a slot lets a build attempt activation; a returned seat (the common, over-conservative
    // case) succeeds, while a truly leaked seat trips 20111 and latches the incident
    // (operator-visible) instead of pinning capacity silently. At schema 4 that backstop
    // does not exist, so recovering there would be unsafe. Fails closed on unknown run
    // status (keeps the quarantine) and skips while an incident is already active.
    let quarantineRecovered = false;
    let quarantineScanIncomplete = false;
    const provenQuarantineChanges = [];
    if (state.schemaVersion >= 5 && !state.activeIncident) {
      const graceMs = (Number.isInteger(config.leaseMinutes) ? config.leaseMinutes : 240) * 60 * 1000;
      const now = Date.now();
      let recoveryCooldownSeconds = null;
      const releasedImmediately = new Set();
      for (const reservation of state.reservations) {
        if (reservation.state !== "quarantine") {
          continue;
        }
        const createdMs = parseTime(reservation.createdAt);
        if (!(createdMs > 0 && now - createdMs >= graceMs)) {
          continue;
        }
        let finished;
        try {
          finished = await queueEntryIsFinished(
            { ...reservation, queuedAt: reservation.createdAt },
            reaperEvidenceToken(config, reservation.repository),
            { apiOptions: scanApiOptions }
          );
        } catch (error) {
          if (reapDeadlineElapsed(error, scanSignal)) {
            quarantineScanIncomplete = true;
            break;
          }
          throw error;
        }
        if (!finished) {
          continue;
        }
        const reservationBefore = structuredClone(reservation);
        if (recoveryCooldownSeconds === null) {
          recoveryCooldownSeconds = (
            await readLockConfig(config, { apiOptions: scanApiOptions })
          ).releaseCooldownSeconds;
        }
        quarantineRecovered = true;
        if (recoveryCooldownSeconds <= 0) {
          // Mirror the release path (a confirmed resource-safe release with cooldown 0
          // writes no reservation): a zero cooldown frees the slot immediately, so drop
          // the reservation rather than leaving a zero-length cooldown to prune next cycle.
          releasedImmediately.add(reservation.reservationId);
          console.log(
            `Auto-recovered stale quarantine ${reservation.reservationId} for runner ${reservation.runnerId}; ` +
              "owning run is terminal and aged past the lease, so the slot is released immediately (cooldown 0)."
          );
        } else {
          reservation.state = "cooldown";
          reservation.reason = `auto-recovered stale quarantine (owning run terminal): ${reservation.reason}`;
          reservation.availableAt = new Date(now + recoveryCooldownSeconds * 1000).toISOString();
          console.log(
            `Auto-recovered stale quarantine ${reservation.reservationId} for runner ${reservation.runnerId}; ` +
              "owning run is terminal and aged past the lease, so it becomes a cooldown."
          );
        }
        provenQuarantineChanges.push({
          before: reservationBefore,
          after: recoveryCooldownSeconds <= 0 ? null : structuredClone(reservation)
        });
        quarantineScanIncomplete = Boolean(scanSignal && scanSignal.aborted);
        break;
      }
      if (releasedImmediately.size) {
        state.reservations = state.reservations.filter(
          (reservation) => !releasedImmediately.has(reservation.reservationId)
        );
      }
    }

    if (quarantineRecovered) {
      const checkpointMessage = `Auto-recover stale quarantine for ${config.lockName}`;
      let write = await writeState(
        config,
        sha,
        state,
        checkpointMessage,
        { apiOptions: writeApiOptions() }
      );
      if (write.conflict) {
        if (write.ambiguous) {
          ambiguousReap = true;
        }
        write = await retryReapCheckpoint(
          config,
          checkpointMessage,
          writeApiOptions(),
          (freshState) => {
            if (freshState.schemaVersion < 5 || freshState.activeIncident) {
              return false;
            }
            let changed = false;
            for (const proven of provenQuarantineChanges) {
              const index = freshState.reservations.findIndex(
                (candidate) => sameReapReservationVersion(candidate, proven.before)
              );
              if (index === -1) {
                continue;
              }
              if (proven.after) {
                freshState.reservations[index] = structuredClone(proven.after);
              } else {
                freshState.reservations.splice(index, 1);
              }
              changed = true;
            }
            return changed;
          }
        );
        ambiguousReap = ambiguousReap || Boolean(write.ambiguous);
      }
      const checkpointApplied = write.changed !== false || ambiguousReap;
      writeReapOutputs({ reaped: checkpointApplied, stateSha: write.sha });
      appendSummary(
        !checkpointApplied
          ? `Skipped stale quarantine recovery for ${config.lockName}; fresh safety preconditions no longer held.`
          : quarantineScanIncomplete
          ? `Checkpointed stale quarantine recovery for ${config.lockName}, but the bounded quarantine scan did not finish.`
          : `Auto-recovered stale quarantine for ${config.lockName}.`
      );
      if (quarantineScanIncomplete) {
        throw reapDeadlineError("quarantine scan after checkpoint");
      }
      console.log("::endgroup::");
      return;
    }
    if (quarantineScanIncomplete) {
      throw reapDeadlineError("quarantine scan");
    }

    const beforeQueue = state.queue.length;
    const keptQueue = [];
    const completedQueueEntries = [];
    let queueScanIncomplete = false;
    for (let index = 0; index < state.queue.length; index++) {
      const entry = state.queue[index];
      try {
        if (await queueEntryIsFinished(
          entry, reaperEvidenceToken(config, entry.repository), { apiOptions: scanApiOptions }
        )) {
          console.log(`Dropping completed queue entry ${entry.holderId}.`);
          completedQueueEntries.push(structuredClone(entry));
          queueScanIncomplete = Boolean(scanSignal && scanSignal.aborted);
          if (queueScanIncomplete) {
            keptQueue.push(...state.queue.slice(index + 1));
            break;
          }
        } else {
          keptQueue.push(entry);
        }
      } catch (error) {
        if (!reapDeadlineElapsed(error, scanSignal)) {
          throw error;
        }
        keptQueue.push(...state.queue.slice(index));
        queueScanIncomplete = true;
        break;
      }
    }
    state.queue = keptQueue;

    const queueChanged = beforeQueue !== state.queue.length;
    if (!queueChanged && !queueScanIncomplete) {
      writeReapOutputs({ reaped: ambiguousReap, stateSha: sha || "" });
      appendSummary(
        ambiguousReap ? `Reaped stale state for ${config.lockName}.`
          : `No stale state was proven for ${config.lockName}.`
      );
      console.log("::endgroup::");
      return;
    }

    if (!queueChanged) {
      throw reapDeadlineError("queue scan");
    }

    const checkpointMessage = `Reap completed queue entries for ${config.lockName}`;
    let write = await writeState(
      config,
      sha,
      state,
      checkpointMessage,
      { apiOptions: writeApiOptions() }
    );
    if (write.conflict) {
      if (write.ambiguous) {
        ambiguousReap = true;
      }
      write = await retryReapCheckpoint(
        config,
        checkpointMessage,
        writeApiOptions(),
        (freshState) => {
          const before = freshState.queue.length;
          freshState.queue = freshState.queue.filter(
            (candidate) =>
              !completedQueueEntries.some((proven) => sameReapRunVersion(candidate, proven))
          );
          return freshState.queue.length !== before;
        }
      );
      ambiguousReap = ambiguousReap || Boolean(write.ambiguous);
    }

    const checkpointApplied = write.changed !== false || ambiguousReap;
    writeReapOutputs({ reaped: checkpointApplied, stateSha: write.sha });
    appendSummary(
      !checkpointApplied
        ? `Skipped completed queue checkpoint for ${config.lockName}; fresh state no longer matched the proven version.`
        : queueScanIncomplete
        ? `Checkpointed completed queue entries for ${config.lockName}, but the bounded scan did not finish.`
        : `Reaped completed queue entries for ${config.lockName}.`
    );
    if (queueScanIncomplete) {
      throw reapDeadlineError("queue scan after checkpoint");
    }
    console.log("::endgroup::");
    return;
  }

  throw new Error(`Failed to reap ${config.lockName} after repeated CAS conflicts.`);
}

// Only the public composite supplies the current job context. The runner
// can pass unknown inputs through to a JavaScript action. Never read a
// check ID from an input or infer it from a path.
function jobCheckRunId() {
  const action = process.env.BUILD_LOCK_REGISTER_POST_CLEANUP === "1"
    ? "acquire-build-lock-with-cleanup" : "acquire-build-lock";
  const parent = process.env.GITHUB_ACTION_PATH;
  if (!parent || !path.isAbsolute(parent)) return "";
  const sameAction = path.relative(path.resolve(__dirname, "../actions", action), parent) === "";
  // The native qualification workflow uses the checked out public action.
  const local = process.env.GITHUB_REPOSITORY === LOCK_REPOSITORY && process.env.GITHUB_WORKSPACE &&
    path.relative(path.resolve(process.env.GITHUB_WORKSPACE, ".github/actions", action), parent) === "";
  if (!sameAction && !local) return "";
  return process.env.BUILD_LOCK_JOB_CHECK_RUN_ID || "";
}

function config() {
  const lockName = requireInput("lock-name");
  const lockRepository = input(
    "lock-repository",
    "Ambiguous-Interactive/ambiguous-organization-build-lock"
  );
  const stateBranch = input("state-branch", STATE_BRANCH);
  validateLockName(lockName);
  const operation = input("operation", "reap");
  authorizeCaller({ lockName, lockRepository, stateBranch, mode: MODE, operation });
  const lockRepo = parseRepository(lockRepository);
  const holderIdSuffix = holderIdSuffixInput();
  const releaseRetryDeadlineSeconds = releaseRetryDeadlineInput();
  // Status reads public lock state only. It mints no token, so it cannot write.
  const readOnlyStatus = MODE === "reap" && operation === STATUS_OPERATION;
  const token = readOnlyStatus ? null : credential(lockRepo);
  const resourceReportResolution = MODE === "release"
    ? resolveReleaseReport({
      resourceSafe: rawInput("resource-safe"),
      cleanupStatus: rawInput("resource-cleanup-status"),
      health: rawInput("resource-health"),
      reason: rawInput("resource-reason")
    })
    : {
      report: parseReleaseReport({
        resourceSafe: rawInput("resource-safe"),
        cleanupStatus: rawInput("resource-cleanup-status"),
        health: rawInput("resource-health"),
        reason: rawInput("resource-reason")
      }),
      degraded: false,
      validationError: ""
    };
  const resourceReport = resourceReportResolution.report;
  applyApiRetryInputs();
  return {
    token,
    readerToken: readerCredentialRequired(MODE, operation) ? readerCredential(lockRepo.owner) : null,
    lockName,
    holderIdSuffix,
    targetHolderId: MODE === "release" ? input("holder-id") : "",
    runnerId: input("runner-id"),
    checkRunId: jobCheckRunId(),
    githubToken: input("github-token"),
    pullRequestNumber: input("pull-request-number"),
    expectedHeadSha: input("expected-head-sha"),
    resourceSafe: resourceReport.cleanupStatus === "confirmed",
    resourceReport,
    resourceReportDegraded: resourceReportResolution.degraded,
    resourceReportValidationError: resourceReportResolution.validationError,
    operation,
    reservationId: input("reservation-id"),
    incidentId: input("incident-id"),
    portalCleanupConfirmed: booleanInput("portal-cleanup-confirmed", false),
    lockRepository,
    lockRepo,
    stateBranch,
    statePath: `locks/${lockName}.json`,
    configPath: `locks/${lockName}.config.json`,
    timeoutMinutes: integerInput("timeout-minutes", 180),
    leaseMinutes: integerInput("lease-minutes", 240),
    pollSeconds: integerInput("poll-seconds", 15),
    requireResourceLifecycle: booleanInput("require-resource-lifecycle", false),
    minimumReleaseCooldownSeconds: nonNegativeIntegerInput(
      "minimum-release-cooldown-seconds",
      0,
      86400
    ),
    releaseRetryDeadlineSeconds,
    registerPostCleanup: process.env.BUILD_LOCK_REGISTER_POST_CLEANUP === "1"
  };
}

async function run() {
  try {
    if (MODE === "post-cleanup") {
      await runPostCleanup();
      return;
    }

    const cfg = config();
    if (MODE === "acquire") {
      await acquire(cfg);
    } else if (MODE === "release") {
      await release(cfg);
    } else if (MODE === "reap") {
      await reap(cfg);
    } else {
      throw new Error(`Unknown BUILD_LOCK_MODE: ${MODE}`);
    }
  } catch (error) {
    const message = oneLine(error.message);
    console.log("::endgroup::");
    console.error(`::error::${workflowCommandData(message)}`);
    appendSummary(`Build lock action failed: ${message}`);
    process.exit(1);
  }
}

if (require.main === module) {
  run();
}

module.exports = {
  acquire,
  acquirePollDelayMs,
  api,
  authorizeCaller,
  boundedRetryDelayMs,
  cleanupIdentity,
  collectPeerTimeline,
  config,
  createAppJwt,
  createGitHubAppAuth,
  credential,
  dedupeQueueEntries,
  emptyState,
  evaluateStale,
  installAcquireSignalCleanup,
  isRetryableResponse,
  normalizeState,
  parseReleaseReport,
  peerTimelineEvents,
  postCleanup,
  queueEntryIsFinished,
  readLockConfig,
  readerCredential,
  readerCredentialRequired,
  reaperEvidenceToken,
  readState,
  release,
  releaseRetryApiOptions,
  reap,
  reapDeadlineBudgets,
  reportLockStatus,
  resolveCurrentJob,
  resolveReleaseReport,
  run,
  runCancellationCleanup,
  runPostCleanup,
  selectEligibleQueueEntries,
  summaryCell,
  workflowCommandData,
  writeState
};
