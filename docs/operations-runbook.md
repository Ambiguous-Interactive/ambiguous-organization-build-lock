# Unity Build Lock Operations

This is the steady-state operator runbook for the organization Unity build
lock. The completed migration and incident chronology are preserved in
[Historical Secure Two-Seat Unity Rollout](secure-two-seat-rollout.md).

Never put Unity serials, App private keys, tokens, raw licensing logs, or
reversible credential transformations in a repository, issue, workflow
summary, or artifact. Operational evidence is limited to repository and run
identity, physical runner name, timestamps, reason codes, opaque reservation or
incident IDs, and non-reversible digests.

## Live configuration

The committed sources of truth are
`locks/wallstop-organization-builds.config.json` for live capacity controls and
`docs/operations-facts.json` for the reviewed schema, release, and inventory:

- State schema: `5` (account health enabled)
- Maximum holders: `2`
- Runner serialization: `enabled`
- Resource lifecycle: `enabled`
- Confirmed-cleanup cooldown: `1` second
- See [`publishedRelease`](operations-facts.json) for the latest release
  authorized for lock and standard return actions. Pin its full commit SHA.
  Review Darwin return approval separately in `unity-enrollment-policy.json`.

The one-second cooldown remains the live value. Issue #60 tracks literal zero,
but the concurrent shared-entitlement return collision in issue #83 must be
resolved with independently returnable identities and live reconciliation
before a zero-cooldown claim is safe. Do not describe zero as live.

Effective capacity is `maxHolders` minus active holders and
capacity-consuming reservations. A normal confirmed-cleanup cooldown consumes
one slot until it expires. A runner quarantine consumes one slot until
same-runner recovery or an exact-ID operator recovery. A global account
incident blocks all new admission regardless of nominal capacity.

## Enrolled consumers

`unity-enrollment-policy.json` is the authoritative reviewed paid or
lock-aware perimeter. It retains this required baseline:

- `Ambiguous-Interactive/DoxReloaded` <!-- enrollment-baseline -->
- `Ambiguous-Interactive/DxAudio` <!-- enrollment-baseline -->
- `Ambiguous-Interactive/DxMessaging` <!-- enrollment-baseline -->
- `Ambiguous-Interactive/IshoBoy` <!-- enrollment-baseline -->
- `Ambiguous-Interactive/qora-redux` <!-- enrollment-baseline -->
- `Ambiguous-Interactive/unity-builder` <!-- enrollment-baseline -->
- `Ambiguous-Interactive/unity-helpers` <!-- enrollment-baseline -->

The registry also includes `Ambiguous-Interactive/DxTerminal` on `master`.
Its reviewed context is `Unity CI Success`. Confirm the licensed canary and
seat cleanup before enforcing this context on the consumer branch.

Enrollment changes are reviewed policy changes, not automatic consequences of
organization ownership. Run the secretless `Request Unity repository
onboarding` workflow from `main`; its trusted consumer verifies the requested
repository metadata and opens a registry-only pull request. Review the retained
metadata evidence, add the matching merge-policy expectation, and set the same
required contexts in both files before merging. The continuous audit checks the
new consumer after the policy reaches `main` and reports drift in the central
issue. Follow [Consumer Enrollment](consumer-enrollment.md) for the
consumer-side rollout.

## Continuous enrollment audit

`unity-enrollment-policy.json` is the reviewed extensible repository registry
and immutable lock-action allowlist. The `Organization Unity enrollment audit`
workflow runs daily at `23 8 * * *` and also runs
after relevant policy changes reach `main`. It uses the reader App to check out
each current default branch without persisting credentials, analyzes exact Git
objects without executing consumer code—including immutable workflows, actions,
and checked-in PowerShell scripts—and revalidates every default-branch head
before reporting. When a consumer pushes while the audit runs, the audit
re-clones the advanced repository, re-analyzes the refreshed snapshots, and
fails closed after the bounded refresh attempts.

The audit derives the reader-App token scope, checkout targets, and exact-head
revalidation set from the validated registry. The required baseline cannot be
removed, repositories outside `Ambiguous-Interactive` are rejected, and
duplicate or malformed entries fail closed. A policy that is not valid UTF-8
is refused before it is parsed, because the JSON decoder would replace a byte
it cannot read with U+FFFD and the audit would then decide from a value the
repository never wrote. A policy over the 64 KiB bound is refused on its size
first, whatever else is wrong with it.

Repository additions start with the secretless `Request Unity repository
onboarding` workflow on `main`. Its trusted-main `workflow_run` consumer rejects
unsuccessful, off-main, and cross-repository requests before using credentials.
It then scopes a reader-App token to the requested repository and verifies the
canonical full name, default branch, fork status, and exact branch-head SHA.
The generated registry-only PR retains those sanitized facts and the evidence
run URL. A repository typo, stale branch declaration, or missing reader-App
installation therefore fails before a PR can be opened or merged.
Default branches are additionally restricted to the audited URL-safe ASCII
subset (`A-Z`, `a-z`, `0-9`, `.`, `_`, `@`, `+`, `-`, and `/`) before they are
used in any GitHub REST ref path; percent escapes and fragment markers are
rejected rather than interpreted.

Manual operation starts the secretless `Request organization Unity enrollment
audit` workflow. Its completed run triggers the secret-bearing audit through
`workflow_run`, whose definition and executable policy are loaded from trusted
`main`. The secret-bearing workflow deliberately has no direct
`workflow_dispatch` trigger, so selecting a feature-branch ref cannot expose the
reader App credential to branch-controlled workflow code.

The audit fails closed if a repository, workflow, reachable checked-in
PowerShell script, commit, reader credential, exception, or revalidation result
is missing or ambiguous. Findings contain
only repository, commit, workflow path, job, classification, and stable reason
code. They never contain matched source. The workflow opens or updates one
marker-fenced drift issue and closes it only after a complete clean audit.
Never copy matched workflow source,
secret values, or raw API responses into that issue. The sanitized active
inventory and exact commit list in the issue are the retained evidence linked
to issue #42 and rollout tracker #30.

The complete source-free JSON audit is retained as a 30-day Actions artifact.
The issue includes its validated exact artifact URL, total finding and
inventory counts, a deterministic bounded preview, and explicit omitted-row
counts. Use the artifact—not the preview—as the complete evidence set. Artifact
upload/link validation and issue synchronization are mandatory; failure keeps
the workflow red.

A complete scan that finds policy drift keeps the run green. Retrieval,
analysis, head-revalidation, or issue-sync ambiguity fails the run, because no
trustworthy policy result was established. The standalone audit command returns
nonzero for both drift and incomplete evidence.

A green run means the audit read every repository. It does not mean the policy
matched. The open drift issue is the state an operator acts on. The run names the
same drift. Its summary lists every repository that carries a finding, with the
finding count and the reason codes for that repository. A warning annotation
counts every reason code with its full count. A clean run says so in its summary.
The `Organization merge-policy audit` reports drift the same way. Every reason
code maps to its reviewed fix in
[Consumer Enrollment](consumer-enrollment.md).

Synthetic or deliberately disabled Unity-shaped workflows require an explicit
registry exception with repository, path, classification, owner, and RFC3339
expiry. An expired, unused, duplicate, or unregistered exception is drift. A
paid-serial job cannot be excepted from lifecycle enforcement. A canonical
hosted recovery job is inventoried separately as `fallback-cleanup`; it must
remain incapable of acquisition or activation and must prove exact
literal source identity, a release-only failure-propagating job, and hosted
aggregate coverage instead of pretending to perform a second paid Unity
lifecycle.

## Consumer repin automation

Run `Auto release` from protected `main`. The authorization step checks
the checkout against the current remote commit. The policy and release
record must match that commit. The step checks `main` and all stable
release tag objects before it pushes an offer, creates a draft or
requests CI. A new alias can change the target. The major alias and
prerelease tags do not select a release.
If `main` changes before the push, start a new run from its current tip.

Each release authorization PR must update `publishedRelease` and the two
standard allowlists together. Verify both tags on the remote. The new tag
must resolve to the proposed commit. For a new release, verify the tag
against the publishing run's commit. Stop if a cached tag changes
commits during the fetch. A retry can run on a later main commit.

Both release commits must be in the first-parent history of `main`.
A new release must follow the previous approved release on that path.
A commit from a merged side branch does not qualify. Before you merge,
compare the proposed SHA with the original publishing run. A tag can
move to another valid commit on that path before a retry checks it out.

The writer App creates a draft. The workflow verifies the PR receipt,
writer, branches and commits before requesting `Build lock CI`. A retry
checks an open draft or ready PR without changing it. Stop if the PR
history is ambiguous or the offer differs from the expected commit.

The reviewer marks the draft ready. First verify the publication,
both release tags and the offer against current `main`. Check the two
files and the CI result on the exact head. Run `Build lock CI` manually
if the request failed. Keep a stale offer in draft. Update the same
draft if needed and repeat the checks. Closing without merge declines
the release and stops automatic offers.

The workflow never deletes an authorization branch. A lost response can
hide an accepted draft. Even after a refusal, another draft can use the
same commit before it appears in a listing.

Wait for `Auto release` to finish. Before any manual intervention, check
the exact `release-authorization/` branch, its owner and the full commit
in the failure log. Check for a draft, a ready PR or a prior decline.
If the owner or commit differs, stop and contact the branch owner.
Never overwrite a different offer.

For an existing draft, use the review steps above. Verify the writer
App's access before recovery or retry. If no PR exists and `main`
has not changed, a fresh run can reuse the branch. It checks
the tree, parent, identities and message. Only commit times can differ.

If `main` advanced after the push, the old parent blocks reuse for
that version. Check the newest stable publication first. If a newer
release superseded the offer, leave the old branch alone. Start a
fresh run for the newer release. Never force an older version.

For the same release, retire a confirmed orphan only as follows.
Stop if any check is uncertain.

1. Agree on a quiet window with all branch and PR writers, including
   automation. Keep it through confirmation of removal. A Git lease
   cannot detect a new PR on the same commit.
2. Match `refs/heads/release-authorization/vX.Y.Z` and its full SHA
   to the original failed run. Confirm that run pushed the branch.
   Its only parent must be that run's old `main` commit. Compare
   `unity-enrollment-policy.json` and `docs/operations-facts.json` with
   that parent. Confirm the branch contains no other work.
3. Check the complete PR history for the branch. Stop for any draft,
   open or closed PR, prior decline, or lost or pending response.
   An empty listing alone cannot settle an uncertain request.
4. Obtain the repository owner's explicit decision to remove that
   exact ref at that SHA. Only the owner or a maintainer explicitly
   authorized for this removal may proceed. Save and verify a local
   recovery ref for the commit.
5. Recheck the release, remote SHA and PR history. Delete only that branch
   with a lease requiring the unchanged full SHA. Stop on a mismatch.
   Confirm the remote branch is absent before ending the quiet window.

Start a fresh `Auto release` run from current protected `main`. Check
the selected stable release and tag against its original publishing
run again. Review the new draft and its CI results before approval.
Recovery grants no release authorization.

Check the previous record against
the highest stable version tag on an approved lock commit. That commit
must also have standard return approval. The list order does not establish
the version. Untagged exceptions do not select a release. Each stable
tag must identify a commit. Check the policy for duplicate fields or
numbers that change during JSON conversion before you retry a failed check.

Check which tag consumers would select after approval. A second, higher
tag on the same commit would change the result. Reject numeric versions
with leading zeros on any approved or proposed commit. Stop if the facts
or tags disagree. Merging the PR authorizes the new pins. Publishing a tag
alone grants no approval.

The scheduled `Repin consumer lock references` workflow removes the manual
repin step from consumer adoption. On each run it resolves the repin target
from the reviewed policy itself: the newest authorized release tag that both
`approvedLockShas` and `approvedReturnShas` approve. An untagged or
return-unapproved SHA is never a target, so repins cannot outrun the human
authorization merge.

For each enrolled repository the workflow clones the default branch, rewrites
only the `@<sha>` suffix of `uses:` references to this repository's actions
(plus the `# vX.Y.Z` comment: a moved pin without a comment gains one, and a
comment that is not a version stays; each comment keeps the exact gap its own
line already has, and a new one takes the gap the repository already uses),
carries the reviewed companion files
named in the policy through their mechanical rewrites, and opens one pull
request per repository on the stable branch prefix `automation/repin-lock-`.
The per-repository result is recorded in the run summary; any repository
failure keeps the run red. Idempotency: a repository with no stale reference
is skipped, and an open repin pull request for the same target is never
duplicated. When the rewrite moves no pin, no permitted lock-pin change
remains to reach the authorized release. The automation closes every open
pull request whose head branch matches `automation/repin-lock-<short sha>`
as superseded. The close comment names the release. The run summary records
the count. Offers on any other branch are never touched. A closed repin
pull request is final for that target, whoever closed it. A consumer close
is a decline. The automation skips that repository with a summary row, and
it never updates the branch underneath the closed pull request; a manual
reopen can restore the offer. A
repin branch without an open or closed pull request is a partially failed
run; the next run reuses it only when its content matches the current repin
exactly, opens the pull request from it, and never force-updates a branch
that holds other work.

An existing open repin pull request for the same target is not updated
automatically. The offer keeps each repository's own comment spacing, so a
formatter no longer rejects it for the gap. If an offer still fails a consumer
lint, fix the workflow comments by hand in the format the repository's
formatter accepts, then close the offer. That target's offer is final, so the
next release opens a new one. Automation does not rewrite an open pull request
branch.

The rewrite checks everything before it writes anything. A comment-spacing
refusal names the repository, the file, and the line to fix: a line needs a
version comment but the lock pins carry none, or carry more than one comment
gap, or an existing version comment separates the pin with something other than
spaces. A symlink or companion refusal names the path it refuses. Every one of
those refusals leaves the checkout byte-identical,
so the fix is to change those comments in the format the repository's own
formatter accepts, then let the next run open a new offer. The same applies to
a symlink under `.github`, which the rewrite refuses rather than following; to
a `repinCompanions` entry that is not a regular file; and to one whose path
cannot be read at all, which is not the same as a missing companion and
surfaces as the raw filesystem error rather than a named one. Only a write that
fails while the buffered changes are being committed cannot be undone, and it
emits no report, so nothing is staged or pushed.

The rewrite writes a file only when it changes one, so a file it cannot
read as UTF-8 is refused at that point. Node replaces every byte it cannot
decode with U+FFFD, three bytes long, so writing such a file back would
destroy a byte the pin does not name. Re-save the file as UTF-8 and let the
next run open a new offer. A file the rewrite reads and leaves alone is not
refused, because it cannot lose a byte. It stays as the consumer wrote it.
A changed file changes exactly. A multi-byte character, a tab, a missing
final line feed, and a byte order mark all come back as they were. A
`policy-snapshot` companion is the exception: that mode generates the whole
document, so it replaces the body and keeps only the mark. A byte order mark
is read as encoding metadata rather than content, so a pin on the first line
of a file the mark opens moves instead of staying behind a green run.

Every tool that reads the reviewed policy refuses a policy that is not valid
UTF-8. That covers the release authorization and the repository onboarding,
which write it back, and the enrollment and merge-policy audits, which only
read it. Each run makes that refusal before any other step reads the file. The
shell also reads the file with `jq`, which substitutes a byte it cannot read
instead of failing, so no step reaches it. The merge-policy expectations file
and a consumer's published attestation are refused the same way, and each run
validates them before any later step reads them. None of them moves a byte
order mark, because a mark is invalid JSON and Node and all three Go analyzers
reject one. The lock runtime refuses a lock state file that is not valid UTF-8
for the same reason. A history commit it cannot read is a gap in the peer
timeline, never a peer that does not exist.

An escaped lone surrogate, such as `"\ud800"`, is a second door to the same
substitution. The escape is six valid ASCII bytes. The encoding check above
cannot see it. Go has no value for the code point, so its decoder writes U+FFFD
and returns no error.

All three Go analyzers refuse such a file by name. So do the merge-policy
expectations parser and the consumer attestation parser. Every other JSON reader
of evidence refuses the same two doors through the same rule: the GitHub issue
client, both drift issue readers, the build lock incident audit, and the skill
metadata reader. We measured the other readers. A JavaScript string holds a lone
surrogate, and `JSON.stringify` writes it back as an escape. So the release
authorization rewrites the file without changing the escape. The consumer repin
reads the file and never writes it.

A refusal an operator cannot act on is a weak evidence set. So every refusal the
decoder could not represent exactly names what was being read and what was lost,
and both audits publish that cause. A merge-policy retrieval finding carries the
cause and the read that failed. A consumer attestation the decoder could not
represent exactly carries the cause in the issue table, because that consumer has
to fix it. A Unity enrollment retrieval or analysis finding carries the cause in
the retained artifact and the run summary, because a cause can name a file in a
consumer repository. The run summary lists at most 20 causes and says how many
more the artifact holds.

The other refusals carry no cause. A pagination guard, a size bound, a duplicate
identity, an HTTP status, and every decoder syntax error answer with their own
reason code and no cause, because the cause is the run log or a rule the reader
names on its own. A finding with no cause has no row in the run summary, so a
row there always names a specific read and a specific reason.

A cause is not only an unreadable file. The merge-policy audit publishes one
only for the two encoding doors. The Unity enrollment audit publishes one for
every retrieval and every analysis failure, so a cause there can be a refused
commit, a refused origin, or a rule a consumer workflow broke, and the code
column says which. Read the code column before the cause.

`jq` 1.6 stops on an escaped high surrogate and reports a parse error. It does
not see an escaped low surrogate. It writes U+FFFD and exits 0. Every workflow
that reads the file with `jq` runs a Go refusal first. No `jq` step reaches
such a file.

The LLM harness reports a `.llm` document and a `progress/` record it cannot
read rather than scanning a lossy copy. A substitution in a copy would break
the credential pattern the record is audited for, and would hide the finding.

Dependabot reads a SHA pin only through its `# vX.Y.Z` comment, so the
rewrite gives every moved pin one and pins stay Dependabot-visible
(2026-09-09 issue 263). A non-empty target version must match
`vMAJOR.MINOR.PATCH`, or the rewrite fails closed; the scheduled resolver
emits only that grammar. Dependabot cannot carry companion rewrites or
release authorization: a pin to an unauthorized SHA fails closed as
`unapproved-lock-ref`, and a companion repository that merges a
Dependabot-only pin update leaves its offered commit incomplete. The central
repin offer stays the complete update. When either merge answers the
adoption first, the next run closes a superseded central offer; a
Dependabot pull request is outside the automation branch filter, so the
run never touches it. An orphan branch pushed before comment or spacing
normalization may differ from current output. Delete that orphan once; the
next run pushes a fresh branch.

A reviewed, expiring `repinExceptions` entry in
`unity-enrollment-policy.json` protects one workflow file in one repository
from repinning. Use it only when a pin-only update would move a caller to an
action whose input contract the caller cannot satisfy. Each entry names the
repository, the top-level `.github/workflows/` YAML file, the reason, the
review owner, and an RFC3339 expiry. The registry parser rejects malformed
entries, and the rewrite fails closed when an exception has expired. A
preserved file stays untouched and is listed in the run log and the repin
pull request body; the run summary records the count. An exception whose file
no longer exists is reported in the run log, so stale entries stay visible
until a reviewer removes them. The scheduled enrollment audit reports the
same staleness as operator-visible findings: an expired entry and an entry
whose protected file no longer exists on the audited default branch become
`expired-repin-exception` and `stale-repin-exception` findings in the drift
issue. Keep the rewrite behavior unchanged; the audit finding is the visible
report, and the rewrite failure is the safety gate.

A reviewed `repinCompanions` entry in `unity-enrollment-policy.json` names
one consumer file that derives its content from the pin, with one mechanical
rewrite mode. `pin-lines` applies the same `uses:` pin rewrite to every line
of the file. `pin-literal` replaces the pinned SHAs that this rewrite
removes, as standalone tokens only, so a SHA embedded in a longer hex
constant survives. The path may be under `.github/`. It must not name a
`.yml` or `.yaml` file there, whatever its case, because the `uses:` pin
rewrite walks every lowercase-named one and two writers on one file would
be two interpretations of one pin. The refusal is case-insensitive, so a
`.YAML` file is refused even though the walk ignores it. A `pin-literal` companion that names an
authorized pin no moved pin accounts for, and no target of its own, still
carries a stale pin, and the rewrite fails closed: it cannot tell a stale
pin constant from a reviewed historical witness, so an operator updates
that file by hand. The check reads the rewritten text, because that is the
state the offer carries: a pin the replacement healed now reads as the
target, and a companion that names the target holds a healed constant
beside whatever witness it also carries. A companion that names both a
healed constant and an unrelated approved pin passes; treat the extra pin
as a witness unless you know otherwise. `policy-snapshot` mirrors
the reviewed `approved*Shas` lists exactly, the same content a consumer
snapshot refresh derives from the policy. The registry parser rejects a
malformed entry, and the rewrite accepts only the reviewed policy fields.
The rewrite lists each changed companion in the run log and the pull
request body. A companion whose file no longer exists is reported in both
places. That visibility comes from repin runs only; the enrollment audit
has no companion finding, so a stale entry in a repository that no longer
receives repin offers stays invisible until the next repin.

The rewrite also moves a checkout `ref:` that pins this repository, because a
consumer that fetches the central policy at one release while its actions run
another release has a split offer. The anchor is the sibling `repository:` key
of the same `with:` block, never the value of the `ref:`: an enrolled consumer
checks out a different repository at a literal 40-character commit, and a
value-only rule would redirect that checkout. A `ref:` moves when the `with:`
block is a key of a step, the step runs `actions/checkout` at 40 lowercase
hexadecimal characters, the block names this repository, the `ref:` is a direct
child key of that block, and the value is 40 lowercase hexadecimal characters.
The `with:` block may be written before or after the `uses:` it belongs to.
Only the SHA is replaced. The key spelling, the gap on either side of its
colon, the indentation, any `- ` in front of the key, a comment already on the
line, the whitespace behind that comment and the line terminator are all
written back as they were read, and no version comment is added because
Dependabot does not read a `ref:`. A moved `ref:` joins the set of pins a
`pin-literal` companion may follow, so a constant that names the same commit
heals with the workflow that named it. A `policy-snapshot` companion is built
from the policy allowlists instead and does not follow the moved-pin set.

The rewrite reads a `with:` block, not YAML. A value it cannot read as a
commit and a key it cannot read as a key are not evidence, so these stay
as the consumer wrote them, with no warning and no red run:

- an expression, such as `ref: ${{ steps.policy_pin.outputs.sha }}`.
- a branch or a tag.
- an uppercase SHA.
- a quoted `ref:` value, in single or double quotes.
- a `ref:` value carrying a tag or an anchor, such as `ref: !!str <sha>`.
- a `ref:` with a comment and no space in front of it, which YAML reads as
  part of the plain scalar.
- a quoted `repository:` value, in single or double quotes.
- a `with:` with a tag or an anchor on it.
- a flow mapping on one line, such as `with: {repository: ..., ref: ...}`.
- a `with:` that is not inside a step, so the pair under it is not a
  checkout's inputs. A `with:` on a step that is not `actions/checkout` is the
  same case, and a `with:` written beside a sequence item belongs to no step.
- a `uses:` on the step carrying a tag or an anchor in front of the key. A
  quoted key and a `uses:` on the line below the step's marker are read.
- a step whose `uses:` is not `actions/checkout` at 40 lowercase hexadecimal
  characters: a tag such as `actions/checkout@v4`, an uppercase commit, a name
  in another case, 39 or 41 characters, or a quoted value.
- a step written as a bare `-` with its keys on the lines after it, and a step
  that is an alias or a merge of another one.
- a block that names this repository twice, or that writes `ref:` twice.
- a `ref:` whose value is a folded block scalar, such as `ref: >-`.
- a `ref:` indented with a tab in a block whose other keys are indented with
  spaces.
- a `repository:` value this repository names with a trailing slash, or as
  a folded scalar such as `repository: >-`.
- a `repository:` value in any other spelling, such as a URL.

A `uses:` pin line is read with the same key machinery. A bare or quoted key, a
space before its colon, and a repository name in any case all name the pin a
reader accepts, so all of them move, and the line is rebuilt from the key, its
marker and its gap so the spelling comes back out as it was written. A key in
another case is read too: it is not a `uses:` key to GitHub's own schema, so a
workflow carrying one fails validation there anyway, and reading it keeps a
spelling from freezing a pin behind a green run.

These stay put on a `uses:` line: a tag or an anchor on the key or the value, a
flow mapping, a quoted value, a tag instead of a commit, a commit that is not
40 lowercase hexadecimal characters, a `#` with no separation space, and a
repository with no action path under it, which names this repository rather
than an action of it. Whitespace after the value is not part of the pin and
does not stop it moving.

A comment after `repository:`, after the `ref:` value, on the `with:` line
itself or on the step's `uses:` line is read, so none of those keeps the pin
behind.

The first two are the consumer's own choice and usually self-healing. The
rest are a real gap: such a `ref:` does not move, so the offer still
splits. No enrolled consumer writes one of those shapes today. For four
of them the consumer's own contract check stays green, because a YAML
parser reads a quoted value, a tag, an anchor, and a flow mapping as the
same mapping, so the remedy is to write the block form on an
`actions/checkout` step with a plain lowercase SHA, and to read the `ref:`
in the offer. A workflow written
inside a `run: |` body is text, not structure, so a `uses:` line or a
`repository:`/`ref:` pair there is a sample and is left exactly as written.

The workflow mints one installation token per run through the automation App
(`BUILD_LOCK_APP_*` credentials). Both Apps are installed org-wide by
operator decision; the token stays scoped to exactly the enrolled repository
list with Contents write, Pull requests write, and Workflows write
(workflow-file edits are refused without that permission). The reader App
never gains write. The automation never force-pushes, never edits a default
branch, and never uses a PAT. Each offer it opens enables auto-merge, so
GitHub merges only after the consumer's required checks and merge rules pass
(decision on #266, 2026-09-09). The request happens once at offer creation;
a later consumer disable is never undone. A refused request leaves the offer
open, keeps the run green, and adds one summary row, so the gap stays
operator-visible. The repository-level opt-out is the `Allow auto-merge`
setting.

## Credential and App boundary

The required steady-state boundary is:

- The writer App is installed only on
  `Ambiguous-Interactive/ambiguous-organization-build-lock` with Metadata read
  and Contents write. Acquire and release request a repository-restricted token.
- The reader App is installed only on the reviewed consumer inventory. It has
  Actions read, Contents read, Metadata read, organization self-hosted
  runners read, and Administration read. Each operation requests only the
  permissions and repositories it needs: preflight uses runner inventory,
  reaping uses Actions/Metadata, the central policy audit uses Contents, and
  the central merge-policy audit uses Administration read and Contents read
  (merge-policy attestations).
- Writer, reader, and Unity organization secrets use selected-repository
  visibility. They are exposed only to enrolled consumers and to this policy
  repository where an operation requires them.
- Trusted same-repository PR validation has no approval-only environment gate.
  Fork and Dependabot PRs cannot receive these credentials. Repository write
  access and workflow review are therefore part of the trust boundary.

### Known live scope gap

The value-free GitHub installation query on 2026-07-18 still reported
`repository_selection: all` for both `ambiguous-build-lock-automation` and
`ambiguous-build-lock-reader`. The latest sanitized organization-secret
inventory also reported all-repository visibility; the current CLI token cannot
independently re-read that admin-only setting. Issue #51 owns the restriction
and live negative probes. Until it closes, the enrollment registry is a policy
gate, not proof that an unrelated trusted workflow cannot receive or mint with
the shared credentials.

The code retains a compatibility fallback for old deployments, but steady-state
operations must not rely on a broad writer installation or all-repository
reader access. Treat either condition as scope drift.

## Normal job lifecycle

1. A hosted preflight proves that the repository can see a registered runner
   with the required labels. Busy and temporarily offline runners both count as
   available infrastructure; the job queues until one accepts it.
2. Before the licensed job references Unity credentials, it invokes the pinned
   central `ensure-unity-editor` action with a ten-minute timeout, the exact
   runner-owned `${{ runner.tool_cache }}\u6-v3` root, literal
   `ci-managed-only: true` and `require-healthy-existing: true`, and a closed
   provisioning profile. Missing or unhealthy editor state keeps the job red
   for manual host maintenance. CI must not install, download, repair, move,
   quarantine, or provision an editor. The central action carries the trusted
   validator and binds its successful diagnostics to the `editor-path` output;
   there is no separate `unity-helpers` checkout, bootstrap, or consumer
   diagnostics parser on the critical path. An approved immutable, exact-input
   current-head guard may run first; no other step may precede the editor gate.
   Workflow-, job-, and gate-level `env` mappings are absent so inherited values
   cannot preload the action's Node runtime. The profile is `EditorOnly`, the
   literal `StandaloneWindowsIl2Cpp` on a static matrix, or the reviewed
   static `matrix.test-mode` map that selects `StandaloneWindowsIl2Cpp` only
   for `standalone`. The release must match the
   editor action's version; only a bounded static `matrix.unity-version` axis
   may supply both dynamically. The optional current-head guard, editor gate,
   and acquire omit `if` so each inherits the preceding step's successful
   status. Never use `always()` on this prefix: editor rejection must stop lock
   acquisition.
   Target profiles are limited to a single job without a matrix. They prove
   that the offline-managed editor has the selected target modules. They do
   not install modules in CI. Use `StandaloneWindowsMono`,
   `StandaloneWindowsIl2Cpp`, `StandaloneLinuxMono`,
   `StandaloneLinuxIl2Cpp`, `StandaloneMacMono`, or
   `StandaloneMacIl2Cpp` for standalone targets. `WebGL` and `iOS` use IL2CPP
   only. `AndroidMono` and `AndroidIl2Cpp` use the same Android module set.
   `Steam` checks Linux Mono, Linux IL2CPP, and Mac Mono. It excludes Android.
   Steam and itch.io are store
   channels; choose profiles for their target depots. The `iOS` profile proves
   the Unity module only. Xcode must run on macOS to build and sign an iOS app.
   A Mac job signs and notarizes without Unity. License return stays with the
   Windows build. The existing `Full` profile keeps its previous module set.

   The enrollment audit temporarily accepts the exact previously approved
   bootstrap/checkout/script prefix for unchanged consumers during rollout.
   Treat it as migration compatibility, not steady-state guidance, and replace
   it when advancing the consumer's central action pin.
3. The licensed job validates local credential shape and verifies that it is
   still the current trusted PR head before entering the organization FIFO.
4. Acquire records the exact repository, run, job, holder suffix, and physical
   runner identity.
5. Unity activation and work run only after acquire succeeds. Activation uses
   bounded retry for transient seat handoff.
6. Unity returns on the same physical identity. Only exact positive return
   evidence is `confirmed/healthy`. The measured `400006` seat-handoff
   signature with ULF proof and a completed command is also confirmed
   (issue #83); a `400006` without ULF proof stays unknown and quarantines.
7. Release always runs with the acquire identity and typed cleanup evidence.
   Waiting jobs are removed from the queue even when they never acquired.
   Invalid or contradictory evidence is degraded to unknown; under schema 4 or
   newer, any removed held capacity is quarantined. The release step fails only
   after exact ownership cleanup. After the release write, the release action
   also publishes the redacted `peer-timeline` output and a job-summary table
   with the peer holder, reservation, and incident events observed on the
   lock-state branch during this holder's session window.
8. The stable aggregate fails on preflight failure, cancellation, unexpected
   skip, partial matrix execution, missing return evidence, or failed release.

A workflow scope that can acquire must cancel superseded runs with a literal
`cancel-in-progress: true`; a queued superseded run wastes the seat. The
acquire action traps cancellation signals and releases before activation, the
licensed cleanup chain runs under `if: always()`, and the scheduled reaper
recovers a holder whose runner died. Manual cancellation stays fail-closed and
may create a runner quarantine.

### Session-phase casualty correlation

A licensed run that dies inside the editor with zero failed test cases is not
proof of a code failure. To tell an editor-session casualty from a real red
suite, read the run's release `peer-timeline` evidence:

- `status=ok` means the bounded replay observed the session with no known gaps.
- `status=partial` means no session snapshot was observed or the replay
  had gaps or truncation. Clock skew can put the opening outside
  the selected commits. Invalid or reversed commit times and missing
  or repeated commit IDs can also leave gaps. A state time can move
  backwards during the session even with valid commit times. Check
  the history before drawing conclusions from missing events.
- `status=unavailable` means the admission time or history was unreadable.
- `status=not-applicable` means this release observed no held session.

A `peer-returned` event means a holder left the lock. A reaper can
also remove a holder. A rerun can acquire again with the same holder
ID. Read events in commit order. Two machines can report different
times. Check the other job's cleanup verdict and step times before
attributing a license change.

For a startup failure, also check the optional `priorRunnerCleanup`
record outside the session events. It identifies an earlier
`cleanup-confirmed` cooldown on the runner that acquired the lock.
The release job can run elsewhere. Use `runId` and `runAttempt` to
find the earlier workflow attempt. Several jobs can share those values.
Match the job by runner and cleanup record. Compare `recordedAt` and
`beforeAdmissionMs` with the new job's own return-at-start, activation
and first error.

The action checks the two nearest earlier commits in a five-minute
clock buffer, if available. If the release response confirms the path,
Git blob and commit, the action reads history from that commit.
The newest entry must be the release commit. It must appear once.
A mismatch leaves a partial replay. For lifecycle records, also
check that the history shows the admission read during cleanup.
Without a verified write, the action reads the branch. Check for
updates after release in that case.

If reuse saves a read and the session has no gaps, the action can use
the saved read to check a third earlier commit. This attempt uses a
cached credential with no retry. It has at most one second within
the existing 30-second budget. A failure here leaves earlier cleanup
unknown. It cannot change the session events or their status.

A pruned cooldown, a busy history or ambiguous evidence can also leave
the record absent. Check for conflicting owners or timestamps that
disagree with the commit order. Lock times do not establish when Unity processed a
return or why it revoked a license. Use licensing service evidence
for that conclusion. Keep raw logs private.

Do not read release-leg log lines as failure evidence. `Lock is held by ...;
this run is ...` reports the remaining holder. `Removed lock ownership ...;
resource capacity entered cooldown` reports a confirmed cleanup. For the
authoritative timeline, read the lock-state history. Holder entries carry
`queuedAt` and `acquiredAt`, so they show the exact acquire timing (session
097 RCA for issue #278).

## Native license qualification

Run **Qualify native Unity license return** on protected `main`. Supply the
full reviewed build-lock commit and choose one platform. The native job
requires that exact commit. A hosted preflight checks runner access before
the native job enters the queue. The lock runtime admits the two native
jobs and the release-only hosted fallback for this protected workflow.
The central reaper reads evidence for central holders with its own
repository token and uses the reader App for consumer holders.

The macOS canary verifies the signed Unity 6000.5.2f1 Hub executable at the
fixed system install path. It checks for an unused licensing context, a new
serial license file, and the file's absence after return. The Linux canary
uses the reviewed image digest, image ID, and Editor binary. It activates and returns in one owned container
and verifies container cleanup. The workflow uses the existing organization
lock. It checks the current resource lifecycle before activation and retains
the exact-holder release, final cleanup gate, and hosted runner-loss fallback.

The action classifies the exact bounded redacted return capture in memory. It
records the return digest, completion status, and typed cleanup result without
persisting the log on the runner. Activation evidence can flag an
account-wide incident. It cannot establish a successful return. A benign
shared-seat handoff can qualify for lock release while the native canary
still requires positive entitlement and serial-return evidence.

For the BrowserStorage Editor checks, select the optional **browser-storage-probe**
input. The canary verifies all three source digests from the reviewed Unity
Helpers commit. Both canaries require BrowserStorage to distinguish denial from a
readable miss and verify the original bytes after restoring access. The Linux
canary tests in two unique preference domains, using a non-default configuration
directory in its owned container. The macOS canary compiles an Editor-only
plug-in with the signed Editor's bundled SDK and opens each project under a
short private temporary path. It accepts the macOS `com.` or `unity.` prefix
for the owned preference files. macOS uses a cold preference domain to verify that the Editor sees
storage as unavailable. The original Unity-written file is also denied at the
filesystem, restored, and read back from a fresh Editor project. When startup
fails, the probe reports the exit code, compiler codes, and known startup
markers from the Editor log and console. It removes the temporary files and
keeps probe output separate from licensing evidence.

Keep the run ID, job, runner, exact workflow commit, return digest, and
release outcome. Confirm the exact holder disappeared, the cooldown is
coherent, and the lock has no residual quarantine or incident. Then run the
organization enrollment audit. Use those results in the separate reviewed
authorization before any consumer adopts the native workflow.

## Windows completion hook

A failure in `C:\ProgramData\DockerRunnerWatchdog\hooks\post-job.ps1`
can occur after the Unity steps finish. Check the license evidence and
exact lock release separately. A hook failure still fails the job. Leave
Windows services, gates and permissions to the runner administrator.

For #425, the owner authorized read-only inspection on DAD-MACHINE
and ELI-MACHINE. Use **Inspect the Windows runner completion hook** only on
protected `main`. Supply the reviewed SHA and target. The owner account
must start the run. Confirm the registration freeze. Keep registrations,
group membership and labels fixed from dispatch through completion.
Defer the inspection during changes. For a retry, use a fresh dispatch
to check the current inventory. Never rerun the Windows job alone.
A preflight cannot freeze the group.

The hosted job checks the exact ref and confirmation before checkout.
It checks the whole default organization group, including busy and
offline members. The job requires that same group and all
[requested labels](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/use-in-a-workflow).
Verify the origin of every group named `Default`. Require one local
default group. Check for a complete inventory, distinct runner names,
printable ASCII labels and one consistent platform label on each member.

- Every target requires `self-hosted`, `Windows` and `RAM-64GB`.
- DAD also requires `DAD-MACHINE`. ELI also requires `fast`.
  Only the requested runner can match all four labels.
- Use `Windows-pool` only when either approved host is acceptable.
  Every match for the three pool labels must be DAD or ELI.

An unrelated Windows member can share the group only if it lacks at
least one requested label. Stop if there are no matches or any other
machine could receive the job.
Normal [runner hooks](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/run-scripts) can run on
assignment before any workflow step. The first step checks the registered
name and the computer name before checkout. The script checks them again
before reading any files. This job uses no Unity license.

If preflight fails, use the fixed reason in **Verify the approved runner
set**.

- If GitHub limited requests, wait for the rate limit to clear. Confirm
  the registration freeze again before a new manual run.
- For access failures, check the reader installation and its runner read
  permission.
- For inventory failures, ask the owner to verify the default group and
  its members. Check that platform labels agree with each operating system.
  Confirm that the requested labels select only the intended runners.

A missing field or incomplete list cannot establish eligibility. Keep the
job stopped if there is any doubt. Do not log API responses or add a
fallback runner.

The pinned encryption certificate expires on 2026-12-26 16:25:19 UTC.
After expiry, the Windows step fails before inspection. It reports a
generic error about the target, permissions and certificate. If another
inspection is necessary, generate a new document encryption certificate.
Keep the private key with the operator. In one protected review, update
`tools/workflows/watchdog-recipient.b64`, the SHA-256 digest of the DER
certificate in `Assert-Inspection` in `tools/workflows/inspect-watchdog.ps1`,
and the expiry here. Dispatch only after the update merges.

The artifact contains one CMS message and expires after one day.
Confirm the run, attempt, SHA and artifact digest before local decryption.
Never put a key, hook, account name or decrypted report in an issue, log
or commit.

The report identifies the script by SHA-256 and includes a sanitized token
sequence. The scanner hides numbers, comments and arbitrary strings.
It keeps fixed names in recognized commands and file arguments.
Treat that sequence as diagnostic evidence only. `unsupported`
means the script was readable but the scan could not safely summarize it.
This can include a multiline argument list, split expression or bare
`--` marker. The marker can turn apparent parameters into literal data.
For a hook, `unavailable` means the tool could not read the permitted file.
Fingerprints identify files at fixed locations. They cannot prove which
build ran during a past job.

The owner approved a private check of DockerRunnerWatchdog service
and maintenance records on both hosts. Do not list tasks or query
accounts, commands or task definitions.

- Compare UTC times with the affected jobs. Retain only operation and
  outcome categories. Text labels can reflect a negative statement.
  Never infer success, a gate holder or a cause from these labels.
- The incident windows cover 00:45 through 02:15 Pacific on Sundays
  from 1 November through 20 December 2026. Include both occurrences
  of 01:00 on 1 November. Also check 01:45 through 02:30 Pacific on
  28 November and 17 December.
- Use the exact watchdog provider in the Application log. Limit the
  System query to service control events for the two fixed spellings
  of the watchdog service. Verify each provider and time again locally.
  Read events directly, newest first, without rendering messages or
  listing providers. Each query can read 513 events. Drop the last one
  at that limit. For Application events, use up to eight consecutive
  string fields of at most 8,192 characters each. Stop at the first
  unsupported field. Mark an incomplete sample `partial`.
- On DAD only, check `Microsoft-Windows-TaskScheduler/Operational` for
  provider `Microsoft-Windows-TaskScheduler`. Limit the query to events
  100 and 102 for `\DockerRunnerWatchdog\UnityPlatformModules`.
  Select only `TaskName` from the event data. Recheck the channel,
  provider, ID, name and time locally. Apply the same event limit.
  `records.task` has a separate status. Each event contains UTC,
  `maintenance` and either `started` or `finished`. A finish event alone
  cannot establish success. Do not query task history on ELI.
- Under `C:\ProgramData\DockerRunnerWatchdog`, check only the fixed log
  names in `Get-WatchdogLogPaths`. Check `watchdog.jsonl` at the root
  first. Allow writers and rotation. Stop at
  12 readable files, 512 matching rows or the 45-second processing budget.
  Inspect up to 20,000 lines in the last 2 MiB of each file.
  Use complete UTF-8 lines with an explicit UTC offset or `Z`.
  Skip unsupported times and incomplete records. Accept LF or CRLF
  endings. Reject embedded controls and line separators, including
  escapes in the JSON fields used for classification.
- Compare SHA-256 fingerprints at the fixed hook, script and binary
  locations. Do not follow paths from a file, setting or service.
  On DAD only, also hash `Invoke-UnityHelpersMaintenance.ps1`,
  `RunnerMaintenance.psm1` and `Ensure-UnityPlatformModules.ps1` in
  the `maintenance` subdirectory. Omit unavailable files. Keep no
  maintenance script text.

A status of `observed` applies only to that event query. A limit,
an incomplete read or a fixed file sample gives `partial`. A status of
`unavailable` can mean no data, insufficient access or a failed query.
An empty result cannot rule out maintenance. Do not change the service
or bypass a failed hook based on these reports.

## Operator quick reference

| State | Capacity effect | Required response |
| --- | --- | --- |
| Normal holder | One slot consumed | Let the owning run finish. Do not cancel it merely because a newer commit exists. |
| Confirmed-cleanup cooldown | One slot consumed until `availableAt` | Wait for expiry. At the live one-second setting this is normally transient. |
| Runner quarantine | One slot consumed without expiry | Reasons include `return-ulf-skipped`, `unity-return-400006` without ULF proof, `return-command-failed`, timeout, termination, incomplete logs, and missing positive evidence. A `400006` whose return log proves the ULF serial return with a completed command is confirmed cleanup and does not quarantine (issue #83). Prefer same-runner reclaim. Otherwise reconcile the Unity portal, then dispatch `recover` with the exact reservation ID and `resource-safe=true`. |
| Global account incident | All new admission blocked; existing holders finish cleanup. A holder with independently confirmed cleanup may pass its terminal gate with an incident warning. | Stop canaries and follow the sanitized source-run provenance in the acquire error or in the `Build lock incident recovery audit` alert issue, which publishes the exact incident ID and dispatch inputs. If cleanup is unconfirmed, first use supported release/post/fallback cleanup and verify the caller is absent from holders and queue. Reconcile every portal activation, then dispatch `recover-incident` with the exact incident ID or leave it blank to bind the single active incident, plus `portal-cleanup-confirmed=true`. Never edit lock state directly. |
| Degraded cleanup report | Exact holder/queue cleanup is attempted; under schema 4 or newer, a removed holder becomes a quarantine | Use `report-validation-error` to correct the typed inputs. The rejected value is intentionally not logged. Treat the failed step and unknown cleanup as red, reconcile the resource, and recover only by exact reservation ID when one was created. |
| Waiting queue entry | No seat consumed, but a runner may be occupied | Let FIFO proceed. If the run terminates before acquire, release/fallback cleanup removes its exact queue entry. |
| Runner unavailable | Licensed work must remain pending or red | Restore eligible runner capacity. Never turn an unavailable required job into skip/green. |

Do not auto-expire, bulk-recover, or activation-probe a `20111` incident.
Historical evidence includes an operator statement that one incident had no
seat leak, but lacks incident-specific portal observations at latch time, so no
outcome is independently classifiable and no safe false-positive rate or
automatic-recovery signature is established. Unity activation consumes the
resource it would be asked to probe. Keep exact-ID, portal-confirmed recovery
until a supported read-only seat query or incident-specific outcome dataset
provides stronger evidence. The bounded investigation and revalidation
triggers are recorded in
[Unity 20111 Incident Outcomes](../.llm/research/20111-incident-outcomes-2026-07-29.md).

### Read-only status

`Recover build lock` also accepts `operation=status`. It is read-only and it
needs no confirmation input. It names the active global incident or the
quarantine that blocks admission, or it says that neither does. It also prints
the holders, the free capacity, the waiting queue, and the last successful
scheduled reaper run. It reads the public `lock-state` files and the lock config
with GET requests and mints no credential, so it cannot change admission. If it
cannot prove the repository or the lock config, it fails red instead of
reporting a guess. `admission=open` describes the lock, not one caller:
runner serialization and FIFO order still apply. Use it before you attest a
recovery, and after a failed Unity job to separate a global block from a local
one.

The `reap-stale-locks` action runs the same operation with `operation: status`,
and any enrolled repository may call it with no secret. A step with
`if: failure()` sees only the steps of its own job, so report after a licensed
job with a separate job:

```yaml
report-build-lock:
  needs: unity-tests
  if: failure()
  runs-on: ubuntu-latest
  steps:
    - name: Report the build lock condition
      uses: Ambiguous-Interactive/ambiguous-organization-build-lock/.github/actions/reap-stale-locks@IMMUTABLE_COMMIT_SHA
      with:
        lock-name: wallstop-organization-builds
        operation: status
```

`Ambiguous-Interactive/DoxReloaded` runs this shape in `build-deploy.yml` as
`report-build-lock`, pinned to v1.18.1. It is the first consumer to adopt it.

`last-reaper-at` costs one Actions read of this repository. A caller token can
read that history only when the token has Actions read on this repository, so a
consumer token does not help: `status` then reads anonymously, and GitHub's
anonymous read limit can leave the fact unproven. A refused token read retries
anonymously, and no failed read fails the report. The fact is then `unproven`
and every other fact stays correct. Only that Actions read may use a token. The
lock-state and lock-config reads stay anonymous.

Keep a status step outside every licensed job. A step inside a licensed job
changes that job's audited shape. Do not add a required check for status.

Never edit or delete `lock-state` JSON directly. A recovery with a wrong ID,
missing portal proof, or incomplete run-status evidence must fail closed.

## Cancellation and force-cancel

Before cancelling a workflow, determine whether its licensed job is still
GitHub-queued, waiting in the organization FIFO, holding a slot, or cleaning
up. The acquire action publishes each phase separately, so the distinction does
not need log reading.

- `runner-wait-ms` is the time the job waited for a GitHub runner before the
  action could start. It stays empty if acquire cannot verify the check
  run or the job timeline. An empty value means unproven, not zero.
- `wait-ms` is the time the action itself spent.
- `queue-position` is the FIFO position where the caller waited, and 0 when no
  holder or reservation ever withheld it.

Prefer normal cancellation first. If GitHub leaves a run stuck after a normal
cancellation request, force-cancel only after confirming that cleanup has
finished or that the resulting quarantine is understood and recoverable.

After any cancellation:

1. inspect the workflow's release and fallback-cleanup results;
2. inspect sanitized lock state for its exact holder/queue identity;
3. verify that no unexplained Unity portal activation remains;
4. recover only an exact quarantine or incident ID with the required portal
   proof; and
5. record the run ID, runner, timestamps, cleanup reason, and evidence digest.

## Monitoring and drift

The central reaper confirms terminal workflow runs and applies schema-5
recovery semantics. When a run is unavailable, it retains the affected
holder before lease expiry. Earlier checkpoints remain in effect.
The requested five-minute cron is not a guaranteed delivery cadence. GitHub
schedule delivery is best effort; the current observed delivery can be tens of
minutes late.

An updated acquire action can request an earlier scan. It first saves or
observes its own queue entry. If a holder occupies that same physical
runner, acquire can send one `build-lock-runner-blocked` repository dispatch.
It skips the request without an unexpired cached writer token. It never
refreshes that token for a scan. The request has no client payload.
It consumes at most three seconds of the current poll and respects the
acquire deadline. An unconfirmed request generates a warning. A successful
request confirms receipt only. Watch the central workflow and lock state.
The job keeps polling either way. Never clear a holder from the dispatch
alone or use the request as proof of scheduled delivery.

The independent `Reaper delivery audit` workflow requests checks at minutes
7, 17, 27, 37, 47, and 57. It queries scheduled reaper run history rather than
depending on the reaper itself having run. It opens, updates, reopens, or closes
one marker-identified incident issue. It also re-runs after each completed
scheduled, requested or manual reaper run. Only a fresh scheduled delivery can close a
stale alert; a manual dispatch or rerun can reap stale state, but cannot prove
scheduled delivery recovered. The issue contains run IDs, timestamps,
reason codes, and commit SHAs only. It synchronizes an alert when:

- no scheduled run history can be proven;
- the latest delivery exceeds the 30-minute delivery threshold;
- a delivered run remains active beyond the 15-minute run-duration threshold;
- the latest run is unsuccessful.

A transient API anomaly can let monitoring publish several alerts for one
identity. Every issue-synchronizing monitor then heals the cluster on its
next run: it keeps the oldest open alert as the single authoritative record,
closes every other open twin with a state-only patch, and leaves every
closed twin's last published evidence untouched. A cluster with no open
alert reopens its oldest alert. The heal writes nothing when discovery
fails or when matching evidence is invalid. It also writes nothing when
discovery runs past its page budget. When a heal write fails, the run fails
red like any other write failure, the closes already written stay written,
and the next run closes the rest.

A known condition is a successful monitor outcome once the issue is
synchronized; the open issue carries the operational red state without making
every scheduled monitor run itself fail. Both monitors also state the condition
in the run itself, as the next paragraph describes. The workflow fails red when
run history is unavailable, malformed, oversized, cross-origin, or otherwise
ambiguous, or when incident synchronization cannot be confirmed. A refused
run-history read or classification leaves the alert issue unchanged. The run
summary reports unknown delivery status. It does not replace a retained run ID.

A green run must never hide a known condition, so `Build lock incident recovery
audit` and `Reaper delivery audit` both follow one rule. Every classified
outcome states its conclusion in the job summary, and every classified reason
code says what the conclusion means. The reason that keeps the run green also
reaches the annotations tab as one warning. That warning names the reason code,
the thresholds or incident inputs the run measured, the incident or scheduled run
it has, and the alert issue when it has no run to name. A failed run publishes
its summary line and no annotation when it could publish one, because the red
run is already the signal. A conclusion the run cannot publish fails the run
with `run-notice-unpublished`: a run that cannot state what it proved proves
nothing.

The independent `Build lock incident recovery audit` workflow runs at
`2,12,22,32,42,52 * * * *`. It reads committed `lock-state` JSON through the
workflow token, proves that any active global incident is internally consistent,
and synchronizes one marker-identified alert issue carrying the exact incident
identifier and the declared `recover-incident` inputs. Operators recover from
that alert either through the linked workflow form or through its prefilled
`gh workflow run` command after portal reconciliation. The command binds the
exact incident identifier automatically, avoiding a separate branch lookup or
identifier copy/paste while preserving explicit `portal-cleanup-confirmed=true`
proof instead of requiring the operator to read lock state by hand. The alert
body is deterministic, so an unchanged incident does not churn the issue. A
recovered lock closes the alert without rewriting it, so the closed issue stays
readable as the retained incident record. An omitted incident ID is frozen from
the first canonical state read and must still match on every CAS retry; a
changed or absent incident fails closed.

The audit covers the global account incident only. A runner quarantine is
reclaimed by the same physical runner or auto-recovered by the central reaper
once the owning run is proven terminal, so alerting on one would add noise
rather than remove manual work.

The audit holds no writer, reader, or Unity credential and never writes lock
state. It never opens, edits, or closes the alert on unprovable state: an
unavailable, oversized, malformed, wrong-lock, unsupported-schema, or
digest-inconsistent read fails the run red and leaves any existing alert exactly
as it was. Publishing the alert never relaxes recovery, which still requires the
exact incident identifier plus explicit portal-cleanup proof. The alert issue
stays the retained record; the job summary and the annotation are what an
operator reads without leaving the run. A refused lock state names its cause on
the run log, next to the summary line that reports the refusal.

Discovery asks only for the issues this automation created, so it stays bounded
by that automation's own output rather than by the repository's issue history.
Publication is self-verifying: after creating an alert the audit re-runs
discovery and fails red unless it finds exactly what it just created, so a
discovery filter that stopped matching cannot silently republish the alert on
every run. Duplicate automation-authored marker issues no longer wedge this
audit; the monitors heal duplicate alerts as described earlier in this
runbook. One condition still wedges the audit red until an operator
intervenes: `automation issue pagination exceeded` means discovery could not
fit this automation's own issue history into its page budget. Make the
history fit again, for example by deleting the automation's oldest closed
alert issues, or widen the budget with a code change. Never resolve that
condition by editing lock state.

The alert is identified by its marker plus this automation's own authorship, not
by its title. The repository is public, so a foreign-authored lookalike is
ignored rather than adopted or treated as fatal; treating it as fatal would let
any user suppress incident publication. Renaming the alert for context is
therefore safe. Provenance that is awkward to render is escaped and truncated
rather than rejected, because refusing to publish a provable incident is the
failure this audit exists to prevent.

The monitor is itself GitHub-scheduled, so it improves detection but does not
create a bounded recovery SLO. If recovery must be guaranteed within 30
minutes, provision an independent least-privilege trigger that can dispatch
only the existing reaper workflow; it must not receive writer or Unity
credentials and cannot bypass exact reservation/incident proof.

`Reap stale build locks` owns scheduled, requested and manual `reap`
operations. A request must run on protected `main`. Requests share a
separate concurrency group. One pending request may replace another.
No request can displace a pending scheduled or manual scan.
Proof-bearing `recover` / `recover-incident` operations run only through the
separate `Recover build lock` workflow, which has no automatic concurrency
cancellation. The scheduled/manual reaper has a stable group with cancellation
disabled, so a schedule cannot replace or cancel running or pending recovery.
Concurrent reaping and recovery still use the lock action's compare-and-swap
retry and exact-ID fencing.

If run status is unavailable before lease expiry, the reaper summary counts
the holders kept with unproven status. It does not claim that no stale state
exists. The count has a fixed-size format and includes no holder identities.
The reaper checks the original holders before routine queue cleanup. It
saves each proven quarantine before checking the next holder in the same
run. On a write conflict it checks the full holder version again. It leaves
new or replaced holders for a later scan. A capacity checkpoint leaves the
FIFO for a later run.

Status reads share an eight-minute deadline. Writes have a nine-minute total
deadline inside the ten-minute workflow limit. A timeout or an invalid
workflow status fails the scan. Earlier checkpoints still apply. Check the
last saved state and run the reaper again after the read fault clears.

If a queue lookup times out, the reaper saves the completed entries it
already proved in the FIFO prefix. It then fails the scan. An invalid run
status stops queue processing before the reaper writes that prefix.

Acquire can record a numeric Actions job ID only for the sole unfinished
job on the declared runner. Its status must be `in_progress`. Its check URL
must match the repository and the current `job.check_run_id`. The
public actions pass that context to their Node.js steps at the same
revision. Use the public actions on GitHub.com with a runner that
supports [`$/` references](https://docs.github.com/en/actions/reference/workflows-and-actions/metadata-syntax#runsstepsuses).
Do not pass a check ID. With a missing or malformed check ID,
acquire skips the jobs request and its retries. It cannot record a job
ID or reuse a bound holder or same-attempt queue entry. The reaper can
still check an ID already in state.

If a lookup fails during an account block, use the incident ID in the
outputs. Unverified entries remain in state. On opt-in acquisition,
the action saves the expected holder before it writes an admission or
adds a missing job ID. Each cleanup read checks the schema, admission time,
run, attempt, job and runner where recorded. A queued caller cannot remove
a holder. During an incident a caller can retract its own new admission
before activation. It cannot retract an older holder.

Never substitute a timestamp window or a similarly named matrix leg.
Retain the holder or queue entry while the workflow runs if `jobId` is
absent, malformed, missing from that attempt or bound to another runner.
Older clients can omit `jobId`. Run-level terminal status and lease-governed
unavailable-run handling remain valid fallback evidence.

Monitor and alert on:

- `20111` or any account-blocked classification;
- unexplained portal activations;
- unknown cleanup and quarantine creation;
- App permission, installation, or selected-secret scope drift;
- unauthorized caller attempts;
- runner wait versus organization FIFO wait, read from the acquire
  `runner-wait-ms` and `wait-ms` outputs rather than from logs; and
- required aggregate deletion, rename, unexpected skip, or cancellation.

Use [Lock State](../locks/README.md) for the state/config contract and
[Consumer Enrollment](consumer-enrollment.md) for adding a repository.

Licensed workflows with a schedule are `paid-serial` inventory, even when they
also allow manual dispatch. They are not controlled canaries. The repository
registry must opt in with `allowSchedule: true`. The analyzer accepts exactly
one cron entry with a fixed minute and hour. This bounds total scheduled seat
use to one run per UTC day. All licensed cleanup and concurrency controls apply.
