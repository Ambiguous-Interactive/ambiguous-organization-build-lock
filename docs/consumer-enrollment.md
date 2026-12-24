# Consumer Enrollment

Enrollment is a reviewed policy and credential-scope change. Organization
ownership alone does not authorize a repository to use the Unity credentials
or writer App. The current inventory is recorded in
[Unity Build Lock Operations](operations-runbook.md).

## Preconditions

1. Audit every workflow, reusable workflow, and repository-local composite
   action in the candidate repository. Classify paid activation, synthetic
   fixtures, intentionally disabled/manual paths, and static references.
2. Require an eligible trusted trigger: same-repository PR, merge queue entry,
   protected default branch, controlled dispatch, or an opted-in schedule on the
   protected default branch. Scheduled workflows must use exactly one cron entry,
   at most daily.
   The minute and hour must be plain integers. Date fields support numeric
   wildcards, lists, ranges, and steps. Named months or weekdays are refused.
   The registry must set `allowSchedule: true`. An absent value is false.
   Fork and Dependabot PRs must remain
   unlicensed because organization secrets are unavailable. A merge queue entry
   is different: it runs the queued diff, including a fork pull request diff,
   with organization secrets once a writer adds it to the queue. That write
   action is the trust boundary. A writer can already push the same commits to a
   same-repository branch, so the trusted principals do not grow. The licensed
   job keeps its same-repository guard, and the guard must keep its event-name
   term: without it the job is false on a merge group, which has no pull request
   payload to compare.
3. Add the candidate to the reviewed central consumer registry and continuous
   audit. That audit must read the exact default-branch commit and fail closed
   on incomplete retrieval.
4. Add the repository to the reader App's selected-repository installation.
   The App has Actions read, Contents read, Metadata read, organization
   self-hosted runners read, and Administration read. Do not grant write
   permission.
5. Add the repository to selected-repository visibility for only the writer,
   reader, and Unity organization secrets it needs. The writer App itself
   remains installed only on
   `Ambiguous-Interactive/ambiguous-organization-build-lock` with Metadata read
   and Contents write.
6. Protect workflow changes with CODEOWNERS or rulesets and restrict write
   access to trusted principals. Trusted PR jobs do not use approval-only
   environments.
7. Use action files only from this central repository. A remote action path
   under `Ambiguous-Interactive/*/.github/actions/` is a policy finding unless
   it is under `Ambiguous-Interactive/ambiguous-organization-build-lock`.
   Reusable workflow calls are audited as workflow graph edges. The audit reads
   the called workflow at the pinned commit, from public raw content, without
   following a redirect, and classifies its jobs. The caller can skip licensed
   checks only when the audit can inspect the callee, all its jobs run on
   hosted runners, and no job or reference indicates Unity use. The audit
   recognizes GitHub's
   [single-CPU Ubuntu runner](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)
   by its exact `ubuntu-slim` label. A custom label or a runner group still
   requires the licensed checks.

   For each action in the callee, use `owner/repo`, one `@` and a full commit
   SHA. You can add a path before the `@`. Use plain path segments with ASCII
   letters, digits, dots, underscores or hyphens. The audit cannot verify a
   local action, a Docker image action (even by digest), a
   nested workflow call or a mutable reference. These calls stay unresolved
   and require licensed checks. The same rule applies to `secrets: inherit`,
   an opaque secrets expression or a forwarded Unity or lock secret from the
   reviewed name list.

## Release authorization

`Auto release` publishes releases from protected `main`. Publication
alone does not authorize a consumer pin. A pin to an unapproved SHA
fails the policy check with `unapproved-lock-ref`.

`Auto release` reports unreleased commits only after semantic-release publishes
no release. The warning names the last reachable release tag, commit count,
and subject types found. It also lists commit subject errors. The report does
not fail the workflow. semantic-release decides which commits produce a release.

The authorization step considers the new release. If the run publishes
nothing, it checks only the newest stable release it finds. It skips
superseded releases. Closing an authorization PR without merging
declines that version and stops automatic offers for it.

The writer App requests a draft PR. A retry checks an existing PR
without changing it. A failed request can leave a branch without a PR.
A lost response can hide an accepted draft. If `main` advances, a retry
cannot reuse an offer with the old parent. Check the run and follow
the [recovery procedure](operations-runbook.md#consumer-repin-automation).

Compare the proposed SHA with the publishing run. Review the changes
since the previous approval, especially `return-unity-license` and its
credential-bearing runtime. Verify both files and CI on the exact head
before marking the draft ready. Only a reviewed merge to protected
`main` authorizes the release. It adds the SHA to `approvedLockShas`
and `approvedReturnShas` in `unity-enrollment-policy.json` and updates
`publishedRelease` in `docs/operations-facts.json`.

After authorization, `Repin consumer lock references` can open pull
requests for the new release. Dispatch it on protected `main`.
Set `repository` to the exact enrolled `owner/repository` to request one
offer for manual merge. The workflow limits its token to that repository.
Existing offers stay untouched on this path.

The daily run and a dispatch with `repository` set to `all` cover every
enrolled repository. They request auto-merge on each new offer.
The consumer's checks and merge rules apply. A repository can turn off its
`Allow auto-merge` setting, or disable auto-merge on one offer, and merge by
hand. The automation requests auto-merge once, when it opens the offer; it
never re-enables it on a later run, so a consumer who disables auto-merge
keeps that decision. When GitHub refuses the request, the run stays green,
the offer stays open for a manual merge, and the run summary records the
gap. A closed repin offer stays closed: the automation never re-offers that
repin, and it leaves the repin branch untouched. A consumer close is a
decline; a manual reopen can restore the offer. A newer authorized release
can receive a new repin pull request. When no permitted lock-pin change remains
in an all-repository run, the automation closes superseded offers from
the automation App. It checks the enrolled base, the same repository
and the `automation/repin-lock-<short sha>` branch. The run summary
records the count. The offer branches stay untouched.
A repin branch without a pull request is
reused only when it has one commit on the checked default branch.
Its files must match the current repin exactly.
The automation never force-updates it. The consumer's default branch
must match the registry. Git must preserve the original bytes and file
modes outside the reviewed rewrite. A workflow file listed in a reviewed
`repinExceptions` policy entry keeps its
current pin; the pull request body names each preserved file and its review
expiry. Some consumer files derive their content from the pin: copyable
examples in operational docs, reviewed pin constants in contract tests,
and local allowlist snapshots. A reviewed `repinCompanions` policy entry
names each such file and one mechanical rewrite mode (`pin-lines`,
`pin-literal`, or `policy-snapshot`). A policy checkout `ref:` is not one
of these files: the workflow rewrite moves it where it stands, and its own
paragraph below states the rule. The repin pull request moves those files with the
pins, so the offered commit is complete. Use a regular file with no
linked parent directories. A companion path may be under
`.github/`. It must not name a `.yml` or `.yaml` file there, whatever
its case, because the `uses:` pin rewrite walks every lowercase-named
one and a second writer on one file is a second reading of one pin. The
refusal is case-insensitive, so a `.YAML` file is refused even though
the walk ignores it. A JSON or script file there has no second writer.
The pull request body
names each changed companion file and its mode. The scheduled
enrollment audit reports
an expired repin exception and
a repin exception whose protected file no longer exists. The finding codes
are `expired-repin-exception` and `stale-repin-exception`, and the audit
drift issue lists them with the repository and path.

The rewrite preserves each consumer's own pin comment spacing. A moved pin
keeps the exact gap its line already has before the `# vX.Y.Z` comment, a pin
with a version comment is updated in place, and a pin without one gains one in
the gap the repository's other workflow lock pins already use, so every moved
pin stays human-readable and Dependabot-visible. A `pin-lines` companion is
its own file with its own formatter, so its own comments are its evidence; the
workflow pins are the fallback for a companion that carries no version
comment. `.github` itself has to be a real directory in the reviewed checkout;
a symlink there is refused like any other. The consumer's own formatter owns that gap and the organization is
not uniform: IshoBoy's yamllint sets `min-spaces-from-content: 2` and rejects
one space, while unity-helpers runs Prettier over `.github/` and rewrites two
spaces back to one. A gap is one or more spaces. The rewrite fails closed, and
names the repository, file, and line, when a pin has to gain a comment and
those lock pins carry no version comment or carry more than one gap, and when
an existing version comment uses any other gap. A tab is not a gap: libyaml
rejects one before a comment as a syntax error. Fix those comments by hand in
the repository's own format and repin again. A pin already at the target
keeps its current shape. A comment that is not a version, such as a reviewed
witness note, survives untouched. Only a workflow pin this rewrite removes may
move inside a `pin-literal` companion, so a companion that quotes a SHA for
its own reason cannot license a reviewed witness to change. A
`repinExceptions` file is never read, so it can neither supply a gap nor fail
the run. A symlink under `.github` fails closed: a workflow reached through
one would be written instead of the reviewed checkout, and a symlinked
directory would hide every pin inside it. A file the rewrite would
write and cannot read as UTF-8 fails closed too. Node replaces every byte it
cannot decode with U+FFFD, three bytes long. Writing such a file back would
destroy a byte the pin does not name. The error names the file, and the
remedy is to re-save it as UTF-8. The scope is the files the rewrite would
change, because only a written file can lose a byte. A file it reads and
leaves alone stays as the consumer wrote it, with no red run, like any other
shape it cannot read. Every check fails closed before anything is written,
so a refused rewrite leaves the whole checkout byte-identical, workflows and
companions alike, including a file that keeps CRLF line endings. A write that
fails while the buffered changes are being committed is the one case that
cannot be undone. It leaves the run red and emits no report, so no caller
acts on it. Consumer lints own the spacing: they must accept the comment
form the repository already uses.

A file the rewrite reads with a line rewrite round-trips exactly. The pin
bytes change. Every other byte comes back as it was, including a multi-byte
character, a tab, a missing final line feed, and a byte order mark. The mark
is encoding metadata rather than content, so a key pattern never sees it. A
pin on the first line of a file the mark opens still moves. The mark is read
aside and written back, so the file keeps it. A `policy-snapshot` companion
is the one exception: that mode generates the whole document, so it replaces
the body and keeps only the mark. A NUL byte is valid UTF-8, so it does not
refuse the file. The byte comes back with the rest of the file.

Every tool that reads the reviewed policy refuses a policy that is not valid
UTF-8. That covers the release authorization and the repository onboarding,
which write it back, and the enrollment and merge-policy audits, which only
read it. Each run makes that refusal before any other step reads the file. The
shell also reads the file with `jq`, which substitutes a byte it cannot read
instead of failing, so no step reaches it. The merge-policy expectations file
and a consumer's published attestation are refused the same way, and each run
validates them before any later step reads them. None of them moves a byte
order mark. A mark is invalid JSON, and Node and all three Go analyzers reject
one, so a marked policy fails as it always has.

An escaped lone surrogate, such as `"\ud800"`, is a second door to the same
substitution. The escape is six valid ASCII bytes. The encoding check above
cannot see it. Go has no value for the code point, so its decoder writes U+FFFD
and returns no error.

All three Go analyzers refuse such a file by name. So do the merge-policy
expectations parser and the consumer attestation parser. No step decides from
a value nobody wrote. The onboarding command writes nothing back.

Every other JSON reader of evidence now refuses the same two doors through the
same rule. That covers the GitHub issue client, both drift issue readers, the
build lock incident audit, and the skill metadata reader. Each one names what it
was reading and what was lost, and each one refuses after the decode so a
malformed document keeps the message that names its syntax error.

The two audits publish the cause where an operator reads it. A merge-policy
retrieval finding carries the cause and the read that failed, and a consumer
attestation the decoder could not represent exactly carries the cause in the
issue table, because that consumer is the one who has to fix it. A Unity
enrollment retrieval or analysis finding carries the cause in the retained
artifact and the run summary, because a cause can name a file in this
repository. The drift issues hold counts, codes, and reviewed expectation text.
They never hold a file name a consumer controls.

The cause is sanitized to a fixed ASCII alphabet before it is published, and the
same rule and the same bound are used by both audits. A character outside that
alphabet becomes `?`, so a cause can never break a table row or carry text nobody
in this repository wrote.

A finding with no cause has no row in the run summary, so a row there always
names a specific read and a specific reason. On this audit a cause can be a
refused commit, a refused origin, a file nobody can read, or a rule a workflow in
this repository broke, so read the Reason column before the cause. To fix a file
the decoder could not read, save it as UTF-8 and remove any `\uXXXX` escape for
a surrogate code point.

We measured the other readers. A JavaScript string holds a lone surrogate, and
`JSON.stringify` writes it back as an escape. So the release authorization
rewrites the file without changing the escape. The consumer repin reads the
file and never writes it.

`jq` 1.6 stops on an escaped high surrogate and reports a parse error. It does
not see an escaped low surrogate. It writes U+FFFD and exits 0. Every workflow
that reads the file with `jq` runs a Go refusal first. No `jq` step reaches
such a file.

The lock state is read and written back by the lock runtime, so it refuses a
state file that is not valid UTF-8. Nothing that runtime writes can produce
such a byte, so one means something else changed the state. The runtime also
reads the state history for the peer timeline. An unreadable session
snapshot is a gap. After a complete replay, the action can use a read
saved by the confirmed release write for earlier cleanup evidence.
If this optional read fails, the session evidence stays intact.
This needs no additional permission.

A checkout of this repository is pinned twice: in the `uses:` line of the
action, and in the `ref:` of the `actions/checkout` step that fetches the
central policy. A `ref:` moves with the pin, or the offered commit runs one
release's actions against another release's policy. The anchor is the sibling
`repository:` key in the same `with:` block, never the value of the `ref:`. An
enrolled consumer checks out a different repository at a literal 40-character
commit, and a value-only rule would point that checkout at this repository's
release. So the rule reads four things. The `with:` block must be a key of a
step, which is a column and not an assumption about the file above it. The step
must run `actions/checkout` at 40 lowercase hexadecimal characters, so a
`repository:` and a `ref:` on any other step stay put: a reusable-workflow call
passes both to the called workflow as its own inputs, and no other action's
meaning for them is knowable here. The `with:` block must name this repository.
The `ref:` must be a direct child key of that same block, and its value must be
40 lowercase hexadecimal characters. A key is read in any case and with or
without quotes, because GitHub reads an action's `with:` that way; the
repository value is compared the same way, because a name that differs only in
case is the same repository. The `with:` block may be written before or after
the `uses:` it belongs to, and a comment on the step's own `uses:` line is
read, because a YAML mapping is unordered and GitHub reads either order. Only
the SHA is replaced. The key spelling, the gap on either side of its colon, the
indentation, any `- ` in front of the key, a comment already on the line, the
whitespace behind that comment and the line terminator are all written back as
they were read. No `# vX.Y.Z` comment is added, because a `ref:` is not a
`uses:` pin and Dependabot never reads it.

A `uses:` pin line is read with the same key machinery. A key may be bare,
quoted, or carry a space before its colon, and a repository name is compared
folded, and a pattern that accepted only a bare `uses:` left a working pin
behind while the run reported the repository already pinned. The line is
rebuilt from the key, its marker and its gap, so every one of those spellings
comes back out as it was written. A key in another case is read too: it is not
a `uses:` key to GitHub's own schema, so a workflow carrying one fails
validation there anyway, and reading it keeps a spelling from freezing a pin.

These stay put on a `uses:` line: a tag or an anchor on the key or the value,
a flow mapping, a quoted value, a tag instead of a commit, a commit that is
not 40 lowercase hexadecimal characters, a `#` with no separation space, and a
repository with no action path under it, which names this repository rather
than an action of it. Whitespace after the value is not part of the pin and
does not stop it moving.

A `ref:` stays as the consumer wrote it whenever the rewrite cannot read it
as a commit, a `with:` stays whenever it cannot read it as a key, and a
`uses:` that cannot be read as a checkout is no anchor at all. A value it
cannot read is not evidence. These shapes are among those that stay:

- an expression, such as `ref: ${{ steps.policy_pin.outputs.sha }}`.
- a branch or a tag, such as `ref: main`.
- an uppercase SHA.
- a quoted `ref:` value, in single or double quotes.
- a `ref:` value carrying a tag or an anchor, such as `ref: !!str <sha>`.
- a quoted `repository:` value, in single or double quotes.
- a `with:` with a tag or an anchor on it, such as `with: !!map`.
- a `with:` written as a flow mapping on one line, such as
  `with: {repository: ..., ref: ...}`.
- a `with:` that is not inside a step, so a `repository:` and a `ref:` under
  it are inputs of a reusable-workflow call or of some other key. That is the
  anchor above rather than a spelling of the key, and a `with:` written beside
  a sequence item rather than in it belongs to no step either.
- a `uses:` on the step carrying a tag or an anchor in front of the key.
  A quoted key and a `uses:` on the line below the step's marker are read,
  because a YAML reader reads them and so does this rule.
- a step whose `uses:` is not `actions/checkout` at 40 lowercase
  hexadecimal characters: a tag such as `actions/checkout@v4`, an
  uppercase commit, a name in another case, 39 or 41 characters, or a
  quoted value. The anchor is the pinned spelling, so none of these is it.
- a block that names this repository twice, or that writes `ref:` twice.
  A key written twice is read as the last one, and this rule is in no
  position to say which of the two a reader used.
- a step written as a bare `-` with its keys on the lines after it, and a
  step that is an alias or a merge of another one.
- a `ref:` whose value is a folded block scalar, such as `ref: >-`.
- a `ref:` indented with a tab in a block whose other keys are indented with
  spaces, because a tab-indented line is not a key of that block.
- a `repository:` value this repository names with a trailing slash, or as
  a folded scalar such as `repository: >-`.
- a `repository:` value in any other spelling, such as a URL.
- a `ref:` with a comment and no space in front of it. YAML reads that `#`
  as part of the plain scalar, so the value is not a commit. The `uses:`
  path refuses that shape for the same reason.

A comment after `repository:`, after the `ref:` value, on the `with:` line
itself or on the step's `uses:` line is read, so none of those keeps the pin
behind.

The first two are self-healing or deliberate. A repository that resolves
its `ref:` from a step that reads the `uses:` pin needs no change, because
the pin it resolves from already moved. The rest are not, so a consumer
that wants its policy `ref:` carried has to write the block form on an
`actions/checkout` step, with a plain lowercase SHA. For four of them the
consumer's own contract check stays green, because a YAML parser reads a
quoted value, a tag, an anchor, and a flow mapping as the same mapping.
Check the `ref:` after the offer merges; a `ref:` the rewrite did not
carry is a split commit the same way a `uses:` pin the rewrite did not
carry is.

A workflow written inside a `run: |` body is text, not structure. A
`uses:` line or a `repository:`/`ref:` pair there is a sample, and the
rewrite leaves it exactly as the consumer wrote it.

Dependabot reads a SHA pin only through its `# vX.Y.Z` version comment, so
the repinned pins are Dependabot-visible. Two limits keep the central
repin offer as the complete update. Dependabot moves only the `uses:` line,
so a repository with reviewed companions must not merge a Dependabot-only
pin update; the offered commit would be incomplete and the consumer contract
tests would stay red. Dependabot can propose a release before authorization.
That pin fails as `unapproved-lock-ref`. If the central review approves
that exact SHA, rebase and check the complete update again.
When no permitted pin changes remain, the next all-repository run
can close a superseded central offer. It leaves Dependabot pull
requests alone.

## Workflow contract

1. Pin every remote action, including transitive local-composite leaves, to a
   reviewed 40-character commit SHA. Give every reusable workflow call the same
   immutable form, `owner/repository/.github/workflows/<file>.yml@<sha>`. The
   audit reads that exact file, classifies its jobs, and reports a call it
   cannot resolve as `unresolved-reusable-workflow`.
2. Run `check-unity-runner-availability` in a hosted registration preflight
   before every licensed self-hosted job. It verifies only that every required
   label set has a registered runner visible to the repository; it does not
   require the runner to be online or idle. Make the licensed job depend on the
   preflight so an impossible label set fails instead of queueing forever.
   Every licensed job itself must run on the organization's self-hosted fleet.
   Declare a literal `self-hosted` label in the job's `runs-on` list. The
   enrollment audit rejects licensed work on GitHub-hosted or ambiguous
   runners as `unsafe-hosted-unity-runner`, because portal license seats
   cannot be attributed to a hosted machine identity.
3. Before referencing Unity credentials or entering the organization FIFO,
   invoke the pinned central `ensure-unity-editor` action with a ten-minute
   timeout, literal `ci-managed-only: true` and
   `require-healthy-existing: true`, the runner-owned
   `${{ runner.tool_cache }}\u6-v3` root, and
   `diagnostics-path: unity-editor-check.json`. A missing, unhealthy, or
   non-canonical editor is an offline runner-maintenance failure; CI must not
   install, download, repair, move, quarantine, or otherwise provision an
   editor. The action carries the trusted validator payload, invokes it without
   a command shell, and exposes the validated executable through the
   `editor-path` output, so consumers need neither a `unity-helpers`
   checkout nor a diagnostics-binding run step. The profile is
   `EditorOnly`, the literal `StandaloneWindowsIl2Cpp` on a static matrix
   (it verifies the IL2CPP player module on every leg, so sequential
   per-mode steps may use it), or the reviewed static `matrix.test-mode`
   map that selects `StandaloneWindowsIl2Cpp` for `standalone`. An
   `EditorOnly` profile beside a static `standalone` matrix value stays
   rejected, and the literal profile does not lift the include-based and
   dynamic matrix rejections.
   Target profiles are allowed only for a single job without a matrix. They
   verify only the selected target modules. Use `StandaloneWindowsMono`,
   `StandaloneWindowsIl2Cpp`, `StandaloneLinuxMono`,
   `StandaloneLinuxIl2Cpp`, `StandaloneMacMono`, or
   `StandaloneMacIl2Cpp` for standalone targets. `WebGL` and `iOS` use IL2CPP
   only. `AndroidMono` and `AndroidIl2Cpp` use the same Android module set.
   `Steam` checks Linux Mono, Linux IL2CPP, and Mac Mono. It excludes Android.
   `Android` keeps its former alias behavior. Steam and itch.io are distribution
   channels, so select profiles for each target depot instead of the store name.
   `iOS` proves the Unity module only. Unity can export an Xcode project from
   Windows, but Xcode must run on macOS to build and sign the app. The Mac
   profiles prove cross-build modules. A Mac job signs and notarizes without Unity.
   License return stays with the Windows build. The `Full` profile
   retains its previous module set to avoid adding installation churn.
   Its version must exactly match the central return version; the only dynamic
   form is the reviewed static `matrix.unity-version` axis used by both actions.
   The only permitted preceding step is the approved immutable, exact-input
   current-PR-head guard, and that guard has a timeout of two minutes or less.
   A lane with no current-head guard, such as a dispatch or schedule lane,
   starts with the editor gate. Workflow-, job-, and editor-action `env`
   mappings are absent because inherited values can preload the Node runtime
   before the immutable action begins. The optional current-head guard, editor
   action, and acquire omit `if`, preserving GitHub's implicit `success()`
   chain;
   `always()` is prohibited on this prefix. Any `if` there is refused, because
   a conditional step cannot prove that chain; the guard reports current
   without an API call when no pull request is in scope, so a push or scheduled
   run needs no `if`. Checked-in PowerShell remains
   audited for hidden editor provisioning but cannot satisfy the mandatory
   central action gate.

   During rollout, the central audit also recognizes the exact previously
   approved bootstrap/checkout/script prefix so already-enrolled default
   branches do not become noncompliant before they can repin. That compatibility
   shape is closed and must not be copied into new or edited workflows; migrate
   it to `ensure-unity-editor` at the next central pin update.
4. Validate local Unity secret shape, then check that a PR run is still the
   current head immediately before expensive setup and again before acquire.
5. Acquire immediately before the activation-capable section. Pass a stable,
   non-empty `runner.name` and set lifecycle downgrade guards compatible with
   the committed live configuration. Use a public acquire action only.
   Never call its internal `runner` directly or supply a check ID.
   GitHub.com resolves a [`$/` reference](https://docs.github.com/en/actions/reference/workflows-and-actions/metadata-syntax#runsstepsuses)
   in a composite at that action's revision. The audit checks workflows
   and all `action.yml` and `action.yaml` files in the consumer snapshot
   for direct calls, even in unused actions. It cannot verify other
   revisions that a checkout might select at run time.
6. Keep activation, tests/build, return, central evidence classification, release,
   and the final cleanup gate in one job on one physical runner identity. Use
   bounded activation retry for transient seat handoff.
7. Run the pinned central `return-unity-license` action and
   `classify-unity-cleanup-evidence` with exactly
   `always() && steps.<acquire-id>.outputs.acquired == 'true'`. Bind both to
   the one approved acquire step used by the cleanup gate. The return action
   constructs the editor path from a literal Unity version and the immutable
   `${{ runner.tool_cache }}` context. Its optional `editor-layout` is a closed
   literal selector: omitted or `canonical` resolves
   `u6-v3/<version>/Editor/Unity.exe`, while `ci-managed-alternate` resolves
   `u6-v3/_ci-managed-editors/<version>/Editor/Unity.exe`. Arbitrary roots and
   executable paths are never cleanup authority. The action rejects
   reparse-point ancestry and requires an exact centrally allowlisted Unity
   Authenticode signer with the code-signing EKU; consumer scripts,
   caller-selected executable paths, and caller-selected signer identities are
   not cleanup authority. It reports a dedicated run-scoped log path,
   command-completed state, signed exit code,
   capture-complete attestation, and SHA-256 of the exact redacted log bytes.
   Keep `evidence-suffix` literal: an alphanumeric first character, then
   `[A-Za-z0-9._-]`, at most 64 characters, and no `${{ }}` expression.
   An expression leaves the return step untyped, so the audit reports
   `missing-unity-return` and the return-suffix and classifier codes with it.
   A completed command with a complete capture does not fail this step only
   because its exit code is nonzero. The classifier decides what that code and
   log prove. Timeouts, signals, and incomplete capture still fail the step.
   Bind the digest directly into the classifier so later workflow steps cannot
   replace evidence. The classifier accepts only the exact current-run
   `RUNNER_TEMP/unity-return-<run>-<attempt>-<suffix>/return-license.log`
   contract, rejects link/reparse ancestry, hard links, and identity changes,
   then atomically claims the action-owned directory under a private random
   name. The authoritative bounded read, digest check, and classification occur
   only after that claim. On the central action's Windows runner, the
   classifier opens the exact file and empty directory through
   identity-verified native handles. The file handle excludes write/delete
   sharing while it rechecks the digest and deletes those objects with no
   pathname fallback, and verifies absence before it reports
   `classification-complete=true`. Run typed release and the final cleanup gate
   with literal `always()`. Only exact entitlement and ULF success lines in the
   dedicated return log are `confirmed/healthy`; exit zero, supplemental proof,
   or a missing serial is not proof. The one exception is the measured
   shared-seat handoff (issue #83): the ULF success line with a `400006` seat
   response and a completed command is `confirmed/healthy`, because the peer
   already released the seat. The return action redacts the log before it
   writes it, so a verdict other than `cleanup-confirmed` prints a bounded
   redacted tail of that log to the job log. A classification failure prints
   its bounded cause and reports `cleanup-evidence-unknown`;
   `return-log-truncated` stays reserved for a completed read whose capture was
   incomplete. The final cleanup gate states the seat and the lock as separate
   facts, so a freed seat with an unwritten lock record does not read like a
   held seat. The gate is the last step in the job. Redaction, artifact
   upload, and every other trailing step run before the central return,
   because a step after the gate would make the reported state stale. A moved
   step that runs under `always()` also adds `!cancelled()`, so a cancelled run
   reaches the return instead of spending its cancellation window on artifacts.
   Supplemental evidence is classified but
   is not deletion-owned by the central classifier; its producer must retain a
   separately bounded stale-evidence policy without changing the terminal
   return/classifier/release/gate suffix.
   Signer rotation requires a reviewed central action release. The immediate
   signature-check-to-process-start interval assumes no concurrently executing
   same-account process is mutating the verified editor image; sequential
   consumer workflow steps are not trusted to establish editor identity.
   The central return pin must appear in both `approvedLockShas` and the
   narrower `approvedReturnShas`; older globally approved releases do not
   authorize this credential-bearing action. The audit admits the central
   return only on a literal self-hosted Windows or macOS runner. A Darwin
   return is additionally admitted only when its pin is listed in
   `approvedDarwinReturnShas`. That list is a separate reviewed authorization
   added after a Darwin verifier release exists; until then the list is empty
   and every Darwin return fails closed as
   `unsafe-return-execution-environment`.
8. Preserve fallback cleanup for runner loss. It must target the exact acquire
   identity and fail closed to quarantine when positive return cannot be
   proven. A separate fallback job is classified as `fallback-cleanup`, not as
   a second paid lifecycle, only when it cannot acquire or activate Unity, runs
   on a hosted runner under `always()`, contains only one approved release
   action with the exact literal source-job holder identity and
   `unknown/healthy/return-terminated`, propagates release failure, and is
   covered with its source job by a hosted always-reporting aggregate.
9. Run `require-confirmed-unity-cleanup` after release with `if: always()` and no
   `continue-on-error`. Exact `acquired=false` makes the gate non-applicable
   because licensed work is guarded by `acquired == 'true'`; missing or invalid
   acquisition state remains fail-closed. A local quarantine, missing
   classification, holder removal without a safe release result, or contradictory
   reservation must fail an acquired licensed job. A pre-existing global incident
   may warn rather than fail only when release reports `global-quarantined`, the
   exact incident identity, caller-local confirmed/healthy evidence, exact holder
   removal, and a coherent cooldown or direct release; the incident still blocks
   all new admission. The central return evidence has already been deleted
   before classification completes and must never be uploaded.
10. Emit one stable, always-reporting aggregate. Use the central
   `classify-unity-changes` action in a hosted, failure-propagating classifier
   job; it defaults to requiring Unity and skips only central or caller-declared
   Unity-independent paths. A caller may declare extra inert prefixes with the
   `independent-paths` input; the reserved prefixes are still refused. Use
   `require-unity-validation` for the
   aggregate when the workflow has a change-classifier or untrusted-revision
   branch. Bind its inputs directly to that classifier, preflight, licensed,
   and hosted fallback job results plus the fallback release's typed
   `cleanup-result`. It accepts only an exact untrusted skip, an exact
   classified non-Unity skip, or fully successful licensed work whose fallback
   reports `noop`. Missing, malformed, cancelled, partial, contradictory, or
   residue-bearing execution fails. One exact-shape aggregate covers one
   licensed job. A workflow may hold several licensed lanes, such as a pull
   request lane and a nightly editor matrix. Give every lane its own aggregate
   and, for the typed gate, its own fallback. The classifier and preflight may
   be shared. The default branch must require every lane aggregate context. A
   pull request and a merge queue entry both run those required checks. A lane
   whose aggregate reports a context the branch does not require cannot block a
   merge. Two aggregate jobs must not report one context, because then they
   share one verdict. One aggregate job may enforce several lanes, because it
   fails when any covered lane fails. A lane that runs for no protected pull
   request or merge group holds no merge gate.
   Such a lane may be optional. Declare the caller selection in the lane guard.
   Give its aggregate a literal `always()` and one step that reads
   `LANE_SELECTED`. That value must repeat one or more `&&` terms of the lane
   guard. Each term must render the boolean text `true` or `false`, so a bare
   string input is refused. It may read caller inputs, `github.event_name`,
   `github.event.inputs`, and `needs.<job>.outputs` in dot form. A job result,
   a job-scoped context, a bracket `needs` reference, a function, a reusable
   workflow, or a secret is refused.
   The step passes only for an exact untrusted skip, for a successful
   preflight and a skipped lane when the selection is `false`, or for a
   successful preflight and lane when the selection is `true`. Any other selection value is red. The
   check refuses this shape for a lane that can block a merge, and for an
   aggregate context that the branch requires.

   ```yaml
     unity-native-floor-success:
       if: always()
       needs: [runner-preflight, native-sdk-floor]
       runs-on: ubuntu-latest
       steps:
         - shell: bash
           env:
             RUNNER_PREFLIGHT_RESULT: ${{ needs.runner-preflight.result }}
             UNITY_TESTS_RESULT: ${{ needs.native-sdk-floor.result }}
             LANE_SELECTED: ${{ inputs['native-sdk-floor'] == true }}
             FORK_PR: ${{ github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository }}
             DEPENDABOT_PR: ${{ github.event_name == 'pull_request' && github.event.pull_request.user.login == 'dependabot[bot]' }}
           run: |
             set -euo pipefail
             if [ "${FORK_PR}" = "true" ] || [ "${DEPENDABOT_PR}" = "true" ]; then
               test "${RUNNER_PREFLIGHT_RESULT}" = skipped
               test "${UNITY_TESTS_RESULT}" = skipped
             elif [ "${LANE_SELECTED}" = "true" ]; then
               test "${RUNNER_PREFLIGHT_RESULT}" = success
               test "${UNITY_TESTS_RESULT}" = success
             elif [ "${LANE_SELECTED}" = "false" ]; then
               test "${RUNNER_PREFLIGHT_RESULT}" = success
               test "${UNITY_TESTS_RESULT}" = skipped
             else
               echo "LANE_SELECTED must be true or false." >&2
               false
             fi
   ```
   A pull request keeps one licensed run per tree it validates. Its
   base-to-head diff covers the whole pull request, so a follow-up push that
   changes no Unity path repeats a licensed run the previous run already
   proved unnecessary. The opt-in `incremental-validation` mode removes that
   repeat without widening what a pull request can claim:

   ```yaml
       with:
         event-name: ${{ github.event_name }}
         base-sha: ${{ github.event.pull_request.base.sha }}
         head-sha: ${{ github.event.pull_request.head.sha }}
         incremental-validation: true
         github-token: ${{ github.token }}
   ```

   The record is the repository's own run history, not a pull request input.
   The action reads the newest successful run of this workflow on this branch
   that is not the current run, and compares that head with the current head
   through the comparison API. A successful run of a workflow that carries
   this aggregate proves its head tree either passed the licensed job or needed
   none, unless the run came from a fork or Dependabot: those runs report a
   trusted skip, so the action refuses them as records. Unity is skipped only
   when every path in the delta is independent and
   the record is at or after the current base. A base that moved past the
   record keeps Unity required, because the commits between the two bases are
   in neither the record nor the delta. No record, a diverged branch, a
   truncated file list, and a failed request all keep Unity required. The mode
   is a literal on purpose: a pull request cannot name its own baseline, and
   the audit accepts `github-token` only as `${{ github.token }}`, never as a
   literal or another secret. A token without the mode, or the mode without the
   token, is refused. The classifier job needs `actions: read` for run history,
   `contents: read` for commit trees, and `pull-requests: read` for the merged
   pull request lookup. The default token grants all three, and a workflow that
   narrows permissions must keep them. The
   aggregate needs no change, because it already consumes the one boolean the
   classifier reports. A merge group keeps the whole-diff answer: it has no
   pull request branch to read a record from.
   A push has no pull request diff. A squash merge writes the merged tree to
   the branch, so the same mode reads the pushed tree from `GITHUB_SHA`, finds
   the merged pull request that wrote it, and compares the tree with the head
   tree of each recent successful pull request run of this workflow. Unity is
   skipped only when the trees are equal and the run started at or after the
   merged pull request base existed. A run that started before the base moved
   tested a different merge tree, so it is refused. A different tree, a direct
   push with no merged pull request, and a failed lookup all keep Unity
   required. A fork and a Dependabot run are refused as records for the same
   reason on a pull request: their licensed job is a trusted skip, not a
   validation. A push needs no extra input: the mode, `github-token:
   ${{ github.token }}`, and those three read scopes are enough.
   An isolated Bash aggregate may skip an explicit manual historical readback.
   Keep its existing four environment bindings and trusted-skip result script.
   Use this exact job guard:

   ```yaml
   if: ${{ !(github.event_name == 'workflow_dispatch' && inputs.native-readback-run-id != '') && (always()) }}
   ```

   Declare `native-readback-run-id` as an optional string dispatch input.
   Omit its default or use an empty string. Omit `required` or set it to `false`.
   Pull requests, pushes, and ordinary manual dispatch retain `always()` and
   the existing result checks, including failed or cancelled dependencies.
   Only manual dispatch with a nonempty readback input skips this aggregate.
   This skipped qualification status does not certify capture success or
   qualify native Unity work. The diagnostic capture job reports its own result.
   Exclude readback dispatch from licensed jobs and final native qualification
   gates. Each licensed job must include the same exact negated selector as a
   top-level `&&` term. Central admission checks each licensed job covered by
   this aggregate exclusion. Keep each licensed job's ordinary trust guard.
11. Cancel superseded runs for every workflow scope that can terminate a job
    after acquire: a literal `cancel-in-progress: true` on the workflow
    concurrency group. A queued superseded run wastes a paid self-hosted
    seat. Cancellation stays safe because the acquire action traps
    cancellation signals and releases before activation, the licensed
    cleanup chain runs under `if: always()`, and the scheduled reaper
    recovers a holder whose runner died. An existing job-level group must
    cancel too, and a group that omits `cancel-in-progress` fails closed.
    Aggregate-reporter jobs keep the literal false default in their own
    group so a sibling cannot cancel the report; run-level cancellation of
    a superseded run is fine, because the successor run reports the
    context instead.

The conditional classifier and aggregate have an exact static shape. All five
referenced jobs must be distinct and must not define workflow/job `env`,
`defaults`, containers, services, or a matrix. A second licensed lane adds its
own gate and fallback, and it may name the same classifier and preflight. The
classifier has the two steps below. It may add one `Check added rule lines` step after the classifier
action, with only `name` and `run` keys and the exact commands shown. This
check cannot change the already-reported classifier output, and its failure
still fails the job. Preflight has exactly one approved preflight
action; fallback has exactly one approved release action; and the aggregate
has exactly one validation action. Replace `APPROVED_LOCK_SHA` only with a
reviewed SHA listed in `approvedLockShas`. A pin used for the central return
action must also be listed in `approvedReturnShas`, and for a Darwin runner
also in `approvedDarwinReturnShas`.

```yaml
jobs:
  change-classifier:
    runs-on: ubuntu-latest
    # actions: read is run history, contents: read is the checkout and commit
    # trees, and pull-requests: read is the merged pull request lookup.
    # A workflow-level permissions block must keep all three.
    permissions:
      actions: read
      contents: read
      pull-requests: read
    outputs:
      unity-required: ${{ steps.classify.outputs.unity-required }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          fetch-depth: 0
          persist-credentials: false
      - id: classify
        uses: Ambiguous-Interactive/ambiguous-organization-build-lock/.github/actions/classify-unity-changes@APPROVED_LOCK_SHA
        with:
          event-name: ${{ github.event_name }}
          base-sha: ${{ github.event.pull_request.base.sha }}
          head-sha: ${{ github.event.pull_request.head.sha }}
      - name: Check added rule lines
        run: |
          python3 scripts/lint-line-length.py --self-test
          python3 scripts/lint-line-length.py --require-change

  unity-ci:
    if: always()
    needs: [change-classifier, runner-preflight, unity, unity-cleanup]
    runs-on: ubuntu-latest
    steps:
      - uses: Ambiguous-Interactive/ambiguous-organization-build-lock/.github/actions/require-unity-validation@APPROVED_LOCK_SHA
        with:
          classifier-result: ${{ needs.change-classifier.result }}
          unity-required: ${{ needs.change-classifier.outputs.unity-required }}
          trusted-revision: ${{ github.actor != 'dependabot[bot]' && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) }}
          preflight-result: ${{ needs.runner-preflight.result }}
          unity-result: ${{ needs.unity.result }}
          fallback-result: ${{ needs.unity-cleanup.result }}
          fallback-cleanup-result: ${{ needs.unity-cleanup.outputs.cleanup-result }}
```

The classifier reads commits and trees, and no file contents. So its checkout
may add `filter: blob:none` and `sparse-checkout: .github`, each with exactly
that value. Without blobs, a large history clones much faster: one consumer
measured 53.1 s against 2.2 s. Keep the full working tree if the job runs a
step that reads other files, such as the rule-line check above. With
`incremental-validation` the action also reads this repository's run history,
commit trees, and the pushed commit's merged pull request and base, through the
API. That read stays outside the checkout, so the sparse clone still serves
it, and the action still reads no file contents.

A workflow that also listens for a merge queue must add `merge_group` to `on:`
and pass the merge group revisions, because a merge group has no pull request
payload:

```yaml
        with:
          event-name: ${{ github.event_name }}
          base-sha: ${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}
          head-sha: ${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha }}
```

The classifier reads the same base-to-head diff for both triggers. On a pull
request the first operand answers. On a merge group the pull request payload is
absent, so the merge group operand answers. In the five-job typed validation
shape, the audit refuses pull request only revisions in a workflow that listens
for a merge group, so an unusable queue shape cannot pass review. A merge group
diff also holds the changes from the queue entries ahead of it, so the
classification stays conservative. On the trigger, the audit admits only an
absent filter, `types: [checks_requested]`, and `branches` that name protected
branches. `branches-ignore` is refused, because it could keep the required
context from a queue entry.

## Finding codes

The scheduled audit reports every finding with one of these reason codes.
Fix the finding with the matching consumer edit. Item numbers refer to the
Workflow contract above. The exception codes apply to
`unity-enrollment-policy.json` in this repository. The repository,
head-revalidation, and merge-policy retrieval codes report central audit
health, not consumer drift. The merge-policy attestation codes are consumer
edits.

| Code | Consumer fix |
| --- | --- |
| `acquire-after-activation` | Move the acquire step before every activation-capable step. See item 5. |
| `ambiguous-lock-acquire` | Keep exactly one acquire action in the licensed job. See item 5. |
| `approval-environment` | Remove the `environment` key from the job. See Preconditions item 6. |
| `classifier-before-unity-return` | Order the evidence classifier after the central return. See item 7. |
| `classifier-inputs-not-typed` | Bind the classifier inputs to the exact acquire step outputs. See item 7. |
| `classifier-not-always` | Run the classifier with `always()` and failure propagation. See item 7. |
| `cleanup-gate-before-release` | Run the final cleanup gate after the release step. See item 9. |
| `cleanup-gate-inputs-not-typed` | Bind the gate inputs to the exact typed release and classifier outputs. See item 9. |
| `cleanup-gate-not-always` | Run the gate with literal `always()` and no `continue-on-error`. See item 9. |
| `default-branch-advanced` | No consumer edit. The default branch advanced while the audit read it, so the audit refreshed the snapshot and failed closed when the refresh did not reconcile. The next audit reads the new head. |
| `default-branch-revalidation-incomplete` | No consumer edit. The audit could not read the current default-branch head. Central operators check the reader token and run access. |
| `duplicate-licensed-aggregate-context` | Give every licensed lane its own aggregate context. Two aggregate jobs that report one context share one verdict. See item 10. |
| `expired-policy-exception` | Renew or remove the expired registry exception in `unity-enrollment-policy.json`. |
| `expired-repin-exception` | Renew or remove the expired `repinExceptions` entry. See Release authorization. |
| `fallback-cleanup-not-always` | Guard the fallback job with `always()` and the source-job condition shape. See item 8. |
| `fallback-cleanup-not-hosted` | Run the fallback job on `ubuntu-latest`. See item 8. |
| `filtered-aggregate-gate` | Report the aggregate on every pull request: remove the trigger path filter, or pair one `paths-ignore` trigger with a companion gate whose `paths` list contains every ignored pattern. See item 10 of the canary. |
| `foreign-action-reference` | Use action files only from this repository. See Preconditions item 7. |
| `ineligible-unity-trigger` | Restrict licensed work to the eligible trusted triggers. See Preconditions item 2. |
| `invalid-acquire-pr-head-revalidation` | Give acquire the exact current-head revalidation inputs. See item 4. |
| `invalid-current-head-guard` | Pin the guard step to the approved current-head guard SHA. See item 4. |
| `invalid-fallback-release` | Keep one typed, source-matched release step in the fallback job. See item 8. |
| `invalid-fallback-timeout` | Give the fallback job a timeout of at least 5 minutes. See item 8. |
| `job-scoped-unity-credential` | Remove job-level `env` mappings; any mapping fails a fallback-cleanup job. See item 3. |
| `missing-cleanup-classifier` | Add the typed central evidence classifier. See item 7. |
| `missing-cleanup-gate` | Add the final cleanup gate. See item 9. |
| `missing-fallback-aggregate` | Cover the source and fallback jobs with one hosted always-reporting aggregate. See item 8 and the exact static shape note. |
| `missing-initial-current-head-guard` | Put the approved current-head guard first in the licensed PR job. See item 4. |
| `missing-licensed-steps` | Keep the licensed steps in the audited job. See item 6. |
| `missing-lock-acquire` | Acquire before the activation-capable section. See item 5. |
| `missing-pre-lock-current-head-guard` | Re-check the current head immediately before acquire. See item 4. |
| `missing-runner-preflight` | Add the hosted registration preflight and make the licensed job depend on it. See item 2. |
| `missing-typed-release` | Add the typed central release step. See item 7. |
| `missing-unity-aggregate` | Emit the exact-shape hosted aggregate that covers the licensed job. See item 10 and the exact static shape note. |
| `missing-unity-editor-check` | Invoke the pinned `ensure-unity-editor` action with the exact inputs in the reviewed prefix: in new or edited workflows only a current-PR-head guard with a timeout of two minutes or less may precede it. See item 3. |
| `missing-unity-return` | Run the pinned central `return-unity-license` action. See item 7. |
| `internal-acquire-reference` | Use the public acquire action on GitHub.com. Only its own step may call the internal `runner`. Never supply a check ID. |
| `mutable-acquire-ref` | Pin acquire to a full 40-character commit SHA. |
| `mutable-action-ref` | Pin every remote action to a reviewed full commit SHA. See item 1. |
| `mutable-reusable-ref` | Pin every reusable workflow call to a full commit SHA. See item 1. |
| `release-before-classification` | Order the release step after the evidence classifier. See item 7. |
| `release-inputs-not-typed` | Bind the release inputs to the exact acquire step outputs. See item 7. |
| `release-not-always` | Run the release step with literal `always()`. See item 7. |
| `repository-analysis-incomplete` | The audit failed closed while analyzing this repository. The cause names the rule, in the run summary and the retained artifact. Fix the workflow the cause names. |
| `repository-retrieval-incomplete` | Usually no consumer edit: the audit failed closed before reading this repository, and central operators repair the run. It also covers a file or path in this repository that is not valid UTF-8. The cause names the file in the run summary and the retained artifact, not in this issue. |
| `stale-policy-exception` | Remove the registry exception whose protected path no longer needs it. |
| `stale-repin-exception` | Remove the `repinExceptions` entry whose protected file no longer exists. |
| `unapproved-acquire-ref` | Use an acquire SHA listed in `approvedLockShas`. See Release authorization. |
| `unapproved-lock-ref` | Pin central actions to a SHA listed in the reviewed policy lists. See Release authorization. Every related job that pins a central action at an unauthorized or mutable reference is named. A licensed job also stops the shape checks that rest on that identity. |
| `unbounded-unity-editor-check` | Give the editor gate a timeout of 10 minutes or less. See item 3. |
| `unexpected-fallback-step` | Keep only the approved release action in the fallback job. See item 8. |
| `unity-editor-check-after-credentials` | Run the editor gate before any credential reference. See item 3. |
| `unity-editor-check-after-lock` | Run the editor gate before acquire. See item 3. |
| `unity-editor-provisioning-control` | Remove the editor provisioning control overrides. CI must not provision an editor. See item 3. |
| `unity-return-not-always` | Run the central return with `always()` on acquired work. See item 7. |
| `unrequired-licensed-aggregate` | Require the aggregate context that covers this licensed lane on the default branch. See item 10. |
| `unresolved-reusable-workflow` | Pin a public reusable workflow at an immutable commit, keep no repository-local action inside it, and pass it no Unity or lock secret. See item 7. |
| `unreviewed-unity-reference` | Complete the reviewed exception or authorization for the licensed reference. |
| `unsafe-central-return-suffix` | Keep the exact return, classifier, release, and gate suffix, and keep the gate as the last step. Move trailing redaction or upload steps before the return. See item 7. |
| `unsafe-hosted-unity-runner` | Run licensed work on the self-hosted fleet with literal labels. See item 2. |
| `unsafe-job-queue` | Remove the job concurrency group, or set literal `cancel-in-progress: true` on it. See item 11. |
| `unsafe-job-container` | Run licensed work directly on the self-hosted runner, not in a container. See item 6. |
| `unsafe-matrix-fail-fast` | Set `fail-fast: false` on licensed matrices. |
| `unsafe-node-options` | Remove workflow or job `env` that can preload Node before the immutable gate. See item 3. |
| `unsafe-return-execution-environment` | Return only on an admitted self-hosted runner with isolation and a timeout. See item 7. |
| `unsafe-unity-editor-check` | Keep the editor gate success-dependent and failure-propagating. See item 3. |
| `unsafe-unity-editor-provisioning` | Remove editor install, repair, or provisioning steps. Rely on the central gate. See item 3. |
| `unsafe-workflow-queue` | Set literal `cancel-in-progress: true` on the workflow concurrency group. See item 11. |
| `missing-required-context` | Require the aggregate context on the default branch. See Merge policy audit. |
| `renamed-required-context` | Restore the exact reviewed context spelling. See Merge policy audit. |
| `disabled-ruleset` | Set the ruleset enforcement to active. See Merge policy audit. |
| `unexpected-required-check-source` | Bind the aggregate to its reviewed App ID. See Merge policy audit. |
| `required-check-source-evidence-missing` | Review the inconsistent live rule evidence. See Merge policy audit. |
| `unexpected-bypass-actor` | Remove the bypass actor, or record it in `merge-policy-expectations.json` after review. See Merge policy audit. |
| `merge-policy-attestation-missing` | Publish `.github/merge-policy-attestation.json`, or add the carrying ruleset to its `rulesets` list. See Merge policy audit. |
| `merge-policy-attestation-stale` | Update `.github/merge-policy-attestation.json` to the live ruleset state, or remove entries for rulesets that carry no reviewed context. See Merge policy audit. |
| `merge-policy-retrieval-incomplete` | No consumer edit. The audit failed to read this repository's live merge settings. Central operators diagnose the run. |

## Merge policy audit

A scheduled central audit compares each enrolled default branch with the
reviewed expectations in `merge-policy-expectations.json`. The expectations
name the always-reporting aggregate contexts that the branch must
require before merge, the expected source App ID for each context, and every
bypass actor that review accepted. The repository set and default branches
must match `unity-enrollment-policy.json`; the audit refuses to run when they
drift.

The audit reads live rulesets and classic branch protection with a
per-repository reader token scoped to Administration read and Contents read.
A failed read is a finding, never a pass. A response that is not valid UTF-8
is a failed read, because the JSON decoder would replace a byte it cannot read
with U+FFFD and the audit would decide the repository from a value the
repository never wrote. GitHub returns ruleset
`bypass_actors` only to callers with write access to the ruleset. The reader
App stays read-only by reviewed policy (issue #254), so the audit fills that
one blind spot from the consumer-published attestation file and fails closed
when the file is missing or stale. The audit also records each required
check's source App ID and reports an unbound or unexpected source. Classic
branch protection bypass evidence stays readable with Administration read.
Findings are consumer decisions; the audit reports and opens one deduplicated
issue.

A green run means the audit read every repository. It does not mean the policy
matched. This repository does not own a consumer's merge policy, so a complete
audit with findings keeps the run green. Its summary lists every repository that
carries a finding, with the finding count and the reason codes for that
repository. A warning annotation counts every reason code with its full count. A
clean run says so in its summary. The required check context and the detail stay
in the drift issue. The retained artifact holds the complete set. An incomplete
audit fails the run, because no trustworthy policy result was established.

- `missing-required-context`: no active ruleset or branch protection on the
  default branch requires the reviewed aggregate. Add the requirement.
- `renamed-required-context`: the reviewed aggregate is required with a
  different letter case. Restore the reviewed spelling.
- `disabled-ruleset`: a ruleset that still declares the aggregate is not
  active on the default branch. Set its enforcement to active.
- `unexpected-required-check-source`: a required aggregate accepts any App or
  a different App. Bind it to the reviewed App ID in the live rule.
- `required-check-source-evidence-missing`: live rule reads do not agree about
  the required check's source. Central operators review the audit before any
  policy change.
- `unexpected-bypass-actor`: a ruleset grants a bypass actor that review did
  not accept, or classic protection lets administrators bypass the aggregate.
  Remove the bypass or record the actor in `merge-policy-expectations.json`
  after review, with its exact type, id, and bypass mode; an omitted mode
  records the default `always` mode. A detail that ends with `(attested)`
  reports an actor the consumer attestation published.
- `merge-policy-attestation-missing`: a carrying ruleset has no bypass
  evidence and no attestation entry covers it. Publish the file or add the
  entry.
- `merge-policy-attestation-stale`: the attestation does not match the live
  ruleset, names a ruleset that carries no reviewed context, or is not valid
  in the reviewed schema. Update the file. When the stale file hides the
  only bypass evidence, the audit also fails closed. When the file is not valid
  UTF-8 or carries an escaped lone surrogate, the Detail column names that
  cause, so the publisher knows what to change instead of republishing the same
  file.
- `merge-policy-retrieval-incomplete`: the audit could not read this
  repository's live merge settings. No consumer edit. Central operators
  diagnose the run. A cause in the Cause column names the read that failed and
  why it failed, so a run that reports an unreadable response is not sent to the
  network layer.

A missing file and a central Contents-read permission failure both answer
404, so both present as `merge-policy-attestation-missing` in every
repository that has a carrying ruleset. Other contents read failures
present as `merge-policy-retrieval-incomplete`. Central operators check
the run first when the finding appears for all consumers.

### Merge policy attestation

Each consumer whose default branch has a carrying ruleset publishes
`.github/merge-policy-attestation.json`. The file attests the `bypass_actors`
list that GitHub hides from read-only callers. The audit proves freshness by
comparing every visible field with the live ruleset; any mismatch is a
finding. Update the file through a reviewed pull request whenever the
ruleset changes. The central change classifier names this exact file
Unity-independent, so publishing it never spends a licensed runner cycle;
any other `.github/` change still requires Unity validation.

```json
{
  "schemaVersion": 1,
  "repository": "Ambiguous-Interactive/DxMessaging",
  "rulesets": [
    {
      "rulesetId": 17663217,
      "rulesetName": "Required CI - Unity Tests (default branch)",
      "enforcement": "active",
      "requiredContexts": [
        "CI Success",
        "Unity CI Success",
        "Devcontainer CI Success"
      ],
      "bypassActors": [
        { "actorType": "Integration", "actorId": 3977200, "bypassMode": "always" }
      ]
    }
  ]
}
```

- `rulesets` lists exactly the active rulesets that require a reviewed
  context on the default branch.
- `rulesetName`, `enforcement`, and `requiredContexts` must equal the live
  ruleset state.
- `bypassActors` uses the same fields as the API response. An omitted
  `bypassMode` means `always`.
- Repositories whose reviewed expectations name no required context publish
  no file. Classic branch protection never needs an attestation.

`unity-builder` is exempt: it is a fork whose paid Windows workflow is a
controlled manual canary, so it declares no required context. Item 6 of
Preconditions records the same policy.

`qora-redux` requires the two gates its default branch really enforces:
`Godot CI` and `validate (ubuntu-latest)`. It runs Godot workflows and no Unity
work, so it has no Unity aggregate to require. Both gates report on every pull
request: `godot-tests.yml` and `llm-harness.yml` have unfiltered
`pull_request` triggers. Its hosted preflight keeps it in the enrollment audit.

## Canary

The central [native license qualification](./operations-runbook.md#native-license-qualification)
workflow measures native macOS and Linux return evidence from a reviewed
build-lock commit. Consumer enrollment and immutable pin authorization are
separate reviewed changes.

Before enforcing the aggregate as required:

1. Open a same-repository PR and confirm the licensed job starts without an
   approval prompt.
2. Confirm preflight can see the intended registered runner labels.
3. Confirm acquire records the expected repository, run, job, attempt, and
   physical runner.
4. Confirm Unity produces the intended test or build result.
5. Confirm the central classifier reports `confirmed/healthy`, release removes
   ownership, and the final cleanup gate passes. At the current nonzero setting a
   short confirmed-cleanup cooldown is expected.
6. Confirm no holder, quarantine, or global incident remains after normal
   cleanup and cooldown expiry.
7. Confirm a fork PR receives no organization credentials and follows the
   explicit unlicensed aggregate policy. A queued fork PR is different: the
   merge group run holds organization secrets once a writer enqueues it.
   Confirm the team accepts that write-access boundary before a licensed
   workflow enables a merge queue.
8. Confirm the reaper can read the repository's workflow-run status and the
   policy audit can read its exact workflow commit.
9. Confirm the exact aggregate context and issuing App in the repository
   ruleset before enforcing it.
10. Confirm the workflow that reports the required context runs on every pull
    request. GitHub reports no check for a pull request that a `pull_request`
    `paths` filter excludes, so the required status never appears there and the
    ruleset blocks those merges forever. Remove the filter and let the change
    classifier skip licensed work, or pair the filter with a companion gate
    that reports the same context on the excluded paths. The enrollment audit
    reports `filtered-aggregate-gate` when no workflow in the repository
    provably reports a required context on every pull request. The audit
    proves coverage only through literal shapes: an unfiltered companion
    trigger that runs for the protected branch, or for one `paths-ignore`
    trigger a companion `paths` list that contains every ignored pattern and
    runs for the protected branch. The companion reporting job carries no
    condition and no `needs` dependency, or exactly `always()`, and may not
    exclude pull request events. A matrix job or a malformed trigger proves
    no exact context and fails closed. A literal job `name` names the
    context directly; an expression `name` counts only through its exact
    single-quoted literal.
11. Confirm every consumer test that reads a central runtime verdict asserts
    the reviewed fields. Tolerate reviewed additive fields. Central releases
    add verdict fields by review; additive fields are central evolution, not
    consumer drift. A test that deep-equals a whole verdict object breaks on
    each addition. The repin offer that carries the addition then fails.
    Sweep onboarding reviews for strict verdict compares before the
    repository joins the enrollment.
12. Confirm the licensed job separates an engine-internal assertion with zero
    failed test-case leaves from a real red suite. Give the signature its own
    stable reason (for example `editor-session-crash`) and retry the affected
    test phase once inside the held lock. Keep a second failure red. Surface
    the release step's redacted `peer-timeline` output next to the failure so
    an editor-session casualty can be checked against peer lock activity in
    the same window. Keep any optional `priorRunnerCleanup` separate from
    the session events. Its time belongs to a prior lock cleanup report.
13. Confirm a required merge queue also reports the aggregate on
    `merge_group`. A check that listens only for `pull_request` never reports
    on a queue entry, so the queue blocks every merge. Pass the merge group
    revisions to the change classifier as the paragraph above states.

If any probe fails, narrow the diagnosis to App installation, selected-secret
visibility, runner-group visibility, immutable pins, or workflow policy. Do not
broaden either App or organization secrets as a diagnostic shortcut, and never
copy credential values into source, logs, artifacts, or comments.
