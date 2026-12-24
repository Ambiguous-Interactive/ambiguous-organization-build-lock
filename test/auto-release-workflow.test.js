const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const workflowPath = path.join(__dirname, "..", ".github", "workflows", "auto-release.yml");
const releaseScriptPath = path.join(__dirname, "..", "tools", "workflows", "auto-release.sh");
const authorizationScriptPath = path.join(
  __dirname,
  "..",
  "tools",
  "workflows",
  "open-release-authorization-pr.sh"
);
const releaseConfigPath = path.join(__dirname, "..", ".releaserc.json");
const credentialedGitHubTokenUser = new RegExp("x-access-" + "token", "i");

test("auto release workflow is scheduled and uses semantic-release", () => {
  const text = fs.readFileSync(workflowPath, "utf8");
  const script = fs.readFileSync(releaseScriptPath, "utf8");

  assert.match(text, /^\s*name:\s*Auto release\s*$/m);
  assert.match(text, /^\s*-\s*cron:\s*"0 9 \* \* 1"\s*$/m);
  assert.match(text, /^\s*workflow_dispatch:\s*$/m);
  assert.match(text, /^  release:\n(?:    name: [^\n]+\n)?    if: github\.ref == 'refs\/heads\/main' && github\.ref_protected$/m);
  assert.match(text, /^\s*concurrency:\s*$/m);
  assert.match(text, /^\s*group:\s*auto-release\s*$/m);
  assert.match(text, /^\s*cancel-in-progress:\s*false\s*$/m);
  assert.match(text, /^\s*uses:\s*cycjimmy\/semantic-release-action@[a-f0-9]{40}\s+#\s+v[0-9.]+\s*$/m);
  assert.match(text, /^\s*contents:\s*write\s*$/m);
  assert.match(text, /^\s*issues:\s*write\s*$/m);
  assert.match(text, /^\s*pull-requests:\s*write\s*$/m);
  assert.match(text, /^\s*actions:\s*write\s*$/m);
  assert.match(text, /new_release_published\s*==\s*'true'/);
  assert.match(text, /new_release_major_version\s*==\s*'1'/);
  assert.match(text, /run: bash tools\/workflows\/auto-release\.sh/);
  assert.match(text, /run: bash tools\/workflows\/report-nonconventional-commits\.sh/);
  assert.match(text, /if: steps\.semantic\.outputs\.new_release_published != 'true'\n\s+run: bash tools\/workflows\/report-nonconventional-commits\.sh/);
  assert.match(text, /new_release_published != 'true'/);
  assert.match(text, /run: bash tools\/workflows\/open-release-authorization-pr\.sh/);
  assert.match(text, /uses: actions\/create-github-app-token@[a-f0-9]{40}\s+#\s+v[0-9.]+\s*$/m);
  assert.match(text, /app-id: \$\{\{ secrets\.BUILD_LOCK_APP_ID \}\}/);
  assert.match(text, /private-key: \$\{\{ secrets\.BUILD_LOCK_APP_PRIVATE_KEY \}\}/);
  assert.match(text, /repositories: ambiguous-organization-build-lock/);
  assert.match(text, /RELEASE_VERSION: \$\{\{ steps\.semantic\.outputs\.new_release_version \}\}/);
  assert.match(text, /RELEASE_AUTHORIZATION: \$\{\{ steps\.release-token\.outputs\.token \}\}/);
  assert.match(text, /GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  assert.match(script, /git config user\.name "github-actions\[bot\]"/);
  assert.match(script, /git config user\.email "41898282\+github-actions\[bot\]@users\.noreply\.github\.com"/);
  assert.match(script, /git tag -fa v1/m);
  assert.match(script, /git push --force origin refs\/tags\/v1:refs\/tags\/v1/);
  assert.doesNotMatch(text + script, credentialedGitHubTokenUser);
  assert.doesNotMatch(text + script, /https:\/\/[^\n]*\$\{\{\s*secrets\./);
});

test("release authorization stays a reviewed human merge decision", () => {
  const workflowText = fs.readFileSync(workflowPath, "utf8");
  const script = fs.readFileSync(authorizationScriptPath, "utf8");

  assert.match(script, /^set -euo pipefail$/m);
  assert.match(script, /RELEASE_VERSION="\$\{RELEASE_VERSION:-\}"/);
  assert.match(script, /gh api "repos\/\$\{GITHUB_REPOSITORY\}\/releases\?per_page=30"/);
  assert.match(script, /draft == false and \.prerelease == false/);
  assert.match(script, /split\("\."\) \| map\(tonumber\)/);
  // Discovery examines only the newest published release. A superseded
  // release that was never authorized must never be re-offered.
  assert.match(script, /\.\[0\]\.tag_name/);
  assert.doesNotMatch(script, /unexamined_tags/);
  assert.doesNotMatch(script, /while IFS= read -r tag/);
  assert.match(script, /Could not list published releases for authorization discovery\./);
  assert.match(script, /refusing to claim the newest published release is authorized/);
  assert.doesNotMatch(script, /Every published release is already authorized\./);
  assert.match(workflowText, /^\s*fetch-depth: 0$/m);
  assert.match(script, /git fetch --no-prune --force origin "refs\/tags\/v\$\{RELEASE_VERSION\}:/);
  assert.match(script, /git rev-parse --verify "refs\/tags\/v\$\{RELEASE_VERSION\}\^\{commit\}"/);
  assert.match(script, /RELEASE_VERSION="\$\{newest_tag#v\}"/);
  assert.doesNotMatch(script, /git rev-parse (?:--verify )?"v/);
  assert.match(script, /\^\[a-f0-9\]\{40\}\$/m);
  assert.match(script, /approvedLockShas/);
  assert.match(script, /approvedReturnShas/);
  assert.match(script, /is already authorized/);
  assert.match(script, /GH_TOKEN: process\.env\.RELEASE_AUTHORIZATION/);
  assert.match(script, /\$\{RELEASE_AUTHORIZATION:\?RELEASE_AUTHORIZATION is required\}/);
  assert.doesNotMatch(script, /git push (?:--force |origin --delete )/);
  assert.equal(script.match(/\bgit push\b/g)?.length, 1);
  assert.ok(script.includes('--force-with-lease="${branch_ref}:" origin "${offer_sha}:${branch_ref}"'));
  assert.doesNotMatch(script, /--delete|origin ":\$\{branch_ref\}"|--method DELETE/);
  assert.match(script, /refused the authorization draft/);
  assert.match(script, /git checkout -B "\$\{branch\}" "\$\{main_sha\}"/);
  assert.match(script, /before any file mutation/);
  assert.match(script, /git commit -m "chore: authorize v\$\{RELEASE_VERSION\} adoption"/);
  assert.match(script, /"POST", "--include", "--input", "-"/);
  assert.match(script, /"GET", "-f", "state=all"/);
  assert.match(script, /base: "main", draft: true/);
  assert.match(script, /mark .*ready/i);
  assert.doesNotMatch(script, /gh pr |markPullRequestReadyForReview|convertPullRequestToDraft/);
  assert.match(script, /gh workflow run "Build lock CI" --ref "\$\{branch\}"/);
  assert.match(script, /merge = the authorization decision/);
  assert.match(script, /credential-bearing return path/);
  assert.match(workflowText, /Open release authorization pull request/);
  assert.doesNotMatch(script, /gh pr merge/);
  assert.doesNotMatch(script, credentialedGitHubTokenUser);
  assert.doesNotMatch(script, /https:\/\/[^\n]*\$\{\{\s*secrets\./);
  const rawTokenUse = script.match(/^\s*(?:(?!GH_TOKEN).)*token/gim) || [];
  assert.deepEqual(rawTokenUse, []);
  const checkoutLine = script.match(/git checkout -B "\$\{branch\}".*/)[0];
  const mutationLine = script.indexOf('\nrelease_record "${previous_sha}"\n');
  assert.notEqual(mutationLine, -1);
  assert.ok(script.indexOf(checkoutLine) < mutationLine, "branch checkout must precede policy mutation");
});

test("authorization opens on every run so a failed attempt is retried", () => {
  const workflowText = fs.readFileSync(workflowPath, "utf8");
  const stepStart = workflowText.indexOf("Open release authorization pull request");
  const stepEnd = workflowText.indexOf("run: bash tools/workflows/open-release-authorization-pr.sh");
  assert.notEqual(stepStart, -1);
  assert.notEqual(stepEnd, -1);
  const stepHeader = workflowText.slice(stepStart, stepEnd);
  assert.doesNotMatch(stepHeader, /^\s*if:/m);
  assert.doesNotMatch(stepHeader, /new_release_published/);
  assert.ok(workflowText.slice(stepEnd).includes(
    "PUBLISHED_RELEASE_SHA: ${{ steps.semantic.outputs.new_release_published == 'true' && github.sha || '' }}"
  ));
});

test("semantic-release never comments on referenced issues", () => {
  const config = JSON.parse(fs.readFileSync(releaseConfigPath, "utf8"));

  // Squash-merge bodies legitimately reference consumer-repository issue
  // numbers. A success comment would post false release linkage on local
  // issues and hard-fail the release when a number exists only in a
  // consumer repository (issue #244, run 34191956733).
  // `successCommentCondition: false` skips the whole comment step before
  // any issue lookup runs; `successComment: false` works too but is a
  // documented deprecation in @semantic-release/github v12.
  assert.deepEqual(config.plugins, [
    "@semantic-release/commit-analyzer",
    "@semantic-release/release-notes-generator",
    [
      "@semantic-release/github",
      {
        successCommentCondition: false,
        releasedLabels: false
      }
    ]
  ]);
});
