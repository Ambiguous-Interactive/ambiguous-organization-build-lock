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
# With an expected previous SHA, recheck the checkout and prepare both files.
release_record() {
  node - "${policy_path}" "${facts_path}" "${release_sha}" "v${RELEASE_VERSION}" "${recorded_tag}" "${main_sha}" "${1:-}" <<'EOF'
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const [policyPath, factsPath, releaseSha, tag, recordedTag, mainSha, expectedPrevious] = process.argv.slice(2);
function readMainFile(file) {
  const bytes = fs.readFileSync(file);
  if (!bytes.equals(execFileSync("git", ["cat-file", "blob", mainSha + ":" + file]))) {
    throw new Error(file + " must match the reviewed commit on main.");
  }
  return bytes;
}
const policy = JSON.parse(readMainFile(policyPath).toString("utf8"));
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
  "tag", "--list", "--sort=-version:refname", "--format=%(refname:strip=2) %(objectname) %(*objectname)", "v*"
], { encoding: "utf8" });
const approved = new Set(policy.approvedLockShas);
let latest;
let proposed;
for (const line of tags.split("\n")) {
  const [name, object, peeled] = line.split(" ");
  const sha = peeled || object;
  if (!approved.has(sha) && sha !== releaseSha) continue;
  if (!/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(name)) continue;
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
  fs.writeFileSync(policyPath, render(policy));
  fs.writeFileSync(factsPath, render(facts));
}
EOF
}

# Every read of the reviewed policy in this script is a decision made from a
# file it cannot read, and one of them is a file it writes back. Node replaces
# every byte it cannot decode with U+FFFD, three bytes long, so a lossy read
# could both answer wrongly and commit a destroyed byte in the pull request.
# The check runs twice. The first call guards the authorization decision. The
# second guards the file the rewrite writes, because the checkout that cuts
# the branch replaces the working tree.
# A byte order mark is valid UTF-8, so this check does not care about one.
# `JSON.parse` rejects it, as it always has. Node and all three Go analyzers
# reject a marked policy too.
check_policy_readable() {
  if node - "${policy_path}" <<'EOF'
const fs = require("node:fs");
const { TextDecoder } = require("node:util");
try {
  new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(process.argv[2]));
} catch {
  process.exit(1);
}
EOF
  then
    return 0
  fi
  echo "::error::${policy_path} is not valid UTF-8; refusing to authorize a release from a policy this script cannot read." >&2
  exit 1
}

if [[ ! -f "${policy_path}" ]]; then
  echo "::error::Missing ${policy_path}." >&2
  exit 1
fi

verify_main
check_policy_readable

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
recorded_tag="$(jq -ser '
  select(length == 1) | .[0].publishedRelease.tag | strings |
  select(test("^v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\z"))
' "${facts_path}" 2>/dev/null)" || {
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

previous_sha="$(release_record)"
verify_main
if [[ "${previous_sha}" == "${release_sha}" ]]; then
  echo "Release ${RELEASE_VERSION} (${release_sha}) is already authorized."
  exit 0
fi

changed_files="$(git diff --name-only "${previous_sha}" "${release_sha}" -- .github/actions .github/dist)"
if [[ -z "${changed_files}" ]]; then
  changed_files="None; the public action and runtime surface is unchanged."
fi

branch="release-authorization/v${RELEASE_VERSION}"
open_prs="$(gh pr list --head "${branch}" --state open --json number --jq length)"
if [[ "${open_prs}" != "0" ]]; then
  echo "An authorization pull request for ${RELEASE_VERSION} is already open."
  exit 0
fi
# A closed-without-merge authorization pull request is a declined release.
# Re-offering it would override that reviewed decision.
declined_prs="$(gh pr list --head "${branch}" --state closed --json state --jq '[.[] | select(.state == "CLOSED")] | length')"
if [[ "${declined_prs}" != "0" ]]; then
  echo "A prior authorization pull request for ${RELEASE_VERSION} was closed without merging; not re-offering."
  exit 0
fi

git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
# Branch from the verified main commit before any file mutation.
git checkout -B "${branch}" "${main_sha}"
# Check the policy again after checkout and exclude unrelated staged work.
check_policy_readable
if ! git diff --cached --quiet "${main_sha}"; then
  echo "::error::The index must match the reviewed commit on main." >&2
  exit 1
fi

release_record "${previous_sha}"

git add "${policy_path}" "${facts_path}"
git commit -m "chore: authorize v${RELEASE_VERSION} adoption"
# A previous run can stop between the push and PR creation. Reuse only
# the same offer on the same base. Never replace a branch during recovery.
branch_ref="refs/heads/${branch}"
offer_sha="$(git rev-parse --verify HEAD)"
created_here=false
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
else
  # The empty lease requires an absent ref. An identical commit that is
  # already up to date does not give this attempt permission to delete it.
  verify_main
  pushed="$(git push --porcelain --no-follow-tags --force-with-lease="${branch_ref}:" origin "${offer_sha}:${branch_ref}")"
  if grep -Fq $'*\t'"${offer_sha}:${branch_ref}"$'\t' <<<"${pushed}"; then
    created_here=true
  fi
fi

verify_offer_head() {
  local remote
  verify_main
  if ! remote="$(git ls-remote --refs origin "${branch_ref}")" ||
    [[ "${remote}" != "${offer_sha}"$'\t'"${branch_ref}" ]]; then
    echo "::error::Cannot confirm the authorization branch tip. Check the offer before retrying." >&2
    exit 1
  fi
}

body_file="$(mktemp)"
trap 'rm -f "${body_file}"' EXIT
cat > "${body_file}" <<EOF
Authorize release v${RELEASE_VERSION} at ${release_sha} for consumer pins.

## Review before merge (merge = the authorization decision)

- Compare ${release_sha} with the commit from the original publishing run.
- Diff to review: https://github.com/${GITHUB_REPOSITORY}/compare/${previous_sha}...${release_sha}
- Public action and runtime files changed:
\`\`\`
${changed_files}
\`\`\`
- If the diff touches \`return-unity-license\` or its runtime, review the credential-bearing return path first.

Merging adds ${release_sha} to \`approvedLockShas\` and \`approvedReturnShas\` in \`${policy_path}\`.
It updates \`publishedRelease\` in \`${facts_path}\`. Darwin return approval stays unchanged.
EOF

# The repository may block the workflow identity from opening pull requests.
# Open the pull request with the reviewed writer App identity instead, and
# remove only a new, unchanged branch after a confirmed failure.
verify_offer_head
if ! GH_TOKEN="${RELEASE_AUTHORIZATION:?RELEASE_AUTHORIZATION is required}" gh pr create \
  --base main \
  --head "${branch}" \
  --title "Authorize v${RELEASE_VERSION} release adoption" \
  --body-file "${body_file}"; then
  # Creation can also fail after the pull request was created server-side.
  # Only delete the branch when no pull request uses it, and say so when the
  # deletion itself fails.
  open_prs="$(gh pr list --head "${branch}" --state open --json number --jq length)"
  if [[ "${open_prs}" == "0" && "${created_here}" == true ]]; then
    if ! git push --no-follow-tags --force-with-lease="${branch_ref}:${offer_sha}" origin ":${branch_ref}" >/dev/null 2>&1; then
      echo "::warning::Could not delete the unreviewed branch ${branch}." >&2
    fi
  else
    echo "::warning::An offer or branch already exists. Keeping ${branch}." >&2
  fi
  echo "::error::Could not open the authorization pull request." >&2
  exit 1
fi

# Bot-created pull requests do not start hosted checks on their own. Dispatch
# the required workflow on the branch so the pull request shows real results.
verify_offer_head
gh workflow run "Build lock CI" --ref "${branch}" \
  || echo "::warning::Build lock CI dispatch failed; run it on ${branch} before merge."
