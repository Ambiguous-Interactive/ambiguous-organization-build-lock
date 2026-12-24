#!/usr/bin/env bash
set -euo pipefail

# Open the reviewed pull request that authorizes a published release for
# consumer pins. Merging that pull request is the human authorization
# decision; this script never merges, edits the live policy on main, or
# approves anything by itself.

RELEASE_VERSION="${RELEASE_VERSION:-}"
GITHUB_REPOSITORY="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
policy_path="unity-enrollment-policy.json"
facts_path="docs/operations-facts.json"

# Check the live main ref. A local tracking ref can be stale.
main_sha="$(git rev-parse --verify 'HEAD^{commit}')"
verify_main() {
  local remote
  if [[ "${GITHUB_REF:-refs/heads/main}" != refs/heads/main || "${GITHUB_SHA:-${main_sha}}" != "${main_sha}" ]] ||
    ! remote="$(git ls-remote --refs origin refs/heads/main)" ||
    [[ "${remote}" != "${main_sha}"$'\trefs/heads/main' ]]; then
    echo "::error::Cannot confirm the workflow checkout is current on main. Retry from the latest main commit." >&2
    exit 1
  fi
}

# Check the same reviewed target as the consumer repin before any success.
# Prepare both files or compare the committed offer with the same expected bytes.
release_record() {
  node - "${policy_path}" "${facts_path}" "${release_sha:-}" "v${RELEASE_VERSION}" "${recorded_tag:-}" "${main_sha}" "${1:-}" "${2:-}" <<'EOF'
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const [policyPath, factsPath, releaseSha, tag, recordedTag, mainSha, expectedPrevious, offer] = process.argv.slice(2);
const git = (...args) => execFileSync("git", ["--no-replace-objects", ...args]);
// Check both paths before discovery and again after branch checkout.
// Hold the checked files open. Never truncate a path on open.
const inputs = new Map();
function checkFile(file, fd) {
  if (!fs.lstatSync("docs", { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(factsPath + " requires docs to be a real directory.");
  }
  const path = fs.lstatSync(file, { bigint: true });
  const opened = fd === undefined ? path : fs.fstatSync(fd, { bigint: true });
  if (!path.isFile() || opened.nlink !== 1n || path.dev !== opened.dev || path.ino !== opened.ino) {
    throw new Error(file + " must be a regular file with one link.");
  }
}
if (!offer) {
  const mode = expectedPrevious && expectedPrevious !== "inspect" ? fs.constants.O_RDWR : fs.constants.O_RDONLY;
  for (const file of [policyPath, factsPath]) {
    checkFile(file);
    const fd = fs.openSync(file, mode | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    checkFile(file, fd);
    inputs.set(file, { fd, bytes: fs.readFileSync(fd) });
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(inputs.get(policyPath).bytes);
  } catch {
    throw new Error(policyPath + " is not valid UTF-8.");
  }
  if (expectedPrevious === "inspect") process.exit(0);
}
function readMainFile(file) {
  const bytes = git("cat-file", "blob", mainSha + ":" + file);
  if (!offer && !bytes.equals(inputs.get(file).bytes)) {
    throw new Error(file + " must match the reviewed commit on main.");
  }
  return bytes;
}
const policyText = readMainFile(policyPath).toString("utf8");
const policy = JSON.parse(policyText);
// Ignore JSON spacing and equivalent string escapes. Keep every field
// and number so duplicate keys and rounded values cannot disappear.
const compact = policyText.replace(/"(?:[^"\\]|\\.)*"|[ \t\r\n]+/g,
  part => part.startsWith('"') ? JSON.stringify(JSON.parse(part)) : "");
if (compact !== JSON.stringify(policy)) {
  throw new Error(policyPath + " must allow a lossless JSON rewrite.");
}
const keys = ["approvedLockShas", "approvedReturnShas"];
for (const key of keys) {
  if (!Array.isArray(policy[key]) ||
      !policy[key].every((sha) => typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha))) {
    throw new Error(`${key} must contain full commit SHAs.`);
  }
}

// The full checkout includes all tags. A policy can include untagged
// commits and older lock-only entries. Ignore the order of its arrays.
const tags = execFileSync("git", [
  "tag", "--list", "--sort=-version:refname",
  "--format=%(refname:strip=2) %(objectname) %(*objectname) %(objecttype) %(*objecttype) %(object) %(type)", "v*"
], { encoding: "utf8" });
const approved = new Set(policy.approvedLockShas);
let latest;
let proposed;
for (const line of tags.split("\n")) {
  const [name, object, peeled, type, peeledType, target, targetType] = line.split(" ");
  if (!/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(name)) continue;
  // Some Git versions peel nested tags. Check the direct target too.
  const annotated = type === "tag" && targetType === "commit" && peeledType === "commit" && target === peeled;
  if (type !== "commit" && !annotated) {
    throw new Error("Every stable release tag must identify a commit.");
  }
  const sha = annotated ? target : object;
  if (!approved.has(sha) && sha !== releaseSha) continue;
  // Git and the consumer version sort can disagree on leading zeros.
  // Check every relevant tag, including those below the first match.
  if (/[v.]0[0-9]/.test(name)) {
    throw new Error(`${factsPath} cannot select a release with leading zeros in tag ${name}.`);
  }
  proposed ??= { tag: name, commit: sha };
  if (approved.has(sha)) latest ??= { tag: name, commit: sha };
}
if (!latest || !policy.approvedReturnShas.includes(latest.commit)) {
  throw new Error("The newest tagged lock approval must also be in approvedReturnShas.");
}

const bytes = readMainFile(factsPath);
const render = (value) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
let facts;
try {
  facts = JSON.parse(bytes.toString("utf8"));
} catch {
  throw new Error(`${factsPath} must contain valid JSON.`);
}
const prior = facts?.publishedRelease;
// Do not replace invalid bytes, drop duplicate fields or round unrelated numbers.
if (!render(facts).equals(bytes) || prior?.commit !== latest.commit || prior.tag !== latest.tag ||
    recordedTag !== latest.tag || (expectedPrevious && expectedPrevious !== latest.commit)) {
  throw new Error(`${factsPath} must be lossless and match the newest authorized release.`);
}
// Approval applies to a commit. A higher tag on that commit would
// select another version for consumers as soon as the PR merges.
if (proposed.tag !== tag || proposed.commit !== releaseSha) {
  throw new Error(`${factsPath} would disagree with the consumer target ${proposed.tag}.`);
}
// Walk back from the verified main commit. The same release can match
// both positions. A new release must follow the previous release commit.
const history = execFileSync("git", [
  "--no-replace-objects", "rev-list", "--first-parent", mainSha
], { encoding: "utf8" }).trimEnd().split("\n");
const position = history.indexOf(releaseSha);
if (position < 0 || history.indexOf(latest.commit) < position) {
  throw new Error("The releases must occur in order in the first-parent history of main.");
}
if (expectedPrevious || releaseSha !== latest.commit) {
  for (const key of keys) {
    if (policy[key].includes(releaseSha)) {
      throw new Error(`${releaseSha} is already listed in ${key}.`);
    }
  }
}
if (!expectedPrevious) {
  process.stdout.write(latest.commit);
} else {
  for (const key of keys) policy[key].push(releaseSha);
  prior.tag = tag;
  prior.commit = releaseSha;
  const files = [[policyPath, render(policy)], [factsPath, render(facts)]];
  if (offer) {
    // Check the actual commit. Filters and hooks can change the index.
    if (git("rev-list", "--parents", "-1", offer).toString().trim() !== offer + " " + mainSha ||
        !files.every(([file, bytes]) => git("ls-tree", offer, "--", file).toString().startsWith("100644 blob ") &&
          git("cat-file", "blob", offer + ":" + file).equals(bytes)) ||
        git("diff", "--name-only", mainSha, offer, "--", ".", ":!" + factsPath, ":!" + policyPath).length) {
      throw new Error("The commit does not match the current release offer on main.");
    }
  } else {
    for (const [file, bytes] of files) {
      const { fd } = inputs.get(file);
      checkFile(file, fd);
      if (fs.writeSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error("Incomplete release write.");
      fs.ftruncateSync(fd, bytes.length);
      fs.closeSync(fd);
    }
  }
}
EOF
}

verify_main
release_record inspect

# The step runs on every workflow run, not only when a release was just
# published. Without an explicit version, authorize the newest published
# release if the policy does not list it yet, so a failed run is retried by
# the next scheduled or manual run instead of staying silent. A superseded
# release that was never authorized is never re-offered.
if [[ -z "${RELEASE_VERSION}" ]]; then
  if ! newest_tag="$(gh api "repos/${GITHUB_REPOSITORY}/releases?per_page=30" \
    --jq '[.[] | select(.draft == false and .prerelease == false and (.tag_name | test("^v[0-9]+\\.[0-9]+\\.[0-9]+$")))] | sort_by(.tag_name | ltrimstr("v") | split(".") | map(tonumber)) | reverse | .[0].tag_name' | tr -d '"')"; then
    echo "::error::Could not list published releases for authorization discovery." >&2
    exit 1
  fi
  if [[ -z "${newest_tag}" || "${newest_tag}" == "null" ]]; then
    echo "No published release exists to authorize."
    exit 0
  fi
  RELEASE_VERSION="${newest_tag#v}"
fi

if [[ ! "${RELEASE_VERSION}" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo "::error::Expected a stable release version." >&2
  exit 1
fi
# A wildcard fetch can keep tags removed upstream. Require both exact refs.
# Read only the ref name here. The release check validates the full record.
recorded_tag="$(git cat-file blob "${main_sha}:${facts_path}" | jq -ser '
  select(length == 1) | .[0].publishedRelease.tag | strings |
  select(test("^v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\z"))
' 2>/dev/null)" || {
  echo "::error::Expected a stable release tag in ${facts_path}." >&2
  exit 1
}
# The release tag can be new to this checkout. If present, keep its
# commit for comparison. The major alias can move during publication.
checkout_sha="$(git tag --list --format='%(objectname)' "v${RELEASE_VERSION}")"
if [[ -n "${checkout_sha}" ]]; then
  checkout_sha="$(git rev-parse --verify "${checkout_sha}^{commit}")"
fi
if ! git fetch --no-prune --force origin "refs/tags/v${RELEASE_VERSION}:refs/tags/v${RELEASE_VERSION}" \
  "refs/tags/${recorded_tag}:refs/tags/${recorded_tag}" 'refs/tags/v*:refs/tags/v*' >/dev/null 2>&1; then
  echo "::error::Could not verify the published and recorded release tags on origin. Authorization is unconfirmed." >&2
  exit 1
fi
release_sha="$(git rev-parse --verify "refs/tags/v${RELEASE_VERSION}^{commit}" 2>/dev/null)" || {
  echo "::error::Could not resolve the newest published release tag; refusing to claim the newest published release is authorized." >&2
  exit 1
}
if [[ ! "${release_sha}" =~ ^[a-f0-9]{40}$ ]]; then
  echo "::error::Release commit is not a full SHA: ${release_sha}" >&2
  exit 1
fi
if [[ -n "${checkout_sha}" && "${checkout_sha}" != "${release_sha}" ]]; then
  echo "::error::The release tag v${RELEASE_VERSION} changed commits after checkout. Authorization is unconfirmed." >&2
  exit 1
fi
# A retry can run on a later commit. Only the publishing run supplies this SHA.
if [[ -n "${PUBLISHED_RELEASE_SHA:-}" && "${PUBLISHED_RELEASE_SHA}" != "${release_sha}" ]]; then
  echo "::error::The release tag v${RELEASE_VERSION} does not match the publishing workflow commit." >&2
  exit 1
fi

# A new alias can change the consumer target. Compare all stable tag
# objects from the full checkout. Ignore prereleases and the major alias.
stable_tags() {
  LC_ALL=C grep -E '^[0-9a-f]{40} refs/tags/v[0-9]+\.[0-9]+\.[0-9]+$' | LC_ALL=C sort
}
if ! expected_tags="$(git show-ref --tags | stable_tags)"; then
  echo "::error::Cannot read the stable release tags from the checkout." >&2
  exit 1
fi
verify_release_refs() {
  local refs
  verify_main
  if ! refs="$(git ls-remote --refs origin 'refs/tags/v*' | tr '\t' ' ' | stable_tags)" ||
    [[ "${refs}" != "${expected_tags}" ]]; then
    echo "::error::Cannot confirm the stable release tags. Check the inventory before retrying." >&2
    exit 1
  fi
}

previous_sha="$(release_record)"
verify_release_refs
if [[ "${previous_sha}" == "${release_sha}" ]]; then
  echo "Release ${RELEASE_VERSION} (${release_sha}) is already authorized."
  exit 0
fi

changed_files="$(git diff --name-only "${previous_sha}" "${release_sha}" -- .github/actions .github/dist)"
if [[ -z "${changed_files}" ]]; then
  changed_files="None; the public action and runtime surface is unchanged."
fi

branch="release-authorization/v${RELEASE_VERSION}"
branch_ref="refs/heads/${branch}"
verify_offer_head() {
  local remote
  verify_release_refs
  if ! remote="$(git ls-remote --refs origin "${branch_ref}")" ||
    [[ "${remote}" != "${offer_sha}"$'\t'"${branch_ref}" ]]; then
    echo "::error::Cannot confirm the authorization branch tip. Check the offer before retrying." >&2
    exit 1
  fi
}

# Use the same identity checks for discovery and the draft receipt.
# Keep response headers, bodies and CLI errors out of workflow logs.
authorization_pr() {
  node - "${1}" "${GITHUB_REPOSITORY}" "${branch}" "${main_sha}" "${offer_sha:-}" "${body_file:-}" <<'EOF'
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const [operation, repo, branch, base, tip, body] = process.argv.slice(2);
function check(condition) {
  if (!condition) throw new Error("Unconfirmed PR");
}
function request() {
  const create = operation === "create";
  const options = { encoding: "utf8" };
  const args = ["api", "repos/" + repo + "/pulls", "--method"];
  if (create) {
    args.push("POST", "--include", "--input", "-");
    options.env = { ...process.env, GH_TOKEN: process.env.RELEASE_AUTHORIZATION };
    options.input = JSON.stringify({
      title: "Authorize " + branch.split("/")[1] + " release adoption",
      head: branch, base: "main", draft: true, body: fs.readFileSync(body, "utf8")
    });
  } else {
    args.push("GET", "-f", "state=all", "-f", "head=" + repo.split("/")[0] + ":" + branch, "-f", "per_page=100");
  }
  const { stdout, status, error, signal } = spawnSync("gh", args, options);
  check(!error && !signal);
  let pr;
  if (create) {
    // gh api --include writes the status, headers, a blank line and the body.
    const header = /^HTTP\/[12](?:\.[01])? (201|401|403)(?: [^\r\n]*)?\r?\n(?:[\w-]+:[^\r\n]*\r?\n)*\r?\n/.exec(stdout);
    check(header);
    pr = JSON.parse(stdout.slice(header[0].length));
    if (header[1] !== "201") {
      check(status === 1 && typeof pr.message === "string" && pr.message.trim() &&
        (!("status" in pr) || pr.status === header[1] || pr.status === Number(header[1])) &&
        (!("documentation_url" in pr) || typeof pr.documentation_url === "string") &&
        Object.keys(pr).every(key => ["message", "documentation_url", "status"].includes(key)));
      return "refused";
    }
    check(status === 0);
  } else {
    const rows = JSON.parse(stdout);
    // A single release branch can have at most one decision. Refuse a full or ambiguous page.
    check(status === 0 && Array.isArray(rows) && rows.length <= 1);
    if (!rows.length) return "none";
    [pr] = rows;
  }
  check(Number.isSafeInteger(pr.number) && pr.number > 0 &&
    pr.html_url === "https://github.com/" + repo + "/pull/" + pr.number &&
    pr.user.id === 302719301 && pr.user.login === "ambiguous-build-lock-automation[bot]" &&
    pr.head.repo.full_name === repo && pr.head.ref === branch &&
    pr.base.repo.full_name === repo && pr.base.ref === "main" &&
    [pr.head.sha, pr.base.sha].every(sha => typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha)) &&
    typeof pr.draft === "boolean" && pr.merged_at === null && (!("merged" in pr) || pr.merged === false));
  if (!create && pr.state === "closed") return "declined";
  check(pr.state === "open" && pr.base.sha === base);
  if (!create) return pr.head.sha;
  check(pr.draft && pr.head.sha === tip);
  return pr.html_url;
}
try {
  process.stdout.write(request());
} catch {
  process.exitCode = 1;
}
EOF
}

if ! existing_pr="$(authorization_pr list)"; then
  echo "::error::Cannot verify release authorization PR history. Check the offer before retrying." >&2
  exit 1
fi
if [[ "${existing_pr}" == declined ]]; then
  echo "A prior authorization pull request for ${RELEASE_VERSION} was closed without merging; not re-offering."
  exit 0
fi
if [[ "${existing_pr}" != none ]]; then
  offer_sha="${existing_pr}"
  verify_offer_head
  git fetch --no-prune --no-tags origin "${branch_ref}"
  release_record "${previous_sha}" "${offer_sha}"
  verify_offer_head
  echo "An authorization pull request for ${RELEASE_VERSION} is already open."
  exit 0
fi

: "${RELEASE_AUTHORIZATION:?RELEASE_AUTHORIZATION is required}"
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
# Branch from the verified main commit before any file mutation.
git checkout -B "${branch}" "${main_sha}"
# Exclude unrelated staged work before the second file check.
if ! git diff --cached --quiet "${main_sha}"; then
  echo "::error::The index must match the reviewed commit on main." >&2
  exit 1
fi

release_record "${previous_sha}"

git add "${policy_path}" "${facts_path}"
git commit -m "chore: authorize v${RELEASE_VERSION} adoption"

offer_failure() {
  echo "::error::$1" >&2
  echo "Check ${branch_ref} against the expected commit ${offer_sha}." >&2
  echo "Confirm the branch owner and check for a draft before manual recovery." >&2
  echo "If no PR exists and the offer still matches, retry Auto release from current main." >&2
  exit 1
}

# A previous run can stop between the push and PR creation. Reuse only
# the same offer on the same base. Never replace a branch during recovery.
offer_sha="$(git rev-parse --verify HEAD)"
release_record "${previous_sha}" "${offer_sha}"
existing="$(git ls-remote --refs origin "${branch_ref}")"
if [[ -n "${existing}" ]]; then
  git fetch --no-prune --no-tags origin "${branch_ref}"
  retry_sha="$(git rev-parse --verify 'FETCH_HEAD^{commit}')"
  if [[ "${existing}" != "${retry_sha}"$'\t'"${branch_ref}" ]]; then
    echo "::error::The authorization branch changed during recovery." >&2
    exit 1
  fi
  # Compare the raw tree, parents, identities and message. Only the
  # author and committer times can differ between attempts.
  node - "${offer_sha}" "${retry_sha}" <<'EOF'
const { execFileSync } = require("node:child_process");
function comparable(sha) {
  const bytes = execFileSync("git", ["cat-file", "commit", sha]);
  const lines = bytes.toString("latin1").split("\n");
  for (const [index, field] of [[2, "author"], [3, "committer"]]) {
    const identity = /^(author|committer) (.*>) [0-9]+ [+-][0-9]{4}$/.exec(lines[index]);
    if (identity?.[1] !== field) throw new Error("Unexpected authorization commit headers.");
    lines[index] = identity[2];
  }
  return lines.join("\n");
}
if (comparable(process.argv[2]) !== comparable(process.argv[3])) {
  throw new Error("The existing branch does not match the proposed authorization. Check it before retrying.");
}
EOF
  offer_sha="${retry_sha}"
fi

# Finish local draft preparation before creating a remote branch.
body_file="$(mktemp)"
trap 'rm -f "${body_file}"' EXIT
cat > "${body_file}" <<EOF
Authorize release v${RELEASE_VERSION} at ${release_sha} for consumer pins.

## Review before merge (merge = the authorization decision)

- Compare ${release_sha} with the commit from the original publishing run.
- Verify both release tags, the current main commit, and the changes below.
- Check Build lock CI on this head. Mark this draft ready only after review.
- Keep a stale offer in draft. Closing without merge declines this release.
- Diff to review: https://github.com/${GITHUB_REPOSITORY}/compare/${previous_sha}...${release_sha}
- Public action and runtime files changed:
\`\`\`
${changed_files}
\`\`\`
- If the diff touches \`return-unity-license\` or its runtime, review the credential-bearing return path first.

Merging adds ${release_sha} to \`approvedLockShas\` and \`approvedReturnShas\` in \`${policy_path}\`.
It updates \`publishedRelease\` in \`${facts_path}\`. Darwin return approval stays unchanged.
EOF

if [[ -z "${existing}" ]]; then
  # The empty lease requires an absent ref. Never delete the branch.
  # Another draft can start using this commit after any PR lookup.
  verify_release_refs
  echo "Preparing to push ${branch_ref} at ${offer_sha}."
  if ! git push --no-follow-tags --force-with-lease="${branch_ref}:" origin "${offer_sha}:${branch_ref}" >/dev/null 2>&1; then
    offer_failure "Cannot confirm the authorization branch push."
  fi
  echo "Push acknowledged for ${branch_ref} at ${offer_sha}."
fi

# Only a reviewer marks the draft ready. A lost response can hide an
# accepted PR, even if the next listing still shows no PR.
(verify_offer_head) || offer_failure "Cannot verify the offer before draft creation."
if ! receipt="$(authorization_pr create)"; then
  offer_failure "Cannot verify the authorization draft. Keep the branch for review."
fi
if [[ "${receipt}" == refused ]]; then
  offer_failure "GitHub refused the authorization draft. Check writer access. Keep the branch for review."
fi

echo "Authorization draft: ${receipt}"
(verify_offer_head) || offer_failure "Cannot verify the offer after draft creation."
gh workflow run "Build lock CI" --ref "${branch}" \
  || echo "::warning::Build lock CI dispatch failed; run it on ${branch} before merge."
