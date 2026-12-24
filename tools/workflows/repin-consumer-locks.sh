#!/usr/bin/env bash
set -euo pipefail

# Open reviewed pull requests that repin consumer lock action references to
# the newest authorized release. A single consumer gets a manual review
# and merge. Fleet runs request auto-merge once per new offer. Never reopen
# a declined offer, force-push or edit a default branch.

# The reviewed enrollment policy that drives scope and repin exceptions.
# REPIN_POLICY_PATH overrides it for tests.
policy_path="${REPIN_POLICY_PATH:-unity-enrollment-policy.json}"
lock_repository_prefix="Ambiguous-Interactive/ambiguous-organization-build-lock/"

# Both the token and the write loop use the same selection. Capture
# the complete list before using any row. Bash does not propagate the
# status of a failed producer through process substitution.
selected_consumers() {
  local rows
  if ! rows="$(jq -er --arg selected "${REPIN_REPOSITORY:?REPIN_REPOSITORY is required}" '
    [.repositories[] | select($selected == "all" or .repository == $selected)]
    | if length == 0 or ($selected != "all" and length != 1)
      then error("Specify an enrolled owner/repository or all.")
      else .[] | [.repository, .defaultBranch] | @tsv end
  ' "${policy_path}")" || [ -z "${rows}" ]; then
    echo "Cannot select the reviewed repositories." >&2
    return 1
  fi
  printf '%s\n' "${rows}"
}

resolve_scope() {
  # Checkout follows main. Reject a stale dispatch or rerun before minting.
  local head
  head="$(git rev-parse --verify HEAD)"
  if [ "${head}" != "${GITHUB_SHA:?GITHUB_SHA is required}" ]; then
    echo "The checked out policy no longer matches the run commit." >&2
    exit 1
  fi
  go run ./cmd/audit-unity-enrollment \
    --policy "${policy_path}" \
    --validate-policy-only
  local count
  count="$(jq -er '.repositories | length' "${policy_path}")"
  if [ "${count}" -lt 6 ]; then
    echo "The Unity enrollment baseline is incomplete." >&2
    exit 1
  fi
  local repositories
  repositories="$(selected_consumers | cut -f1 | cut -d/ -f2 |
    LC_ALL=C sort |
    paste -sd, -)"
  if [ -z "${repositories}" ]; then
    echo "The Unity enrollment repin scope is empty." >&2
    exit 1
  fi
  echo "repositories=${repositories}" >> "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
}

resolve_repin_target() {
  # The repin target is the newest authorized release, never the newest
  # published release. Authorization is the human merge of the release
  # authorization pull request, so the target must resolve to a reviewed
  # release tag that both allowlists approve.
  # The reviewed record stops a missing or moved tag from rolling
  # consumers back to an older release. Require the exact remote ref.
  local recorded tag_ref
  local record_pattern=$'^[0-9a-f]{40}\tv[0-9]+[.][0-9]+[.][0-9]+$'
  if ! recorded="$(jq -ser '
    select(length == 1) | .[0].publishedRelease
    | select((.tag | type) == "string" and (.commit | type) == "string")
    | [.commit, .tag] | @tsv
  ' docs/operations-facts.json)" ||
    ! [[ "${recorded}" =~ ${record_pattern} ]]; then
    echo "The release record is missing or malformed." >&2
    return 1
  fi
  tag_ref="refs/tags/${recorded#*$'\t'}"
  if ! git fetch --no-prune --force origin "${tag_ref}:${tag_ref}" 'refs/tags/v*:refs/tags/v*' >/dev/null 2>&1; then
    echo "Could not fetch the recorded release tag and tag inventory." >&2
    return 1
  fi
  local target="" target_version=""
  # Not every historical approval has an object in the shallow checkout.
  # Start with the available version tags. Resolve annotated tags too.
  local sha tag tags approved type direct direct_type peeled peeled_type
  if ! approved="$(jq -er '.approvedLockShas[]' "${policy_path}")" ||
    ! tags="$(git tag --list 'v*' --sort=-version:refname \
      --format='%(refname:strip=2) %(objectname) %(objecttype) %(object) %(type) %(*objectname) %(*objecttype)')"; then
    echo "Could not list the approved commits and release tags." >&2
    return 1
  fi
  local -A allowed=()
  while IFS= read -r sha; do
    [[ "${sha}" =~ ^[0-9a-f]{40}$ ]] || return 1
    allowed["${sha}"]=1
  done <<< "${approved}"
  while read -r tag sha type direct direct_type peeled peeled_type; do
    [[ "${tag}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || continue
    # Some Git versions peel nested tags. Check the direct target too.
    if [[ "${type}" = tag && "${direct_type}" = commit && "${peeled_type}" = commit && "${direct}" = "${peeled}" ]]; then
      sha="${direct}"
    elif [ "${type}" != commit ]; then
      echo "Each stable release tag must name a commit directly or through one annotation." >&2
      return 1
    fi
    [[ "${sha}" =~ ^[0-9a-f]{40}$ ]] || return 1
    if [[ -n "${allowed[${sha}]:-}" ]]; then
      if [[ "${tag}" =~ [v.]0[0-9] ]]; then
        echo "An approved release tag contains leading zeros." >&2
        return 1
      fi
      if [ -z "${target}" ]; then
        target="${sha}"
        target_version="${tag}"
      fi
    fi
  done <<< "${tags}"
  if [ -z "${target}" ]; then
    echo "No authorized lock SHA resolves to a release tag; refusing to guess a repin target." >&2
    exit 1
  fi
  if [ "${target}"$'\t'"${target_version}" != "${recorded}" ]; then
    echo "The release record does not match the latest authorized tag and commit." >&2
    return 1
  fi
  if ! jq -e --arg sha "${target}" '.approvedReturnShas | index($sha)' "${policy_path}" >/dev/null; then
    echo "Repins require the target in approvedReturnShas; ${target} is missing." >&2
    exit 1
  fi
  printf '%s\t%s\n' "${target}" "${target_version}"
}

rewrite_pins() {
  # Mechanical mutation contract: replace only the 40-hex reference suffix on
  # `uses:` lines that name this repository's actions, and update a trailing
  # `# vX.Y.Z` comment to the new release in the spacing the consumer's own
  # files already use. Everything else is untouched, and the target must
  # already be authorized in both allowlists.
  # A reviewed, unexpired repin exception preserves one whole workflow file so
  # a pin-only update cannot move a caller to an action whose input contract
  # it cannot satisfy. Reviewed `repinCompanions` files carry the consumer
  # artifacts that derive from the pin (copyable docs, pin constants, policy
  # snapshots) through the same mechanical, mode-bound rewrite, so a declared
  # companion never leaves the offered commit incomplete. A pin-literal
  # companion that still names an authorized pin no moved pin accounts for
  # fails the run instead of guessing.
  local directory="$1" target_sha="$2" target_version="$3" repository="$4"
  node - "${directory}" "${target_sha}" "${target_version}" "${policy_path}" "${lock_repository_prefix}" "${repository}" "${5:-}" <<'EOF'
const fs = require("node:fs");
const path = require("node:path");
const { TextDecoder } = require("node:util");
const [directory, targetSha, targetVersion, policyPath, lockPrefix, repository, checkIndex] = process.argv.slice(2);
// A byte sequence this rewrite cannot read is refused by name. Node replaces
// every byte it cannot decode with U+FFFD, which is three bytes long. Writing
// such a file back would destroy a byte the pin does not name. It would also
// report only the pins it moved, so the destruction would hide behind a
// count. A symlink, a directory and an unreadable parent already get this
// answer, and a stale pin behind a green run is the outcome this rewrite must
// never produce.
const decodeUtf8 = new TextDecoder("utf-8", { fatal: true });
const refuseUnreadable = (location) =>
  `${location} is not valid UTF-8, so this rewrite cannot read it. Node replaces every byte it ` +
  "cannot decode with U+FFFD, so writing the file back would destroy a byte the pin does not " +
  "name. Re-save the file as UTF-8 and repin again.";
// The reviewed policy is authorization evidence, and it is read the way its own
// readers read it. `ignoreBOM` keeps a byte order mark so `JSON.parse` refuses
// it, as it always has: a mark is invalid JSON, and Node and all three Go
// analyzers reject one. The file is read outside the guard so a missing or
// unreadable path still fails with its own error.
const readPolicy = (policyPath) => {
  const bytes = fs.readFileSync(policyPath);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(refuseUnreadable(`The reviewed repin policy ${policyPath}`));
  }
  return text;
};
// A consumer file is read before the rewrite knows whether it will change it,
// and only a file that is written can lose a byte. The analysis decode is
// therefore tolerant and the exact decode happens when the file is queued, so
// a file the rewrite had no reason to touch cannot block a run. That is the
// rule the rest of the rewrite already follows: a shape it cannot read stays
// as the consumer wrote it, with no warning and no red run, and only a shape
// it would damage fails.
//
// A byte order mark is read aside instead of being left in the text. The mark
// is encoding metadata, not content, so a key pattern must not see it. A pin
// on the first line of a file the mark opens would match no pattern, the
// rewrite would report the repository already pinned, and the stale pin would
// have no evidence against it. The mark is written back beside the text, since
// dropping it would destroy three bytes the pin does not name.
const readTextFile = (filePath) => {
  const bytes = fs.readFileSync(filePath);
  const text = bytes.toString("utf8");
  const byteOrderMark = /^\uFEFF+/.exec(text)?.[0] || "";
  return { bytes, byteOrderMark, text: text.slice(byteOrderMark.length) };
};
if (!/^[a-f0-9]{40}$/.test(targetSha)) {
  throw new Error("Repins require a full lowercase 40-character commit SHA.");
}
const policy = JSON.parse(readPolicy(policyPath));
const lowered = (values) => new Set((values || []).map((value) => String(value).toLowerCase()));
// The exact reviewed top-level fields; the registry parser rejects any other
// field, so the standalone rewrite must refuse it too.
const reviewedPolicyKeys = new Set([
  "schemaVersion",
  "organization",
  "approvedLockShas",
  "approvedReturnShas",
  "approvedDarwinReturnShas",
  "repositories",
  "exceptions",
  "repinExceptions",
  "repinCompanions"
]);
for (const key of Object.keys(policy)) {
  if (!reviewedPolicyKeys.has(key)) {
    throw new Error(`Repins reject an unknown policy field: ${key}`);
  }
}
if (!lowered(policy.approvedLockShas).has(targetSha) || !lowered(policy.approvedReturnShas).has(targetSha)) {
  throw new Error(`Refusing to repin to ${targetSha}: it is not authorized in both allowlists.`);
}
if (policy.schemaVersion !== 1) {
  throw new Error("Repins require the reviewed policy schemaVersion 1.");
}
if (policy.organization !== "Ambiguous-Interactive") {
  throw new Error("Repins require the reviewed policy organization.");
}
const exceptionPattern = /^\.github\/workflows\/[^/]+\.[yY][aA]?[mM][lL]$/;
const rfc3339Pattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const singleLine = (value) => !/[\r\n`]/.test(value);
const canonicalRepositories = new Map();
for (const value of Array.isArray(policy.repositories) ? policy.repositories : []) {
  canonicalRepositories.set(String(value.repository || "").toLowerCase(), String(value.repository || ""));
}
// Companion modes are the reviewed mechanical rewrites. They mirror the
// registry parser's validation, so a standalone rewrite cannot accept a
// policy the audit would reject.
const companionModes = new Set(["pin-lines", "pin-literal", "policy-snapshot"]);
// The exact reviewed allowlist keys; any other approved*Shas key is an
// unreviewed boundary the registry parser would reject.
const reviewedSnapshotKeys = new Set(["approvedLockShas", "approvedReturnShas", "approvedDarwinReturnShas"]);
const reviewedEntryKeys = new Set(["repository", "path", "reason", "owner", "expiresAt"]);
const reviewedCompanionKeys = new Set(["repository", "path", "mode"]);
// The workflow walk selects `.yml`/`.yaml` files by name, so a companion on any
// other extension is named by nothing else and this rewrite is its only
// writer. Mirrors `validRepinCompanionPath` in internal/enrollment, including
// its rejection of a trailing slash: `path.posix.normalize` keeps one where
// Go's `path.Clean` removes it, so the check is stated here rather than left
// to the comparison. A companion names one file, and `path/` is a directory.
const validCompanionPath = (value) =>
  typeof value === "string" && value.length > 0 &&
  !value.includes("\\") && !value.startsWith("/") && !value.startsWith("-") &&
  !value.endsWith("/") &&
  !(value === ".github" || (value.startsWith(".github/") && /\.ya?ml$/i.test(value))) &&
  singleLine(value) &&
  !/[\x00-\x1f\x7f]/.test(value) &&
  !value.split("/").includes("..") && path.posix.normalize(value) === value;
if (policy.repinExceptions !== undefined && !Array.isArray(policy.repinExceptions)) {
  throw new Error("Repins require repinExceptions to be a list when present.");
}
if (policy.repinCompanions !== undefined && !Array.isArray(policy.repinCompanions)) {
  throw new Error("Repins require repinCompanions to be a list when present.");
}
// Every entry must match the reviewed registry contract, including entries
// for other repositories, so a standalone rewrite cannot accept a policy the
// registry parser would reject.
const entries = policy.repinExceptions || [];
const seenExceptions = new Set();
for (const entry of entries) {
  for (const key of Object.keys(entry)) {
    if (!reviewedEntryKeys.has(key)) {
      throw new Error(`Repins reject an unknown repinExceptions entry field: ${key}`);
    }
  }
  const entryRepository = String(entry.repository || "");
  if (canonicalRepositories.get(entryRepository.toLowerCase()) !== entryRepository) {
    throw new Error("Repins require a registered canonical repository spelling in every repinExceptions entry.");
  }
  const entryPath = String(entry.path || "");
  if (!exceptionPattern.test(entryPath) || entryPath.includes("\\") ||
    !singleLine(entryPath) || entryPath.split("/").includes("..")) {
    throw new Error(`Repins require a normalized workflow path in repinExceptions; got ${entryPath}`);
  }
  if (!singleLine(String(entry.owner || "")) || !String(entry.owner || "").trim() ||
    !singleLine(String(entry.reason || "")) || !String(entry.reason || "").trim()) {
    throw new Error("Repins require a single-line owner and reason in every repinExceptions entry.");
  }
  const expiry = String(entry.expiresAt || "");
  if (!rfc3339Pattern.test(expiry) || !Number.isFinite(Date.parse(expiry))) {
    throw new Error(`Repins require an RFC3339 expiry in repinExceptions; got ${expiry}`);
  }
  const key = `${entryRepository.toLowerCase()}\u0000${entryPath}`;
  if (seenExceptions.has(key)) {
    throw new Error("Repins reject a duplicate repository/path repinExceptions entry.");
  }
  seenExceptions.add(key);
}
const companionEntries = policy.repinCompanions || [];
const seenCompanions = new Set();
for (const entry of companionEntries) {
  for (const key of Object.keys(entry)) {
    if (!reviewedCompanionKeys.has(key)) {
      throw new Error(`Repins reject an unknown repinCompanions entry field: ${key}`);
    }
  }
  const entryRepository = String(entry.repository || "");
  if (canonicalRepositories.get(entryRepository.toLowerCase()) !== entryRepository) {
    throw new Error("Repins require a registered canonical repository spelling in every repinCompanions entry.");
  }
  const entryPath = String(entry.path || "");
  if (!validCompanionPath(entryPath)) {
    throw new Error(`Repins require a normalized repository-relative path that is not a .github YAML file in repinCompanions; got ${entryPath}`);
  }
  if (!companionModes.has(String(entry.mode || ""))) {
    throw new Error(`Repins require a reviewed mechanical mode in repinCompanions; got ${entry.mode}`);
  }
  const key = `${entryRepository.toLowerCase()}\u0000${entryPath}`;
  if (seenCompanions.has(key)) {
    throw new Error("Repins reject a duplicate repository/path repinCompanions entry.");
  }
  seenCompanions.add(key);
}
const exceptions = new Map();
for (const entry of entries) {
  if (entry.repository !== repository) {
    continue;
  }
  const expiry = Date.parse(String(entry.expiresAt));
  if (expiry <= Date.now()) {
    throw new Error(
      `The repin exception for ${entry.path} expired at ${entry.expiresAt}; renew or remove it before repinning.`
    );
  }
  exceptions.set(entry.path, entry);
}
const companions = [];
for (const entry of companionEntries) {
  if (entry.repository !== repository) {
    continue;
  }
  companions.push({ path: entry.path, mode: String(entry.mode) });
}
// A key may be quoted, may carry a space before its colon, and is matched
// without regard to case: GitHub reads an action's `with:` that way, so
// `"with":`, `'with':`, and `with :` are the same key to it and to a YAML
// reader. A key pattern that accepted only `word:` froze a real pin on
// every other spelling, and a stale pin with a green run is the outcome
// this rewrite must never produce.
const yamlKey = "(?:\"[^\"]*\"|'[^']*'|[A-Za-z_][A-Za-z0-9_.-]*)[ \t]*";
// A key may sit behind a sequence marker, because a step's first key is
// written as `- uses:`. The key's column is the indent plus that marker, and
// it is the column that decides what is a sibling of what, so both are
// captured rather than measured from the physical line.
// The gap in front of the value is captured as well, because a line that is
// rebuilt from the key and the value has to put the gap back: `ref:  <sha>`
// and `ref: <sha>` are the same pin written by two different people, and a
// rewrite that re-spaces one of them edits a byte the pin did not name.
const keyPattern = new RegExp(
  "^([ \\t]*)((?:-[ \\t]+)?)(" + yamlKey + "):(?:([ \\t]+)(.*))?$"
);
// The column the key sits at, which is what a sibling shares: the line's own
// indent plus any sequence marker in front of it.
const keyIndentOf = (match) => match[1].length + match[2].length;
// `with:` opens the block mapping a checkout reads its inputs from. A
// comment may follow it: a step whose `with:` line carries a comment is
// ordinary YAML, and refusing it would freeze a real pin while the run
// reports the repository already pinned. A tag, an anchor, or a flow
// mapping on the same line is a different value and stays a documented
// limit, so the pattern ends at the comment.
const withPattern = new RegExp("^([ \\t]*)((?:-[ \\t]+)?)(" + yamlKey + "):[ \\t]*(?:#.*)?$", "i");
// A comment needs a space in front of it. Without one, YAML reads the `#`
// and everything after it as part of the plain scalar, so the value is not
// a commit and moving it would edit a line that is not a pin. The `uses:`
// path refuses that shape; the `ref:` path refuses it for the same reason.
//
// This pattern reads a VALUE, not a line. The key was already matched and
// already accepted in any spelling, and a pattern that re-read the key from
// the physical line would reject the quoted spellings the key match accepts:
// a step may write `'ref':` and a re-read of `ref` freezes the pin.
// The value is read whole: the gap in front of the SHA, the SHA, and
// everything after it. A `#` with no gap in front of it is part of the plain
// scalar, so that shape is not a commit and stays put.
const refValuePattern = /^([0-9a-f]{40})((?:[ \t]+#.*)?[ \t]*)$/;// A pin line is a `uses:` key whose value is this repository's action at a
// 40-character commit. A pattern that accepted only a bare `uses:` froze a
// real pin on every other spelling, and a stale pin behind a green run is the
// outcome this rewrite must never produce, so the key is read with the same
// machinery the checkout `ref:` rule reads its key with. A tag or an anchor in
// front of the key, a flow mapping, and a quoted or tagged value are
// different values and stay a documented limit.
// The gap in front of a comment is read as whatever the consumer wrote, spaces
// and all, so that `commentGap` below can refuse a gap it cannot reproduce.
// A `#` with no separation space is part of the plain scalar, so that shape
// has no comment and is not a pin.
const pinValuePattern = /^([^\s"'\[\]{},]+@[0-9a-f]{40})(\s+#.*|[ \t]*)$/;
const versionCommentPattern = /^#\s*v\d+\.\d+\.\d+$/;
// A workflow file may end its lines with CRLF. `split("\n")` leaves the `\r`
// on every line, and the pattern's `$` anchor does not match before it, so
// the match drops the terminator and `rewritePinLine` puts it back. Without
// this the pattern skips every pin in such a file: the rewrite reports no
// change, the automation closes its own offer as superseded, and the
// consumer keeps a stale pin with no evidence that anything was missed.
// The value is compared folded: a GitHub repository name is an identifier
// GitHub reads without regard to case, so a spelling that differs only in
// case names this repository and a pin left behind would be a real one.
const lockRepository = lockPrefix.replace(/\/$/, "");
const bareRepository = (value) => value.replace(/[ \t]+#.*$/, "").trim().toLowerCase();
const foldedLockRepository = lockRepository.toLowerCase();
// A quoted key is the same key to a YAML reader as its bare spelling, and
// YAML allows a space before the colon, which belongs to the key's text and
// not to its name. Both are folded here so a key is compared by its name.
const unquoteKey = (key) =>
  key.trim().replace(/^(?:"([^"]*)"|'([^']*)')$/, "$1$2").toLowerCase();
// The match carries the line up to and including the value's `@`, the SHA, and
// the comment, which is the shape the rewrite and the comment-spacing rules
// already read. The prefix is rebuilt from the key, its marker and its gap, so
// a quoted key and a gap before a colon come back out byte for byte.
const matchPinLine = (line) => {
  const text = stripTerminator(line);
  const key = keyPattern.exec(text);
  if (key === null || unquoteKey(key[3]) !== "uses") {
    return null;
  }
  const value = pinValuePattern.exec(key[5] || "");
  if (value === null || !value[1].toLowerCase().startsWith(foldedLockRepository + "/")) {
    return null;
  }
  // The value pattern binds the last `@` in the value, because its character
  // class is greedy, so the prefix is cut at the last one. Cutting at the first
  // deleted everything between the two on a value carrying a ref inside its
  // path, and the rewrite reported a move it had not made.
  const at = value[1].lastIndexOf("@") + 1;
  const prefix = key[1] + key[2] + key[3] + ":" + (key[4] || "") + value[1].slice(0, at);
  // Index 0 is the whole line, as a regexp match would be, so the three groups
  // the callers read land on the indices they already read them on.
  return [text, prefix, value[1].slice(at), value[2] || ""];
};
const lineTerminator = (line) => (line.endsWith("\r") ? "\r" : "");
const stripTerminator = (line) => (line.endsWith("\r") ? line.slice(0, -1) : line);
// A block scalar turns everything more indented than its opening key into
// literal text, and a `run: |` body is where a workflow is written, quoted,
// and asserted on. A `uses:` or a `repository:`/`ref:` pair inside one is a
// sample of the shape, not the shape itself, and rewriting it edits a script
// or a fixture instead of a pin. Both rewrites below consult this, so a
// sample and a real key are treated the same way.
//
// Two properties decide whether this is safe, and both are load-bearing.
// The recorded indent is the indent of the MAPPING the scalar belongs to, not
// the indent of the physical line: a scalar opened by the first key of a
// sequence item (`- name: |`) still belongs to the item's mapping, and every
// sibling key of that step shares the item's content indent. Recording the
// line indent instead shields those siblings, so a real `uses:` or `ref:`
// stops moving while the rewrite reports nothing to change. The opener must
// also not match a comment, and `^(\s*)[^#]` does: `\s*` is greedy and
// backtracks, so `[^#]` lands on a space and any indented comment ending in a
// colon and a bar opens a block that shields real pins. Both of those
// produce a silent "already pinned", which is the one outcome worse than a
// wrong edit.
//
// The opener therefore names the key explicitly, so a comment cannot match
// it, and an optional sequence marker is captured so the mapping indent can
// be derived. A comment is also refused on its own, before the pattern runs,
// because a pattern cannot exclude one: the sequence marker is optional, so
// on `- # note: |` it backtracks to nothing and the key then accepts the
// `#`. A quoted key may contain a colon, and a sequence item may be a bare
// scalar, so both are in the key alternation. Tag and anchor properties are
// allowed before the indicator because `run: !!str |` and `run: &doc |` are
// block scalars too. Detecting a scalar remains a heuristic on the opening
// line; over-detecting skips lines that both rewrites would have matched
// only by an exact key prefix, so the cost of a false positive is a pin an
// operator carries by hand, never a wrong write. A false NEGATIVE is the
// expensive direction, so the pattern is written to match every legal block
// scalar header rather than a tidy subset of them.
const blockScalarOpener =
  /^[ \t]*(?:-[ \t]+)?(?:(?:"[^"]*"|'[^']*'|[^:'"#][^:]*):[ \t]*)?(?:[!&][^\s]*[ \t]*)*[|>][-+0-9]*[ \t]*(?:#.*)?$/;
// A comment may follow a sequence marker, which is ordinary YAML: a step
// whose whole entry is a comment is a legal step. It cannot be a key, so it
// cannot open a block scalar. See the opener above for why the pattern
// cannot be left to make this decision alone.
const blockScalarComment = /^[ \t]*(?:-[ \t]+)?#/;
const blockScalarLines = (lines) => {
  const literal = new Set();
  // The indent the block's content must exceed: the column of the mapping
  // that owns the scalar, which is past a sequence item's `- `.
  let openIndent = -1;
  for (const [index, line] of lines.entries()) {
    const body = stripTerminator(line);
    if (openIndent >= 0) {
      if (body.trim() === "") {
        continue;
      }
      const indent = body.length - body.trimStart().length;
      if (indent > openIndent) {
        literal.add(index);
        continue;
      }
      openIndent = -1;
    }
    if (blockScalarComment.test(body)) {
      continue;
    }
    const opener = blockScalarOpener.exec(body);
    if (opener) {
      // A sequence item's content starts after `- `, so a scalar opened by
      // the item's first key ends at the next sibling of that key rather
      // than at the next line of the item.
      const marker = /^[ \t]*-[ \t]+/.exec(body);
      openIndent = marker ? marker[0].length : body.length - body.trimStart().length;
    }
  }
  return literal;
};
const versionGrammar = /^v\d+\.\d+\.\d+$/;
// The version comment is a machine-readable contract, so the target version
// must be a release tag. The scheduled resolver emits only `vX.Y.Z` tags;
// this check also fails the standalone rewrite closed.
if (targetVersion && !versionGrammar.test(targetVersion)) {
  throw new Error(
    `Repins require a vMAJOR.MINOR.PATCH target version; got ${JSON.stringify(targetVersion)}.`
  );
}
const files = [];
const relativeToConsumer = (filePath) =>
  path.relative(directory, filePath).split(path.sep).join("/");
const visit = (entry) => {
  for (const item of fs.readdirSync(entry, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const itemPath = path.join(entry, item.name);
    // A symlink is followed on read and written through, so a workflow reached
    // through one would be edited outside the checkout the offer shows while
    // `git status` stays clean, and a symlinked directory would hide every pin
    // inside it so the run would report no change and close its own offer as
    // superseded. Neither is a reviewed surface, so refuse them by name.
    if (item.isSymbolicLink()) {
      throw new Error(
        `Repins refuse the symlink ${relativeToConsumer(itemPath)} under .github; a rewrite would ` +
          "either edit the file it points at instead of the reviewed checkout, or miss the pins " +
          "inside a linked directory and report no change at all."
      );
    }
    if (item.isDirectory()) {
      visit(itemPath);
    } else if (/\.(yml|yaml)$/.test(item.name)) {
      files.push(itemPath);
    }
  }
};
// `.github` is the one entry the walk below never sees inside itself, so it
// needs its own check. A committed symlink there would send the rewrite into
// a directory outside the reviewed checkout, and the report would name paths
// that do not exist in it.
const githubRoot = path.join(directory, ".github");
const githubStat = fs.lstatSync(githubRoot);
if (githubStat.isSymbolicLink() || !githubStat.isDirectory()) {
  throw new Error(
    "Repins refuse a .github that is not a directory in the reviewed checkout; a rewrite would " +
      "edit whatever it points at instead."
  );
}
visit(githubRoot);
const report = { changed: 0, uses: 0, refs: 0, files: [], skipped: [], unmatched: [], companions: [], unmatchedCompanions: [] };
const matchedExceptions = new Set();
// The pins this rewrite removes, from the workflow lines it rewrites. A
// checkout `ref:` naming this repository is such a pin, and it moves the same
// way. Only the workflow subset may move inside a pin-literal companion, so a
// historical SHA quoted for another reason survives untouched;
// `workflowReplacedPins` below takes that subset once the workflow pass is
// done.
const replacedPins = new Set();
// A consumer owns the gap between its pin and a `# vX.Y.Z` comment, because
// its own formatter owns that file. The enrolled repositories disagree:
// IshoBoy's yamllint sets `min-spaces-from-content: 2` and rejects one space
// as an error, while unity-helpers runs Prettier over `.github/` and rewrites
// two spaces back to one. A single canonical width therefore breaks one of
// them on every release, so the rewrite never normalizes the gap. It reads
// the gap this repository already uses and reuses it.
const versionCommentGaps = new Set();
// `linePattern` accepts any `\s` run before `#`, and `trim()` strips the
// Unicode spaces too, so a comment can pass the version test while carrying a
// gap that is not a space. Copying that gap is impossible and dropping it is
// worse: YAML reads a `#` with no separation space as part of the plain
// scalar, so the rewrite would fold `# vX.Y.Z` into the `uses:` value and the
// pin would then match nothing on any later run. A tab fails the same way from
// the other side: libyaml rejects a tab before a comment as a syntax error, so
// a tab is a space the consumer never wrote. A gap the rewrite cannot reproduce
// is evidence it must not touch, so it fails closed and names the file and
// line. Only a version comment needs this: a witness comment is written back
// verbatim and never re-formed.
const gapPattern = /^ +$/;
const commentGap = (comment, location) => {
  // Match the whole gap, not a prefix of it, so a gap that mixes a space with
  // another whitespace character is refused and reported as it really is.
  const gap = /^\s+/.exec(comment)[0];
  if (!gapPattern.test(gap)) {
    throw new Error(
      `${repository} ${location} separates its pin from \`${comment.trim()}\` with ` +
        `${JSON.stringify(gap)} instead of one or more spaces. Only a space separates a pin from a ` +
        "comment in YAML: libyaml rejects a tab as a syntax error, and a gap the rewrite cannot " +
        "reproduce risks folding the comment into the `uses:` value and hiding the pin from every " +
        "later run. Fix the comment by hand and repin again."
    );
  }
  return gap;
};
// Read every workflow file once and record the comment gaps the repository
// already uses. A file a reviewed `repinExceptions` entry protects is never
// rewritten, so it is neither evidence nor read: it cannot veto the run and
// it cannot fail the read.
const sources = [];
for (const filePath of files) {
  const relativePath = relativeToConsumer(filePath);
  const exception = exceptions.get(relativePath);
  if (exception) {
    matchedExceptions.add(relativePath);
    report.skipped.push({
      path: relativePath,
      owner: String(exception.owner || ""),
      expiresAt: String(exception.expiresAt || "")
    });
    continue;
  }
  const source = readTextFile(filePath);
  const lines = source.text.split("\n");
  // A line inside a block scalar is a sample of a workflow, not a workflow,
  // so it is neither rewritten below nor read as comment-gap evidence.
  const literal = blockScalarLines(lines);
  sources.push({ filePath, relativePath, lines, literal, bytes: source.bytes, byteOrderMark: source.byteOrderMark });
  for (const [index, line] of lines.entries()) {
    if (literal.has(index)) {
      continue;
    }
    const match = matchPinLine(line);
    const comment = match ? match[3] || "" : "";
    if (comment !== "" && versionCommentPattern.test(comment.trim())) {
      versionCommentGaps.add(commentGap(comment, `${relativePath}:${index + 1}`));
    }
  }
}
// A moved pin without a version comment gains one, so Dependabot can read
// the release. That new comment needs a gap, and the only evidence is what
// the repository already writes. No precedent, or more than one gap in one
// file, is ambiguous evidence: a mechanical rewrite cannot tell which width the
// consumer's formatter accepts, so it fails closed and names the repository
// and the file instead of guessing. A repository that has no lock pin at all
// never reaches this path because it has no pin to move. `ownGaps` is the
// evidence from the single companion file being rewritten: a `pin-lines`
// companion keeps its own spacing even when the workflow pins use a different
// one, so the offered commit never leaves that file internally inconsistent.
const resolveVersionCommentGap = (location, ownGaps) => {
  // An empty Set carries no evidence, and an empty Set is truthy, so the size
  // check is what selects the workflow fallback.
  const gaps = ownGaps && ownGaps.size > 0 ? ownGaps : versionCommentGaps;
  if (gaps.size === 1) {
    return [...gaps][0];
  }
  const observed = [...gaps];
  const evidence = observed.length === 0
    ? "None of its lock pins carries a `# vX.Y.Z` comment."
    : `Its lock pins use ${observed.length} different comment gaps: ${observed
      .map((gap) => JSON.stringify(gap))
      .join(", ")}.`;
  throw new Error(
    `${repository} ${location} needs a version comment. ${evidence} The rewrite cannot match the ` +
      "repository's comment spacing, so it fails closed instead of guessing. Make the version " +
      "comments uniform in the repository's own format, then repin again."
  );
};
const rewritePinLine = (line, location, ownGaps) => {
  const match = matchPinLine(line);
  if (!match || match[2] === targetSha) {
    return line;
  }
  replacedPins.add(match[2]);
  // A moved pin updates its release comment: a `# vX.Y.Z` comment tracks the
  // new release, a missing comment gains one so every moved pin stays
  // human-readable and Dependabot-visible, and any other reviewed witness
  // comment survives untouched. An unknown target version changes no
  // comment: a stale version label is better evidence than a deleted one.
  const comment = match[3] || "";
  const rawComment = comment.trim();
  const terminator = lineTerminator(line);
  if (targetVersion && (rawComment === "" || versionCommentPattern.test(rawComment))) {
    const gap = comment === ""
      ? resolveVersionCommentGap(location, ownGaps)
      : commentGap(comment, location);
    return `${match[1]}${targetSha}${gap}# ${targetVersion}${terminator}`;
  }
  return `${match[1]}${targetSha}${comment}${terminator}`;
};
// A checkout `ref:` is a second spelling of the same pin, and it moves with
// it. The SHA alone proves nothing: qora-redux checks out `unity-helpers` at
// a literal commit in a `with:` block that looks identical, and rewriting that
// would point a different repository at this repository's release. So the
// rewrite is anchored on the sibling `repository:` key, read from the same
// `with:` block. Only direct children count, so a `ref:` nested under another
// key is not a sibling of `repository:` and never moves.
// The step has to be a checkout for `repository:` and `ref:` to be checkout
// inputs. Without this anchor the rule would move a `with:` pair that is
// something else entirely: a reusable-workflow call passes `repository` and
// `ref` to the called workflow as its own inputs, and any other action that
// takes both is free to mean something the rewrite cannot know. Every
// enrolled consumer that carries the shape uses `actions/checkout`, so
// anchoring on it narrows the rule to the one step the shape is written for.
const checkoutStepUses = /^actions\/checkout@[0-9a-f]{40}$/;
// A step may carry a comment on its `uses:` line, so the value is read
// without it. Refusing one would freeze a real pin while the run reports the
// repository already pinned, which is the outcome this rewrite must never
// produce.
const bareValue = (value) => value.replace(/[ \t]+#.*$/, "").trim();
// A step is a sequence item, and a block mapping gives every key in it one
// column. So the step that owns a `with:` block is the sequence item whose
// marker line's key column is that block's column, and the block belongs to it
// only if that step carries a checkout `uses:` among its keys. The `uses:` may
// sit on the marker line or anywhere after it, because a YAML mapping is
// unordered and GitHub reads either order.
//
// The column is the whole anchor. "Any marker above" would let a `with:` that
// is in no step at all -- a reusable-workflow call, where `repository` and
// `ref` are inputs of the workflow being called -- borrow the anchor of a step
// in another job, and a shallower key on the way up is what ends the search.
const opensACheckout = (lines, literal, start, blockIndent) => {
  const stepColumnAt = (index) => {
    if (literal.has(index)) {
      return -1;
    }
    const key = keyPattern.exec(stripTerminator(lines[index]));
    if (key === null || key[2].length === 0) {
      return -1;
    }
    return keyIndentOf(key);
  };
  let markerLine = stepColumnAt(start) === blockIndent ? start : -1;
  for (let index = start - 1; markerLine === -1 && index >= 0; index -= 1) {
    const column = stepColumnAt(index);
    if (column === blockIndent) {
      markerLine = index;
      break;
    }
    const key = literal.has(index) ? null : keyPattern.exec(stripTerminator(lines[index]));
    if (key !== null && key[2].length === 0 && keyIndentOf(key) < blockIndent) {
      // Shallower than the `with:` and not a marker: the `with:` is not inside
      // a step, so there is no checkout to anchor on.
      return false;
    }
  }
  if (markerLine === -1) {
    return false;
  }
  for (let index = markerLine; index < lines.length; index += 1) {
    if (literal.has(index)) {
      continue;
    }
    const line = stripTerminator(lines[index]);
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      continue;
    }
    const key = keyPattern.exec(line);
    if (key === null) {
      // Not a key: a continuation of a multi-line plain scalar, or text this
      // rule cannot read. Neither is a step boundary.
      continue;
    }
    if (index > markerLine && (key[2].length > 0 || keyIndentOf(key) < blockIndent)) {
      // The next step, or the end of this one. The step's own marker line
      // carries a marker by definition, so it is not a boundary for itself.
      break;
    }
    if (keyIndentOf(key) === blockIndent && unquoteKey(key[3]) === "uses" && checkoutStepUses.test(bareValue(key[5] || ""))) {
      return true;
    }
  }
  return false;
};
// Collect the line indices a checkout `ref:` may move on. A `with:` block is
// a block mapping, so every direct child shares one indent: the first deeper
// line fixes it and the block ends at the first line at or above the `with:`
// indent. Blank and comment lines belong to no key and are skipped, and a
// line inside a block scalar is text rather than structure.
const refLineIndices = (lines, literal) => {
  const eligible = new Map();
  for (let start = 0; start < lines.length; start += 1) {
    if (literal.has(start)) {
      continue;
    }
    const withMatch = withPattern.exec(stripTerminator(lines[start]));
    if (!withMatch || unquoteKey(withMatch[3]) !== "with") {
      continue;
    }
    const blockIndent = keyIndentOf(withMatch);
    if (!opensACheckout(lines, literal, start, blockIndent)) {
      continue;
    }
    let childIndent = -1;
    const children = [];
    for (let index = start + 1; index < lines.length; index += 1) {
      // A `with:` inside a block scalar is not a `with:` block at all, and the
      // scan skips the opening line above, so nothing inside one is read here.
      const line = stripTerminator(lines[index]);
      if (line.trim() === "" || line.trimStart().startsWith("#")) {
        continue;
      }
      const key = keyPattern.exec(line);
      if (!key) {
        continue;
      }
      const indent = keyIndentOf(key);
      if (indent <= blockIndent) {
        break;
      }
      if (childIndent === -1) {
        childIndent = indent;
      }
      if (indent !== childIndent) {
        continue;
      }
      // The indent and the marker in front of the key are carried as text,
      // not as widths, so a line indented with tabs comes back with its tabs
      // and a child written as a sequence item comes back with its dash. A
      // rebuild from the key alone dropped the dash, and a file that parsed
      // then did not.
      children.push({ index, indent: key[1], marker: key[2], key: key[3], gap: key[4] || "", value: key[5] || "" });
    }
    // A key written twice is read as the last one, and this rule is in no
    // position to say which of the two the reader used, so a block that names
    // this repository twice, or a `ref:` twice, is not read at all. Guessing
    // here would move a `ref:` that belongs to a different key.
    const repositoryKeys = children.filter((child) => unquoteKey(child.key) === "repository");
    if (repositoryKeys.length !== 1) {
      continue;
    }
    if (bareRepository(repositoryKeys[0].value) !== foldedLockRepository) {
      continue;
    }
    if (children.filter((child) => unquoteKey(child.key) === "ref").length > 1) {
      continue;
    }
    for (const child of children) {
      if (unquoteKey(child.key) !== "ref") {
        continue;
      }
      // match[1] is the SHA and match[2] is everything after it, so the line is
      // rebuilt from the parsed key, the key's own gap, and those two.
      const match = refValuePattern.exec(child.value);
      if (match && match[1] !== targetSha) {
        // The rewrite is built here, from the parsed key, and carried to the
        // write pass. Re-reading the line there would re-read the key from
        // the physical text, and a quoted `'ref':` is a key this rule
        // accepts and a line pattern does not.
        replacedPins.add(match[1]);
        eligible.set(
          child.index,
          child.indent + child.marker + child.key + ":" + child.gap + targetSha + (match[2] || "") +
            lineTerminator(lines[child.index])
        );
      }
    }
  }
  return eligible;
};
// A `ref:` moves by rewriting only its 40-character value, and the line is
// rebuilt in `refLineIndices` where the key was already parsed. Nothing else
// on the line changes: a `ref:` is not a `uses:` pin, so Dependabot never
// reads it and no version comment is added. The SHA joins `replacedPins` for
// the same reason a `uses:` pin does, so a `pin-literal` companion quoting
// the policy commit can heal alongside the workflow that named it.
// Every write is buffered and flushed once, at the end, so every check fails
// closed before anything is written. A throw can come from a later workflow
// file, from a companion that is not a regular file, or from a companion that
// still names a stale pin, so flushing the workflow pass on its own would not
// be enough. A `writeFileSync` that fails inside the flush loop is the one case
// that cannot be atomic across files; it leaves the run red with no report, so
// the caller stages nothing and the clone is discarded.
const pendingWrites = [];
// Queuing a write is the last point at which the rewrite knows which files it
// is about to change, so it is where a file it cannot read exactly is
// refused. `queueWrite` therefore refuses before anything reaches the flush
// loop below, which keeps the refusal atomic across every file in the
// checkout rather than per file.
const queueWrite = (file, content, location) => {
  try {
    decodeUtf8.decode(file.bytes);
  } catch {
    throw new Error(refuseUnreadable(location));
  }
  if (checkIndex === "verify") {
    // Hash the original bytes and the proposed bytes without Git filters.
    // The standalone rewrite has no Git dependency.
    const hash = (input) => require("node:child_process").execFileSync(
      "git", ["hash-object", "--stdin"], { input, cwd: directory, encoding: "utf8" }
    ).trim();
    report.blobs ??= [];
    report.blobs.push({ path: relativeToConsumer(file.filePath), before: hash(file.bytes), after: hash(content) });
  }
  pendingWrites.push({ filePath: file.filePath, content });
};
for (const source of sources) {
  let fileChanges = 0;
  // The `ref:` scan runs on the original lines, before any `uses:` pin moves,
  // so the sibling `repository:` it anchors on is the one the consumer wrote.
  const refLines = refLineIndices(source.lines, source.literal);
  const refChanges = new Set();
  const lines = source.lines.map((line, index) => {
    const rewrittenLine = source.literal.has(index)
      ? line
      : refLines.has(index)
        ? refLines.get(index)
        : rewritePinLine(line, `${source.relativePath}:${index + 1}`);
    if (rewrittenLine !== line) {
      fileChanges += 1;
      if (refLines.has(index)) {
        refChanges.add(index);
      }
    }
    return rewrittenLine;
  });
  source.refChanges = refChanges;
  if (fileChanges === 0) {
    continue;
  }
  queueWrite(
    source,
    source.byteOrderMark + lines.join("\n"),
    `${repository} ${source.relativePath}`
  );
  report.changed += fileChanges;
  // The two mutations are reported apart because the pull request body names
  // which one happened, and a run that moves only a checkout `ref:` moved no
  // `uses:` reference.
  report.refs += [...source.refChanges].length;
  report.uses += fileChanges - source.refChanges.size;
  report.files.push({ path: source.relativePath, lines: fileChanges });
}
// Only a pin this rewrite removes from a workflow may move inside a
// pin-literal companion. A `pin-lines` companion can name the same SHA for its
// own reasons, and letting that widen the set would rewrite a reviewed witness
// in the pin-literal file and skip the stale-pin check below, which is the
// protection the comment above this set promises.
const workflowReplacedPins = new Set(replacedPins);
for (const [entryPath, entry] of exceptions) {
  if (!matchedExceptions.has(entryPath)) {
    report.unmatched.push({
      path: entryPath,
      owner: String(entry.owner || ""),
      expiresAt: String(entry.expiresAt || "")
    });
  }
}
// Only the reviewed allowlist keys mirror into consumer snapshots; any other
// approved*Shas key is an unreviewed boundary.
const reviewedCompanions = companions.map((companion) => {
  const companionPath = path.join(directory, ...companion.path.split("/"));
  let companionStat;
  try {
    // lstat checks only the last path component. Check every parent
    // before reading through it, while all writes are still pending.
    let parent = directory;
    for (const name of companion.path.split("/").slice(0, -1)) {
      parent = path.join(parent, name);
      if (fs.lstatSync(parent).isSymbolicLink()) {
        throw new Error(`The repin companion ${companion.path} has a linked parent.`);
      }
    }
    companionStat = fs.lstatSync(companionPath);
  } catch (error) {
    // Only a missing entry means the companion is absent. A path whose parent
    // is a file, or one the checkout cannot read, is not the same fact, and
    // reporting it as absent would offer a commit that silently omits a
    // policy-required artifact.
    if (error.code !== "ENOENT") {
      throw error;
    }
    report.unmatchedCompanions.push({ path: companion.path, mode: companion.mode });
    return null;
  }
  if (!companionStat.isFile()) {
    // A symlink or directory here would make the rewrite write outside the
    // consumer checkout or fail obscurely later; refuse it by name instead.
    throw new Error(`The repin companion ${companion.path} is not a regular file.`);
  }
  return { ...companion, companionPath };
});
for (const companion of reviewedCompanions) {
  if (!companion) {
    continue;
  }
  const { companionPath } = companion;
  let companionChanges = 0;
  if (companion.mode === "pin-lines") {
    const companionFile = readTextFile(companionPath);
    const lines = companionFile.text.split("\n");
    // A companion is its own file with its own formatter, so its own comments
    // are the first evidence for a comment it has to gain. The workflow set is
    // the fallback for a companion that carries no version comment at all.
    const ownGaps = new Set();
    for (const [index, line] of lines.entries()) {
      const match = matchPinLine(line);
      const comment = match ? match[3] || "" : "";
      if (comment !== "" && versionCommentPattern.test(comment.trim())) {
        ownGaps.add(commentGap(comment, `${companion.path}:${index + 1}`));
      }
    }
    const rewrittenLines = lines.map((line, index) => {
      const rewrittenLine = rewritePinLine(line, `${companion.path}:${index + 1}`, ownGaps);
      if (rewrittenLine !== line) {
        companionChanges += 1;
      }
      return rewrittenLine;
    });
    if (companionChanges > 0) {
      queueWrite(
        { ...companionFile, filePath: companionPath },
        companionFile.byteOrderMark + rewrittenLines.join("\n"),
        `The repin companion ${companion.path}`
      );
    }
  } else if (companion.mode === "pin-literal") {
    const companionFile = readTextFile(companionPath);
    const original = companionFile.text;
    let updated = original;
    // Standalone tokens only: a SHA embedded in a longer hex constant is a
    // different reviewed value and must survive untouched.
    const replaceStandalone = (sha) =>
      updated.replace(new RegExp(`(?<![0-9a-fA-F])${sha}(?![0-9a-fA-F])`, "g"), () => targetSha);
    for (const replacedPin of [...workflowReplacedPins].sort()) {
      updated = replaceStandalone(replacedPin);
    }
    // A mechanical rewrite cannot tell a stale pin constant from a reviewed
    // historical witness, so it resolves neither and fails closed on both.
    // The check reads the rewritten text, because that is the state the offer
    // carries: a pin the replacement above healed now reads as the target, and
    // a companion that names the target holds a healed constant beside whatever
    // witness it also carries. A token that is still authorized, is not the
    // target, and is not the one any moved pin replaced was never a pin this
    // run healed, and one the rewrite cannot account for.
    const approvedLocks = lowered(policy.approvedLockShas);
    const standaloneTokens = [...updated.matchAll(/(?<![0-9a-fA-F])([0-9a-f]{40})(?![0-9a-fA-F])/g)]
      .map((match) => match[1]);
    const namesTarget = standaloneTokens.some((token) => token === targetSha);
    const unaccounted = standaloneTokens.some(
      (token) => token !== targetSha && approvedLocks.has(token)
    );
    if (unaccounted && !namesTarget) {
      throw new Error(
        `The pin-literal companion ${companion.path} still names an authorized pin that no ` +
          "workflow pin this rewrite removes accounts for. A mechanical edit cannot tell a " +
          "stale pin constant from a reviewed witness; review the companion and update it by hand."
      );
    }
    if (updated !== original) {
      companionChanges = 1;
      queueWrite(
        { ...companionFile, filePath: companionPath },
        companionFile.byteOrderMark + updated,
        `The repin companion ${companion.path}`
      );
    }
  } else if (companion.mode === "policy-snapshot") {
    // Mirror the reviewed allowlists exactly: the same content a consumer
    // snapshot refresh derives from this policy, so the diff a reviewer reads
    // is the authorization delta and nothing else.
    const snapshot = {
      schemaVersion: policy.schemaVersion,
      organization: policy.organization
    };
    for (const [key, value] of Object.entries(policy)) {
      if (reviewedSnapshotKeys.has(key)) {
        snapshot[key] = value;
      }
    }
    const companionFile = readTextFile(companionPath);
    const original = companionFile.text;
    const updated = `${JSON.stringify(snapshot, null, 2)}\n`;
    if (updated !== original) {
      companionChanges = 1;
      // The snapshot body is generated, but the mark is not: it belongs to the
      // file, not to the document, so a file that had one keeps it and a file
      // that had none does not gain one.
      queueWrite(
        { ...companionFile, filePath: companionPath },
        companionFile.byteOrderMark + updated,
        `The repin companion ${companion.path}`
      );
    }
  }
  report.changed += companionChanges;
  report.companions.push({ path: companion.path, mode: companion.mode, lines: companionChanges });
}
for (const write of pendingWrites) {
  fs.writeFileSync(write.filePath, write.content, "utf8");
}
process.stdout.write(`${JSON.stringify(report)}\n`);
EOF
}

# A clean worktree can hide a filter that rewrote other lines. Match both
# blobs in the saved tree to the planned bytes, and allow no mode changes.
verify_repin_bytes() {
  local directory="$1" report="$2" base="$3" tree="$4"
  printf '%s' "${report}" | node -e '
const { execFileSync } = require("node:child_process");
const report = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const expected = new Map(report.blobs.map((file) => [file.path, file]));
const diff = execFileSync("git", [
  "diff", "--raw", "--no-abbrev", "--no-renames", "-z", process.argv[2], process.argv[3], "--"
], { cwd: process.argv[1], encoding: "utf8" }).split("\0");
if (diff.pop() !== "" || expected.size === 0 || expected.size !== report.blobs.length) process.exit(1);
for (let i = 0; i < diff.length; i += 2) {
  const file = expected.get(diff[i + 1]);
  const change = /^:(100644|100755) \1 ([a-f0-9]{40}) ([a-f0-9]{40}) M$/.exec(diff[i]);
  if (!file || !change || change[2] !== file.before || change[3] !== file.after) process.exit(1);
  expected.delete(file.path);
}
if (expected.size) process.exit(1);
' "${directory}" "${base}" "${tree}" || {
    echo "Could not verify the staged bytes and modes against the planned rewrite." >&2
    return 1
  }
}

repin_remote_git() {
  local directory="$1" authorization="$2"
  shift 2
  CONSUMER_PUSH_AUTHORIZATION="${authorization}" git -C "${directory}" \
    -c credential.helper= \
    -c 'credential.helper=!f() { printf "username=build-lock-repin\npassword=%s\n" "${CONSUMER_PUSH_AUTHORIZATION}"; }; f' \
    "$@"
}

verify_repin_refs() {
  local directory="$1" authorization="$2" repository="$3" base="$4" base_tip="$5" branch_ref="$6" expected_head="$7"
  local base_row="${base_tip}"$'\t'"refs/heads/${base}" head_row="${expected_head}"$'\t'"${branch_ref}" remote
  remote="$(repin_remote_git "${directory}" "${authorization}" \
    ls-remote --refs "https://github.com/${repository}.git" "refs/heads/${base}" "${branch_ref}")" || return 1
  [[ "${remote}" == "${base_row}"$'\n'"${head_row}" || "${remote}" == "${head_row}"$'\n'"${base_row}" ]]
}

verify_repin_commit() {
  # A shallow fetch hides the parent. Read the raw header and require
  # exactly one parent and the tree from the reviewed index.
  git -C "$1" cat-file commit "$2" |
    LC_ALL=C awk -v base="$3" -v tree="$4" '
      NR == 1 { content = ($0 == "tree " tree) }
      NR == 2 { matches = ($0 == "parent " base) }
      /^$/ { body = 1 }
      !body && /^parent / { parents++ }
      END { exit !(body && content && matches && parents == 1) }
    '
}

write_repin_body() {
  # The fresh push and identical-branch recovery share one body.
  local repository="$1" body_file="$2" label="$3" target_sha="$4"
  local files="$5" notes="$6" uses_count="$7" ref_count="$8"
  local why="The build lock files need to match the authorized release ${label}."
  local changes="- Use the approved build lock commit \`${target_sha}\`."
  local uses_word="entries" ref_word="entries"
  if [ "${uses_count}" = 1 ]; then uses_word="entry"; fi
  if [ "${ref_count}" = 1 ]; then ref_word="entry"; fi
  if [ "${uses_count}" != "0" ]; then
    changes="${changes}
- Update ${uses_count} action \`uses:\` ${uses_word}."
  fi
  if [ "${ref_count}" != "0" ]; then
    changes="${changes}
- Update ${ref_count} policy checkout \`ref:\` ${ref_word}."
  fi
  if [ "${uses_count}" = "0" ] && [ "${ref_count}" = "0" ]; then
    changes="${changes}
- Refresh only the reviewed companion files."
  fi
  local merge="This offer needs a manual merge after review and required checks."
  if [ "${REPIN_REPOSITORY}" = all ]; then
    merge="The workflow requests auto-merge once. Required checks still apply."
  fi
  local evidence="The [repin run](https://github.com/${lock_repository_prefix}actions/runs/${GITHUB_RUN_ID}) verified ${files} in the index."
  local what="**What:**"
  if [ "${repository}" = "Ambiguous-Interactive/IshoBoy" ]; then
    what="**What changed:**"
  fi
  if [ "${repository}" = "Ambiguous-Interactive/DoxReloaded" ]; then
    cat > "${body_file}" <<EOF || return 1
DISCLOSURE: LLM-GENERATED TEXT

## Tasks

${changes}

## Why

${why}

## Result

${evidence}
${notes}

## Open

${merge}
EOF
  else
    cat > "${body_file}" <<EOF || return 1
DISCLOSURE: LLM-GENERATED TEXT

**Why:**
${why}

${what}
${changes}
- ${merge}

**How we know:**
${evidence}
${notes}
EOF
  fi
}

repin_offer_identity() {
  # Verify both tips before acting. After close, refs can move. Confirm
  # the closed state of the same PR by its stable node ID.
  local repository="$1" authorization="$2" pr_number="$3" base="$4"
  local head="$5" expected_head="$6" expected_base="$7" closed_id="${8:-}"
  GH_TOKEN="${authorization}" gh api graphql \
    -f owner="${repository%%/*}" \
    -f name="${repository#*/}" \
    -F number="${pr_number}" \
    -f query='query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        nameWithOwner
        pullRequest(number: $number) {
          id number state headRefName baseRefName headRefOid baseRefOid isCrossRepository
          author { login __typename }
        }
        squashMergeAllowed
        mergeCommitAllowed
        rebaseMergeAllowed
      }
    }' 2>/dev/null | jq -ers --arg repository "${repository}" --argjson number "${pr_number}" \
      --arg base "${base}" --arg base_oid "${expected_base}" --arg head "${head}" --arg oid "${expected_head}" \
      --arg closed_id "${closed_id}" '
      select(length == 1) | .[0] | select((has("errors") | not) or .errors == [])
      | .data.repository as $r | $r.pullRequest as $pr
      | select($r.nameWithOwner == $repository and $pr.number == $number
          and $pr.isCrossRepository == false and $pr.baseRefName == $base and $pr.headRefName == $head
          and $pr.author.__typename == "Bot" and $pr.author.login == "ambiguous-build-lock-automation"
          and ($pr.id | type == "string" and test("^PR_[A-Za-z0-9_-]+\\z")))
      | if $closed_id != "" then select($pr.state == "CLOSED" and $pr.id == $closed_id)
        else select($pr.state == "OPEN" and $pr.baseRefOid == $base_oid and $pr.headRefOid == $oid) end
      | [$pr.id, (if $r.squashMergeAllowed == true then "SQUASH"
          elif $r.mergeCommitAllowed == true then "MERGE"
          elif $r.rebaseMergeAllowed == true then "REBASE"
          else empty end)] | @tsv
    ' 2>/dev/null
}

confirm_repin_offer() {
  # A targeted run requires a verified PR. Fleet runs keep their
  # manual fallback when the auto-merge request cannot proceed.
  local repository="$1" authorization="$2" pr_url="$3"
  local base="$4" head="$5" expected_head="$6" expected_base="$7" success="$8" pr_number=""
  if [[ "${pr_url}" =~ ^"https://github.com/${repository}/pull/"([1-9][0-9]*)$ ]]; then
    pr_number="${BASH_REMATCH[1]}"
  fi
  # The mutation repeats the head check if the branch moves after this read.
  local method_line pr_id merge_method
  if [ -z "${pr_number}" ] || ! method_line="$(repin_offer_identity "${repository}" "${authorization}" "${pr_number}" \
    "${base}" "${head}" "${expected_head}" "${expected_base}")"; then
    [ "${REPIN_REPOSITORY}" = all ] || return 1
    local warning="repin offer${pr_number:+ #${pr_number}} is unconfirmed, so auto-merge was not requested. Check the URL and PR history."
    echo "::warning::${repository}: ${warning}" >&2
    printf '%s\n' "| \`${repository}\` | ${warning} |" >> "${GITHUB_STEP_SUMMARY}" || return 1
    return 0
  fi
  printf '%s\n' "| \`${repository}\` | ${success} |" >> "${GITHUB_STEP_SUMMARY}" || return 1
  pr_id="${method_line%%$'\t'*}"
  if [ "${REPIN_REPOSITORY}" != all ]; then
    [[ "${pr_id}" =~ ^PR_[A-Za-z0-9_-]+$ ]] || return 1
    printf '%s\n' "| \`${repository}\` | manual merge after review and required checks |" >> "${GITHUB_STEP_SUMMARY}" || return 1
    return 0
  fi
  merge_method="${method_line#*$'\t'}"
  if ! [[ "${merge_method}" =~ ^(SQUASH|MERGE|REBASE)$ ]]; then
    echo "::warning::${repository}: repin offer #${pr_number} has no allowed merge method; auto-merge was not requested." >&2
    printf '%s\n' "| \`${repository}\` | repin offer #${pr_number} is open; auto-merge was not requested (see the job log) |" >> "${GITHUB_STEP_SUMMARY}" || return 1
    return 0
  fi
  if ! GH_TOKEN="${authorization}" gh api graphql \
    -f id="${pr_id}" \
    -f method="${merge_method}" \
    -f expectedHeadOid="${expected_head}" \
    -f query='mutation($id: ID!, $method: PullRequestMergeMethod!, $expectedHeadOid: GitObjectID!) {
      enablePullRequestAutoMerge(input: {
        pullRequestId: $id, mergeMethod: $method, expectedHeadOid: $expectedHeadOid
      }) { pullRequest { number } }
    }' 2>/dev/null | jq -es --argjson number "${pr_number}" '
      length == 1 and (.[0] | ((has("errors") | not) or .errors == [])
        and .data.enablePullRequestAutoMerge.pullRequest.number == $number)
    ' >/dev/null 2>&1; then
    echo "::warning::${repository}: repin offer #${pr_number} auto-merge is unconfirmed. Check the PR, the \`Allow auto-merge\` setting and the ${merge_method} merge method." >&2
    printf '%s\n' "| \`${repository}\` | repin offer #${pr_number} auto-merge is unconfirmed (see the job log) |" >> "${GITHUB_STEP_SUMMARY}" || return 1
    return 0
  fi
}

list_repin_offers() {
  # A head name alone also matches forks and offers to another base.
  # Apply the same ownership checks to deduplication and closure. Reject
  # a full page before filtering because more offers could be missing.
  local repository="$1" base="$2" authorization="$3" head="$4" expected_base="$5" scan_bound=100
  shift 5
  local -a head_filter=()
  if [ -n "${head}" ]; then head_filter=(--head "${head}"); fi
  GH_TOKEN="${authorization}" gh pr list \
    --repo "${repository}" --base "${base}" "${head_filter[@]}" "$@" \
    --limit "${scan_bound}" --json number,state,headRefName,headRefOid,baseRefName,baseRefOid,isCrossRepository,author,url |
    jq -rs --arg repository "${repository}" --arg base "${base}" --arg head "${head}" \
      --argjson bound "${scan_bound}" --arg base_oid "${expected_base}" '
      if length != 1 or (.[0] | type) != "array" then error("unreadable offer list")
      elif (.[0] | length) >= $bound then error("the offer list may be truncated")
      elif (.[0] | length != (unique_by(.number) | length)) then error("duplicate pull request number")
      else .[0][] end
      | select(.isCrossRepository == false and .baseRefName == $base
          and .author.is_bot == true and .author.login == "app/ambiguous-build-lock-automation"
          and (.number | type == "number" and . > 0 and floor == .)
          and .url == ("https://github.com/" + $repository + "/pull/" + (.number | tostring))
          and (.headRefName | type == "string" and test("^automation/repin-lock-[0-9a-f]{7}\\z"))
          and ($head == "" or .headRefName == $head))
      | if $head != "" then [.number, .headRefName]
        elif .state == "OPEN" and .baseRefOid == $base_oid
          and (.headRefOid | type == "string" and test("^[0-9a-f]{40}\\z"))
        then [.number, .headRefName, .headRefOid]
        else error("could not verify the listed offer commits and state") end
      | @tsv
    '
}

close_superseded_offers() {
  # No permitted updates remain. Leave all branches in place and close
  # only this automation's open offers.
  local repository="$1" label="$2" target_sha="$3" authorization="$4" base="$5"
  local directory="$6" base_tip="$7" open_offers
  if ! open_offers="$(list_repin_offers "${repository}" "${base}" "${authorization}" "" "${base_tip}" --state open)"; then
    echo "::error::${repository}: could not list open repin offers." >&2
    return 1
  fi
  local closed=0 offer_number offer_branch offer_tip identity message
  while IFS=$'\t' read -r offer_number offer_branch offer_tip; do
    [ -n "${offer_number}" ] || continue
    # Earlier closes can take time. Check this PR and both live tips again.
    if ! [[ "${offer_number}" =~ ^[1-9][0-9]*$ && "${offer_branch}" =~ ^automation/repin-lock-[0-9a-f]{7}$ &&
        "${offer_tip}" =~ ^[0-9a-f]{40}$ ]] ||
      ! identity="$(repin_offer_identity "${repository}" "${authorization}" "${offer_number}" \
        "${base}" "${offer_branch}" "${offer_tip}" "${base_tip}")" ||
      ! verify_repin_refs "${directory}" "${authorization}" "${repository}" "${base}" "${base_tip}" \
        "refs/heads/${offer_branch}" "${offer_tip}"; then
      echo "::error::${repository}: cannot confirm the open offer and both commits before closing." >&2
      return 1
    fi
    if ! GH_TOKEN="${authorization}" gh pr close "${offer_number}" \
      --repo "${repository}" \
      --comment "No permitted lock-pin change remains to reach the authorized
release ${label} (\`${target_sha}\`). This offer is superseded, so the
automation closes it. A future release opens a new offer." >/dev/null 2>&1 ||
      ! repin_offer_identity "${repository}" "${authorization}" "${offer_number}" "${base}" \
        "${offer_branch}" "${offer_tip}" "${base_tip}" "${identity%%$'\t'*}" >/dev/null; then
      message="close of repin offer #${offer_number} is unconfirmed. Check the PR history."
      echo "::warning::${repository}: ${message}" >&2
      printf '%s\n' "| \`${repository}\` | ${message} |" >> "${GITHUB_STEP_SUMMARY}" || return 1
      return 1
    fi
    message="closed superseded repin offer #${offer_number}"
    echo "${repository}: ${message}" >&2 || return 1
    printf '%s\n' "| \`${repository}\` | ${message} |" >> "${GITHUB_STEP_SUMMARY}" || return 1
    closed=$((closed + 1))
  done <<< "${open_offers}"
  if [ "${closed}" != "0" ]; then
    echo "${repository}: closed ${closed} superseded repin offer(s); no permitted lock-pin change remains to reach ${label}." >&2
  fi
  printf '%s\n' "${closed}"
}

repin_consumer() {
  # The caller inspects this function's result, which makes bash ignore
  # errexit for the whole body, including subshells. Every fallible command
  # therefore carries an explicit status guard; a tolerated failure here
  # would be a false-success repin report.
  (
    local repository="$1" branch="$2" target_sha="$3" target_version="$4" authorization="$5"
    local directory="consumers/${repository#*/}"
    local label="${target_version:-${target_sha:0:7}}"
    local branch_name="automation/repin-lock-${target_sha:0:7}"
    rm -rf "${directory}" || exit 1
    if ! GH_TOKEN="${authorization}" gh repo clone "${repository}" "${directory}" -- \
      --single-branch \
      --no-tags \
      --depth 1; then
      echo "::error::${repository}: could not clone the default branch." >&2
      exit 1
    fi
    local checked_out base_tip report
    if ! checked_out="$(git -C "${directory}" symbolic-ref --quiet HEAD)" ||
      [ "${checked_out}" != "refs/heads/${branch}" ] || [ "${branch}" = "${branch_name}" ]; then
      echo "::error::${repository}: the default branch must match the enrolled base and differ from the offer branch." >&2
      exit 1
    fi
    if ! base_tip="$(git -C "${directory}" rev-parse --verify 'HEAD^{commit}')" ||
      ! [[ "${base_tip}" =~ ^[0-9a-f]{40}$ ]]; then
      echo "::error::${repository}: could not identify the reviewed base commit." >&2
      exit 1
    fi
    if ! report="$(rewrite_pins "${directory}" "${target_sha}" "${target_version}" "${repository}" verify)"; then
      echo "::error::${repository}: could not rewrite the lock references." >&2
      exit 1
    fi
    local changed
    if ! changed="$(printf '%s' "${report}" | jq -er '.changed | numbers')" ||
      ! [[ "${changed}" =~ ^[0-9]+$ ]]; then
      echo "::error::${repository}: could not read the rewrite report." >&2
      exit 1
    fi
    # Both counters come from the same report, so one reader keeps them
    # honest. A missing or non-numeric count is a malformed report, not a
    # count of zero: reading it as zero would let the pull request body
    # describe a mutation the diff contains.
    local uses_count ref_count
    if ! uses_count="$(printf '%s' "${report}" | jq -er '.uses | numbers')" ||
      ! ref_count="$(printf '%s' "${report}" | jq -er '.refs | numbers')" ||
      [[ ! "${uses_count}" =~ ^[0-9]+$ ]] || [[ ! "${ref_count}" =~ ^[0-9]+$ ]]; then
      echo "::error::${repository}: could not read the rewrite counts from the report." >&2
      exit 1
    fi
    # A false zero would authorize closing offers. Reconcile the counters
    # with each file, including companions that needed no change.
    if ! printf '%s' "${report}" | jq -e '
      def count: type == "number" and . >= 0 and . <= 9007199254740991 and floor == .;
      (.changed | count) and (.uses | count) and (.refs | count) and
      (.changed != 0 or (has("blobs") | not) or .blobs == []) and
      (.files | type == "array") and (.companions | type == "array") and
      all(.files[]; .lines | count and . > 0) and all(.companions[]; .lines | count) and
      (([.files[].lines] | add // 0) == .uses + .refs) and
      (.changed == .uses + .refs + ([.companions[].lines] | add // 0))
    ' >/dev/null; then
      echo "::error::${repository}: the rewrite counts must match the changed files." >&2
      exit 1
    fi
    local preserved preserved_count
    if ! preserved="$(printf '%s' "${report}" | jq -r '
      .skipped[] | "- `\(.path)` preserved; reviewed by \(.owner) until \(.expiresAt)"
    ')" || ! preserved_count="$(printf '%s' "${report}" | jq -er '.skipped | length')"; then
      echo "::error::${repository}: could not read the rewrite report." >&2
      exit 1
    fi
    local unmatched
    if ! unmatched="$(printf '%s' "${report}" | jq -r '
      .unmatched[] | "- `\(.path)` names a repin exception but no file exists at that path; remove the exception"
    ')" || ! printf '%s' "${report}" | jq -e '.unmatched' >/dev/null; then
      echo "::error::${repository}: could not read the rewrite report." >&2
      exit 1
    fi
    local companions
    if ! companions="$(printf '%s' "${report}" | jq -r '
      .companions[] | select(.lines > 0) | "- `\(.path)` (\(.mode))"
    ')" || ! printf '%s' "${report}" | jq -e '.companions' >/dev/null; then
      echo "::error::${repository}: could not read the rewrite report." >&2
      exit 1
    fi
    local unmatched_companions
    if ! unmatched_companions="$(printf '%s' "${report}" | jq -r '
      .unmatchedCompanions[] | "- `\(.path)` (\(.mode)) names a repin companion but no file exists at that path; review the enrollment policy entry"
    ')" || ! printf '%s' "${report}" | jq -e '.unmatchedCompanions' >/dev/null; then
      echo "::error::${repository}: could not read the rewrite report." >&2
      exit 1
    fi
    if [ -n "${preserved}" ]; then
      printf '%s\n' "${preserved}"
    fi
    if [ -n "${unmatched}" ]; then
      printf '%s\n' "${unmatched}" >&2
    fi
    if [ -n "${unmatched_companions}" ]; then
      printf '%s\n' "${unmatched_companions}" >&2
    fi
    # Use the run summary for the full exception record. Keep offer text
    # short enough for the consumers' review checks.
    local notes
    if ! notes="$(printf '%s' "${report}" | jq -r '
      [(.companions[] | select(.lines > 0) | "Updated `\(.path)` (\(.mode))."),
       (.skipped[] | "Kept `\(.path)` by exception until \(.expiresAt)."),
       (.unmatched[], .unmatchedCompanions[] | "Review missing `\(.path)`.")] | join(" ")
    ')"; then
      echo "::error::${repository}: could not summarize the reviewed files." >&2
      exit 1
    fi
    if [ -n "${preserved}${unmatched}${unmatched_companions}${companions}" ]; then
      printf '\n### Reviewed files for %s\n\n%s\n%s\n%s\n%s\n' \
        "${repository}" "${preserved}" "${unmatched}" "${companions}" "${unmatched_companions}" >> "${GITHUB_STEP_SUMMARY}" || exit 1
    fi
    # A single-repository request is for a new offer only. Leave older
    # offers for the scheduled run and consumer review.
    if [ "${changed}" = "0" ]; then
      local superseded_count=0
      if [ "${REPIN_REPOSITORY}" = all ] &&
        ! superseded_count="$(close_superseded_offers "${repository}" "${label}" "${target_sha}" "${authorization}" \
          "${branch}" "${directory}" "${base_tip}")"; then
        echo "::error::${repository}: superseded offer review is incomplete. Check the PR history." >&2
        exit 1
      fi
      local superseded_note=""
      if [ "${superseded_count}" != "0" ]; then
        superseded_note="; closed ${superseded_count} superseded repin offer(s)"
      fi
      if [ "${preserved_count}" != "0" ]; then
        printf '%s\n' "| \`${repository}\` | no permitted change for \`${label}\`; ${preserved_count} file(s) preserved by reviewed repin exceptions${superseded_note} |" >> "${GITHUB_STEP_SUMMARY:?GITHUB_STEP_SUMMARY is required}" || exit 1
      else
        printf '%s\n' "| \`${repository}\` | no permitted change for \`${label}\`${superseded_note} |" >> "${GITHUB_STEP_SUMMARY:?GITHUB_STEP_SUMMARY is required}" || exit 1
      fi
      exit 0
    fi
    local open_prs
    if ! open_prs="$(list_repin_offers "${repository}" "${branch}" "${authorization}" "${branch_name}" "${base_tip}" --state open)"; then
      echo "::error::${repository}: could not list open repin pull requests." >&2
      exit 1
    fi
    if [ -n "${open_prs}" ]; then
      printf '%s\n' "| \`${repository}\` | repin pull request for \`${label}\` is already open |" >> "${GITHUB_STEP_SUMMARY}" || exit 1
      exit 0
    fi
    local closed_prs
    if ! closed_prs="$(list_repin_offers "${repository}" "${branch}" "${authorization}" "${branch_name}" "${base_tip}" --state closed)"; then
      echo "::error::${repository}: could not list closed repin pull requests." >&2
      exit 1
    fi
    if [ -n "${closed_prs}" ]; then
      # Merging or closing the repin pull request is final for that target,
      # whoever closed it: a consumer close is a decline, and an automation
      # close removed a superseded offer. Re-offering would override that
      # state, so the repository is skipped and the summary records it. The
      # branch stays in place, so a manual reopen can restore an offer.
      printf '%s\n' "${repository}: a repin pull request for ${label} was closed; the automation left the closed repin pull request in place." >&2
      printf '%s\n' "| \`${repository}\` | repin pull request for \`${label}\` was closed; a closed offer is never re-offered |" >> "${GITHUB_STEP_SUMMARY}" || exit 1
      exit 0
    fi
    if ! git -C "${directory}" checkout -B "${branch_name}"; then
      echo "::error::${repository}: could not create ${branch_name}." >&2
      exit 1
    fi
    git -C "${directory}" config user.name "github-actions[bot]" || exit 1
    git -C "${directory}" config user.email "41898282+github-actions[bot]@users.noreply.github.com" || exit 1
    git -C "${directory}" add .github || exit 1
    # A reviewed companion can contain a Git pattern character.
    local companion_paths
    if ! companion_paths="$(printf '%s' "${report}" | jq -r '.companions[] | select(.lines > 0) | .path')"; then
      echo "::error::${repository}: could not read the companion paths from the rewrite report." >&2
      exit 1
    fi
    while IFS= read -r companion_path; do
      if [ -z "${companion_path}" ]; then
        continue
      fi
      if ! git -C "${directory}" --literal-pathspecs add -- "${companion_path}"; then
        echo "::error::${repository}: could not stage the companion artifact ${companion_path}." >&2
        exit 1
      fi
    done <<< "${companion_paths}"
    # Exit 1 means Git found a difference. A failed index read cannot
    # prove a change. Check for missing and unrelated files before push.
    local difference=0 expected staged count files
    git -C "${directory}" diff --cached --quiet || difference=$?
    if [ "${difference}" != 1 ] || ! git -C "${directory}" diff --quiet; then
      echo "::error::${repository}: could not confirm all changes were staged." >&2
      exit 1
    fi
    if ! expected="$(printf '%s' "${report}" | jq -ce '
      [.files[].path, (.companions[] | select(.lines > 0) | .path)] | sort
    ')" ||
      ! staged="$(git -C "${directory}" diff --cached --name-only --no-renames -z |
        jq -Rsec 'split("\u0000") | map(select(length > 0)) | sort')" ||
      [ "${expected}" != "${staged}" ] ||
      ! count="$(printf '%s' "${staged}" | jq -er 'length | select(. > 0)')"; then
      echo "::error::${repository}: the staged files must match the rewrite report." >&2
      exit 1
    fi
    local index_tree local_tip remote_tip branch_ref="refs/heads/${branch_name}"
    if ! index_tree="$(git -C "${directory}" write-tree)" ||
      ! [[ "${index_tree}" =~ ^[0-9a-f]{40}$ ]] ||
      ! verify_repin_bytes "${directory}" "${report}" "${base_tip}" "${index_tree}" ||
      ! git -C "${directory}" commit -m "ci: repin the build lock to ${label}" ||
      ! local_tip="$(git -C "${directory}" rev-parse --verify 'HEAD^{commit}')" ||
      ! [[ "${local_tip}" =~ ^[0-9a-f]{40}$ ]] ||
      ! verify_repin_commit "${directory}" "${local_tip}" "${base_tip}" "${index_tree}"; then
      echo "::error::${repository}: could not confirm the commit against the reviewed index and base." >&2
      exit 1
    fi
    local remote
    if ! remote="$(repin_remote_git "${directory}" "${authorization}" \
      ls-remote --refs "https://github.com/${repository}.git" "${branch_ref}")"; then
      echo "::error::${repository}: could not read the remote repin branch state." >&2
      exit 1
    fi
    remote_tip="${remote%%$'\t'*}"
    if [ -n "${remote}" ]; then
      # A previous run may have pushed the branch before PR creation
      # failed. Verify both its content and its history before reuse.
      if ! [[ "${remote_tip}" =~ ^[0-9a-f]{40}$ && "${remote}" = "${remote_tip}"$'\t'"${branch_ref}" ]] ||
        ! repin_remote_git "${directory}" "${authorization}" \
          fetch --depth 1 "https://github.com/${repository}.git" "${branch_ref}"; then
        echo "::error::${repository}: could not fetch the existing repin branch." >&2
        exit 1
      fi
      local fetched_tip remote_tree
      if ! fetched_tip="$(git -C "${directory}" rev-parse --verify 'FETCH_HEAD^{commit}')" ||
        [ "${fetched_tip}" != "${remote_tip}" ]; then
        echo "::error::${repository}: the existing repin branch changed during recovery." >&2
        exit 1
      fi
      if ! remote_tree="$(git -C "${directory}" rev-parse --verify 'FETCH_HEAD^{tree}')"; then
        echo "::error::${repository}: could not compare the existing repin branch content." >&2
        exit 1
      fi
      if [ "${remote_tree}" != "${index_tree}" ]; then
        printf '%s\n' "${repository}: an existing repin branch holds different content; the automation left the stale repin branch untouched." >&2 || exit 1
        printf '%s\n' "| \`${repository}\` | existing repin branch has different content; left untouched |" >> "${GITHUB_STEP_SUMMARY}" || exit 1
        exit 0
      fi
      if ! verify_repin_commit "${directory}" "${fetched_tip}" "${base_tip}" "${index_tree}"; then
        echo "::error::${repository}: the existing repin branch must contain a single commit on the reviewed base." >&2
        exit 1
      fi
    fi

    files="${count} files"
    if [ "${count}" = 1 ]; then files="1 file"; fi
    local body_file expected_head="${remote_tip:-${local_tip}}"
    body_file="$(mktemp "${RUNNER_TEMP:?RUNNER_TEMP is required}/repin-consumer-locks.XXXXXX")" || exit 1
    trap 'rm -f -- "${body_file}" || exit 1' EXIT
    write_repin_body "${repository}" "${body_file}" "${label}" "${target_sha}" \
      "${files}" "${notes}" "${uses_count}" "${ref_count}" || exit 1
    echo "${repository}: planned offer ${branch_ref} at ${expected_head}." >&2 || exit 1
    if [ -z "${remote_tip}" ]; then
      # The empty lease permits creation only. Push the verified commit by ID.
      if ! repin_remote_git "${directory}" "${authorization}" push --no-follow-tags --force-with-lease="${branch_ref}:" \
        "https://github.com/${repository}.git" "${local_tip}:${branch_ref}"; then
        echo "::error::${repository}: cannot confirm the push. Check ${branch_ref} at ${local_tip} before retrying." >&2
        exit 1
      fi
    fi

    # Read both remote refs together after the push or recovery.
    if ! verify_repin_refs "${directory}" "${authorization}" "${repository}" "${branch}" \
      "${base_tip}" "${branch_ref}" "${expected_head}"; then
      echo "::error::${repository}: cannot confirm the reviewed base and offer before PR creation." >&2
      exit 1
    fi
    local pr_url details="(${files})"
    if [ -n "${remote_tip}" ]; then
      details="from the existing branch"
    elif [ "${preserved_count}" != "0" ]; then
      details="(${files}, ${preserved_count} preserved)"
    fi
    if ! pr_url="$(GH_TOKEN="${authorization}" gh pr create \
      --repo "${repository}" --base "${branch}" --head "${branch_name}" \
      --title "ci: repin the build lock to ${label}" --body-file "${body_file}" 2>/dev/null)" ||
      ! confirm_repin_offer "${repository}" "${authorization}" "${pr_url}" \
        "${branch}" "${branch_name}" "${expected_head}" "${base_tip}" "opened repin pull request to \`${label}\` ${details}"; then
      echo "::error::${repository}: cannot confirm the offer. Check ${branch_ref} at ${expected_head} and its PR history before retrying." >&2
      exit 1
    fi
  )
}

repin_consumers() {
  local authorization="${CONSUMER_AUTHORIZATION:?CONSUMER_AUTHORIZATION is required}"
  [[ "${GITHUB_RUN_ID:?GITHUB_RUN_ID is required}" =~ ^[1-9][0-9]*$ ]] || exit 1
  : "${GITHUB_STEP_SUMMARY:?GITHUB_STEP_SUMMARY is required}"
  local rows
  rows="$(selected_consumers)" || exit 1
  local target_line target_sha target_version
  if ! target_line="$(resolve_repin_target)"; then
    echo "::error::Could not resolve the repin target from the reviewed policy." >&2
    exit 1
  fi
  target_sha="${target_line%%$'\t'*}"
  target_version="${target_line##*$'\t'}"
  local failed=false
  local repository branch
  while IFS=$'\t' read -r repository branch; do
    if ! repin_consumer "${repository}" "${branch}" "${target_sha}" "${target_version}" "${authorization}"; then
      printf '%s\n' "| \`${repository}\` | failed; see the job log |" >> "${GITHUB_STEP_SUMMARY}" || exit 1
      failed=true
    fi
  done <<< "${rows}"
  if [ "${failed}" = true ]; then
    echo "::error::At least one consumer repin failed; the run is red so the gap stays visible." >&2
    exit 1
  fi
}

case "${1:-}" in
  resolve-scope) resolve_scope ;;
  rewrite-pins)
    shift
    rewrite_pins "$@"
    ;;
  repin-consumers) repin_consumers ;;
  *)
    echo "usage: $0 <resolve-scope|rewrite-pins <directory> <target-sha> <target-version> <repository>|repin-consumers>" >&2
    exit 2
    ;;
esac
