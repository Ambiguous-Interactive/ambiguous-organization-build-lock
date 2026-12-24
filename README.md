# Ambiguous Organization Build Lock

This repository provides a central organization-level lock for licensed Unity
build sections. GitHub Actions `concurrency` is repository-scoped, so repos
that share a finite Unity Pro seat pool must use this lock before invoking
Unity.

## Development Environment

The repository has a pinned, multi-architecture [development container](.devcontainer/README.md)
for VS Code and VSCodium on Linux, macOS, and Windows. It includes Go 1.27,
Node.js 24, GitHub Actions tooling, persistent build caches, zsh, and matching
editor extensions. After reopening the repository in the container, run
`.devcontainer/scripts/verify.sh` for the complete CI-equivalent local check.

Nontrivial repository-owned workflow programs live under `tools/workflows/`;
workflow YAML delegates to one command per `run` step so the shell behavior can
be syntax-checked and exercised directly. The privileged Dependabot
`pull_request_target` workflow is the deliberate exception: it keeps its three
inline programs so it never checks out pull-request or repository code into a
write-token job.

Agent front ends share the canonical [`.llm/context.md`](.llm/context.md) and
its generated knowledge index. See [`.llm/README.md`](.llm/README.md) for the
skill metadata contract, exact 300-line policy scope, generation commands, and
local hook setup.

> [!NOTE]
> Consumer jobs use a state-writer GitHub App whose tokens are restricted to
> this repository with `contents: write`. A separate reader App has
> `actions: read`, `contents: read`, `metadata: read`, and organization
> `self-hosted runners: read`; each operation requests only the permission and
> repository subset it needs. The required selected-repository installation
> boundary and the currently open control-plane scope gap are documented in the
> steady-state runbook.
## Automated Releases

The `Auto release` workflow runs on a weekly schedule and via manual dispatch.
It uses conventional commits to determine semantic version bumps, creates
GitHub releases/tags only when there are changes since the previous release, and
force-updates the `v1` major alias when publishing a new `v1.x.y` release.
The workflow has a stable `auto-release` concurrency group with
`cancel-in-progress: false`, so scheduled and manual release runs queue instead
of racing or canceling an active publish/tag update.
Because `@semantic-release/github` publishes GitHub releases and records release
linkage on associated issues and pull requests, the workflow grants
`contents: write`, `issues: write`, and `pull-requests: write`. Those automated
notices are deliberately non-resolving and do not apply the plugin's default
`released` label: an issue may be referenced by a released change without its
acceptance criteria being complete. Issue state and acceptance evidence remain
authoritative. The `v1` alias is pushed through the authenticated `origin`
configured by `actions/checkout`; workflow policy tests reject credentialed
GitHub HTTPS URLs and direct `${{ secrets.* }}` or `${{ github.token }}`
interpolation in shell scripts.

After release authorization, `Repin consumer lock references` offers the
update to enrolled repositories. For one reviewed offer, dispatch on
protected `main` with the exact enrolled `owner/repository`. This requires
a manual merge. The daily run and explicit `all` request auto-merge for
new offers. See [consumer adoption](docs/operations-runbook.md#consumer-repin-automation).

## Consumer Workflow Pattern

See [consumer enrollment](docs/consumer-enrollment.md) for the repeatable
repository/App/secret-scope checklist and canary requirements. Operators should
use the [steady-state runbook](docs/operations-runbook.md); the secure rollout
document is a historical migration record.

Run a hosted preflight before every self-hosted Unity job. It mints a
short-lived token from the reader App, asks GitHub for runner groups visible to
the calling repository, and considers only runners in those groups. It fails
closed when that inventory cannot be read, the repository has no visible runner
group, or any required label set has no accessible REGISTERED runner -- the state
in which a queued job can never be picked up. A busy runner and a temporarily
offline runner are both available infrastructure: GitHub holds the licensed job
in the queue until one of them takes it. An all-offline label set passes with a
warning naming the runners it is waiting on, so a reboot or a runner-service
restart does not turn a required check red.

GitHub App authentication and every paginated runner-inventory read share one
150-second deadline, leaving diagnostic and step-teardown headroom inside the
consumers' three-minute preflight job limit. Retryable API responses use bounded
exponential backoff with full jitter; a valid `Retry-After` delta-seconds or
HTTP-date value takes precedence, capped at 60 seconds -- the shared contract
described in [Server-Directed Retry Waits](#server-directed-retry-waits), not a
preflight-specific behavior. Ordinary
permission/configuration responses such as non-rate-limited 403 and 404 fail
immediately. If the bounded retries are exhausted, the action remains nonzero
but reports an API/auth availability failure explicitly; that result is not
presented as evidence that a required runner is offline.

```yaml
runner-preflight:
  name: Unity runner preflight
  runs-on: ubuntu-latest
  steps:
    - uses: Ambiguous-Interactive/ambiguous-organization-build-lock/.github/actions/check-unity-runner-availability@IMMUTABLE_COMMIT_SHA
      with:
        reader-app-id: ${{ secrets.BUILD_LOCK_READER_APP_ID }}
        reader-app-private-key: ${{ secrets.BUILD_LOCK_READER_APP_PRIVATE_KEY }}
        required-label-sets: '[["self-hosted","Linux","unity"]]'
```

The licensed job must depend on this preflight. An always-reporting required
aggregate job must fail if the preflight or licensed job fails, is cancelled,
or is unexpectedly skipped. Only explicitly modeled cases such as fork-secret
safety or a documented no-change path may accept a skipped licensed job.
Use `classify-unity-changes` in a failure-propagating hosted classifier job; it
skips licensed work only when every pull-request path is in the central
Unity-independent allowlist or a caller-declared `independent-paths` prefix,
and otherwise defaults to requiring Unity. A follow-up push that changes no
Unity path still re-runs the licensed job, because that diff covers the whole
pull request. The opt-in `incremental-validation` mode closes that gap: on a
pull request it reads the repository's own run history for the newest
successful run of this workflow on this branch, then compares that head with
the current one; on a push it finds the merged pull request and compares the
pushed tree with the head tree of each recent successful pull request run. A
push whose tree a successful run already holds is skipped only when that run
started at or after the merged base existed. A run from a fork or Dependabot is
refused as a record, because its licensed job is a trusted skip. When every path
in a pull request delta is independent and the record is at or after the current
base, Unity is skipped.
Every other answer -- no record, a different tree, a base that moved past the
record, a direct push, a rewritten branch, a truncated comparison, a failed
request -- keeps Unity required. The mode needs `github-token:
${{ github.token }}` and a literal `incremental-validation: true`; the audit
refuses any other pairing. Its job needs `actions: read` for run history,
`contents: read` for commit trees, and `pull-requests: read` for the merged pull
request lookup. The default token grants all three. Use
`require-unity-validation` for the conditional aggregate and pass exact
`needs` results, that classifier's boolean output, the trust decision, and the
hosted fallback release's typed `cleanup-result`. The gate fails closed unless
the jobs form one of three complete matrices: untrusted skip, classified
non-Unity skip, or successful licensed validation with fallback `noop`.

Every workflow-level concurrency scope capable of reaching licensed acquire
must have a block that literally sets `cancel-in-progress: true`: a queued
superseded run wastes a paid seat. The acquire action traps cancellation
signals and releases before activation, the licensed cleanup chain runs under
`if: always()`, and the scheduled reaper recovers a holder whose runner died.
An existing job-level group must cancel too; an aggregate-reporter job keeps
the literal `false` default so a cancelled reporter cannot leave the required
context unreported — the successor run reports it instead. For pull requests,
reject a superseded run before expensive setup and pass the same
immutable event identity to acquire for periodic FIFO revalidation:

```yaml
- name: Require current PR head
  uses: Ambiguous-Interactive/ambiguous-organization-build-lock/.github/actions/require-current-pr-head@IMMUTABLE_COMMIT_SHA
  with:
    github-token: ${{ github.token }}
    pull-request-number: ${{ github.event.pull_request.number }}
    expected-head-sha: ${{ github.event.pull_request.head.sha }}
```

Licensed matrix jobs must also set `strategy.fail-fast: false`; GitHub's default
matrix fail-fast behavior can cancel a sibling while it holds a Unity license.

Before exposing credentials or acquiring the lock, validate the runner-owned
editor through the same immutable repository pin. The action carries the
organization validator, so consumers do not check out `unity-helpers`; its
`editor-path` output is already bound to successful diagnostics from the exact
managed layout and can be passed directly to later steps:

```yaml
- name: Require manually installed Unity editor
  id: ensure-unity-editor
  timeout-minutes: 10
  uses: Ambiguous-Interactive/ambiguous-organization-build-lock/.github/actions/ensure-unity-editor@COMPATIBILITY_COMMIT_SHA
  with:
    unity-version: ${{ matrix.unity-version }}
    install-root: ${{ runner.tool_cache }}\u6-v3
    provisioning-profile: EditorOnly
    diagnostics-path: unity-editor-check.json
    ci-managed-only: "true"
    require-healthy-existing: "true"
```

After acquisition, an existing licensed step can bind
`UNITY_EDITOR_PATH: ${{ steps.ensure-unity-editor.outputs.editor-path }}`
directly; no run step needs to parse `unity-editor-check.json`.

The public action also exposes `with-windows-il2cpp` and newline-separated
`required-editor-payload-relative-path` inputs for the corresponding upstream
validator parameters. Omitted optional inputs retain the validator defaults.
Managed-only diagnostics accept only
`<install-root>/<version>/Editor/Unity.exe` or the reviewed
`<install-root>/_ci-managed-editors/<version>/Editor/Unity.exe`; missing,
malformed, contradictory, or unsuccessful evidence leaves `editor-path`
unwritten and fails the action.

Then validate local secret shape, acquire immediately before the licensed Unity
section, guard every licensed step on the acquire output, and release with
`if: always()`:

```yaml
- name: Validate Unity license secrets
  uses: ./.github/actions/validate-unity-license

- name: Acquire organization Unity lock
  id: acquire-build-lock
  uses: Ambiguous-Interactive/ambiguous-organization-build-lock/.github/actions/acquire-build-lock@COMPATIBILITY_COMMIT_SHA
  with:
    lock-name: wallstop-organization-builds
    holder-id-suffix: ${{ matrix.unity-version }}-${{ matrix.test-mode }}
    runner-id: ${{ runner.name }}
    github-token: ${{ github.token }}
    pull-request-number: ${{ github.event.pull_request.number }}
    expected-head-sha: ${{ github.event.pull_request.head.sha }}
    timeout-minutes: "180"
    require-resource-lifecycle: "true"
    # Consumers that wrap serial activation in bounded retry no longer need the
    # lock to hold a slot warm; keep this at or below the live releaseCooldownSeconds.
    minimum-release-cooldown-seconds: "0"
  env:
    BUILD_LOCK_APP_ID: ${{ secrets.BUILD_LOCK_APP_ID }}
    BUILD_LOCK_APP_PRIVATE_KEY: ${{ secrets.BUILD_LOCK_APP_PRIVATE_KEY }}

- name: Run Unity Test Runner
  if: ${{ steps.acquire-build-lock.outputs.acquired == 'true' }}
  uses: game-ci/unity-test-runner@IMMUTABLE_GAMECI_COMMIT_SHA

- name: Return Unity license
  id: return-unity-license
  if: ${{ always() && steps.acquire-build-lock.outputs.acquired == 'true' }}
  uses: Ambiguous-Interactive/ambiguous-organization-build-lock/.github/actions/return-unity-license@COMPATIBILITY_COMMIT_SHA
  with:
    unity-version: 6000.5.2f1
    tool-cache: ${{ runner.tool_cache }}
    unity-email: ${{ secrets.UNITY_EMAIL }}
    unity-password: ${{ secrets.UNITY_PASSWORD }}
    evidence-suffix: unity-tests

- name: Classify Unity cleanup evidence
  id: classify-unity-cleanup
  if: ${{ always() && steps.acquire-build-lock.outputs.acquired == 'true' }}
  uses: Ambiguous-Interactive/ambiguous-organization-build-lock/.github/actions/classify-unity-cleanup-evidence@COMPATIBILITY_COMMIT_SHA
  with:
    return-log-path: ${{ steps.return-unity-license.outputs.return-log-path }}
    return-command-completed: ${{ steps.return-unity-license.outputs.return-command-completed }}
    return-exit-code: ${{ steps.return-unity-license.outputs.return-exit-code }}
    evidence-capture-complete: ${{ steps.return-unity-license.outputs.evidence-capture-complete }}
    return-log-digest: ${{ steps.return-unity-license.outputs.return-log-digest }}

- name: Release organization Unity lock
  id: release-build-lock
  if: always()
  uses: Ambiguous-Interactive/ambiguous-organization-build-lock/.github/actions/release-build-lock@COMPATIBILITY_COMMIT_SHA
  with:
    lock-name: wallstop-organization-builds
    holder-id-suffix: ${{ matrix.unity-version }}-${{ matrix.test-mode }}
    runner-id: ${{ runner.name }}
    resource-cleanup-status: ${{ steps.classify-unity-cleanup.outputs.resource-cleanup-status }}
    resource-health: ${{ steps.classify-unity-cleanup.outputs.resource-health }}
    resource-reason: ${{ steps.classify-unity-cleanup.outputs.resource-reason }}
  env:
    BUILD_LOCK_APP_ID: ${{ secrets.BUILD_LOCK_APP_ID }}
    BUILD_LOCK_APP_PRIVATE_KEY: ${{ secrets.BUILD_LOCK_APP_PRIVATE_KEY }}

- name: Require confirmed Unity cleanup
  if: always()
  uses: Ambiguous-Interactive/ambiguous-organization-build-lock/.github/actions/require-confirmed-unity-cleanup@COMPATIBILITY_COMMIT_SHA
  with:
    acquired: ${{ steps.acquire-build-lock.outputs.acquired }}
    classification-complete: ${{ steps.classify-unity-cleanup.outputs.classification-complete }}
    cleanup-status: ${{ steps.classify-unity-cleanup.outputs.resource-cleanup-status }}
    cleanup-health: ${{ steps.classify-unity-cleanup.outputs.resource-health }}
    cleanup-reason: ${{ steps.classify-unity-cleanup.outputs.resource-reason }}
    release-outcome: ${{ steps.release-build-lock.outcome }}
    cleanup-result: ${{ steps.release-build-lock.outputs.cleanup-result }}
    released: ${{ steps.release-build-lock.outputs.released }}
    release-health: ${{ steps.release-build-lock.outputs.resource-health }}
    release-reason: ${{ steps.release-build-lock.outputs.resource-reason }}
    reservation-state: ${{ steps.release-build-lock.outputs.reservation-state }}
    reservation-id: ${{ steps.release-build-lock.outputs.reservation-id }}
    incident-id: ${{ steps.release-build-lock.outputs.incident-id }}
```

The cleanup classifier requires the central return action's digest-bound,
current-run evidence path. It rejects path escape, link/reparse ancestry,
unexpected directory contents, hard links, or identity changes; atomically
claims the action-owned directory under a private random name, performs the
authoritative bounded read and classification there, and uses Windows-native
handles with a mutation-exclusive file handle to reverify the digest and delete
the classified file and empty directory by identity before reporting
`classification-complete=true`. There is no pathname-delete fallback on
unsupported platforms. Supplemental evidence paths are read-only inputs and
are not deleted by the classifier.

The central return action supports Windows and Darwin, and refuses every other
platform rather than falling back to a weaker check. It rejects reparse points
anywhere in the CI-managed editor path on both. On Windows it verifies the
editor's Authenticode signature, code-signing EKU, and centrally allowlisted
Unity leaf-certificate thumbprint before passing credentials. On Darwin it
verifies the Mach-O inside the reviewed bundle against a `codesign` designated
requirement pinning the Apple anchor, the Developer ID chain and issuance
markers, and the reviewed Unity team identifier, so the verdict is the operating
system's rather than a comparison this action makes on output it parses.
A Darwin return is additionally refused by the enrollment analyzer unless its
release SHA is listed in `approvedDarwinReturnShas`, which is empty until a
reviewed release and a native canary exist. Consumers cannot supply signer identities or an
executable path. Certificate rotation therefore requires a reviewed central
release, and the release SHA must be listed in both `approvedLockShas` and the
return-action-specific `approvedReturnShas`. Return evidence is
credential-redacted before it is written, and its
SHA-256 output must be bound into the classifier as shown.

The two acquire requirements are opt-in for backward compatibility. Lifecycle-aware
consumers should set both as shown. Acquire validates them against each lock config
snapshot it actually uses, including periodic refreshes while queued, and fails
before reading or mutating lock state if the initial snapshot cannot satisfy them.
This also makes a missing, malformed, or temporarily unreadable config fail closed
for consumers that require lifecycle protection.

The PR identity inputs close the race after the standalone current-head guard:
acquire revalidates periodically while queued, immediately before its admission
write, and again after verified admission but before returning control to Unity.
A superseded or unverifiable PR attempts to remove its own queued or
just-admitted identity and fails without running licensed work. If exact cleanup
cannot be confirmed, `admission-result=pr-head-cleanup-failed` explicitly means
the lock state is not known clean. Keep licensed work blocked and use the
explicit release, post-action, or scheduled-reaper fallback, then confirm the
caller is absent before rerunning. Empty PR inputs on push and dispatch do not
perform PR API calls.

A slow acquire has two causes. Acquire publishes each one separately, so an
operator can tell them apart without reading logs (issue #53 item 6):

| Output | Meaning |
| --- | --- |
| `runner-wait-ms` | Time the job waited for a GitHub runner before the action could start. Measured from the exact job's own Actions timeline. Empty when the wait cannot be proven. |
| `wait-ms` | Time this action spent. It covers the organization FIFO wait and the action's own setup reads. It excludes the runner wait above. |
| `queue-position` | 1-based FIFO position where this caller waited, and 0 when no holder or reservation ever withheld it. |
| `attempts` | Poll iterations in the acquire wait loop. |

Every acquire outcome summary reports `runner-wait-ms` under the same name. The
run-level failure block repeats the error alone, so read the outputs on a
failing acquire. An acquired run also reports the last observation that
withheld the lock. That observation names the blocking holder or reservation,
and its `queue-position` is the value the output publishes. A timed out summary
reports the same number.
The phases carry only elapsed milliseconds and a queue position, so they publish
no credential data. An empty `runner-wait-ms` means unproven, not zero.

Replace `COMPATIBILITY_COMMIT_SHA` with the reviewed 40-character release commit;
mutable major tags are not permitted in protected consumers. The return wrapper
owns command invocation and bounded raw-log capture; it must not classify its own
evidence. A completed command with a complete capture does not fail its step
only because its exit code is nonzero; the classifier decides what that result
proves. A timeout, signal, or incomplete capture still fails the step. The
central classifier accepts cleanup proof only from the dedicated current return
log. Exact entitlement-return and client-ULF-return lines are both
required. Exit zero, supplemental proof, or `Serial number unavailable` is
insufficient. The one exception is the measured shared-seat handoff
(issue #83): a `400006` response with the client-ULF-return line and a
completed command proves the peer already released the seat, so the classifier
reports `confirmed/healthy/cleanup-confirmed` with
`licensing-code-matched=400006`. Skipped ULF, timeouts, truncated logs,
termination, a `400006` without ULF proof, `20113`, and missing positive
evidence report `unknown/healthy` with an allowlisted reason. Detected `20111`
reports `unknown/blocked` with `unity-account-limit-20111`.

The final cleanup gate is intentionally separate from release. Holder removal can
be followed by a cooldown, quarantine, or account incident, so `released=true`
alone is not capacity-safety proof. Keep the gate under `if: always()` without
`continue-on-error`. Exact `acquired=false` makes the gate non-applicable because
licensed work is guarded by `acquired == 'true'`; missing or invalid acquisition
state remains fail-closed. For an acquired job, the gate accepts only a coherent
confirmed classification and safe central release. A pre-existing global incident
does not turn another lease's already-confirmed cleanup into a failure: release
preserves that caller-local health and reason, reports `global-quarantined` plus
the incident ID, and the gate emits a warning only after confirming exact holder
removal and a coherent cooldown or direct release. The incident continues to
block every new admission. A lease that reports the account-limit evidence
itself, has unknown cleanup, fails release, or leaves contradictory lifecycle
state remains red. Delete raw return and activation logs afterward under a
separate `if: always()` step, and never upload those logs as artifacts.

The release action is intentionally safe to run even when acquire never reached
the front of the queue. It reports `cleanup-result=cooldown-started`,
`cleanup-result=quarantined`, `cleanup-result=queue-cleaned`, or
`cleanup-result=noop`. Under schema 5, `cleanup-result=global-quarantined`
identifies an active account incident while `resource-health` and
`resource-reason` continue to describe this caller's cleanup report.
`cleanup-result=released` is also possible before schema 4
or when an ambiguous schema-4 release is confirmed after its reservation expires.
`cleanup-result=lock-release-unreachable` is the one failing result: confirmed
cleanup that could not be recorded, described under
[Release Retry Budget](#release-retry-budget).
`released=true` remains the backward-compatible
indication that holder ownership was removed. `queue-cleaned` means
the current run was waiting but never held the lock, so no licensed work should
have run. Do not gate the release step on `acquired == 'true'`; release also
cleans queue entries for runs that were interrupted while waiting.

Invalid or contradictory cleanup-report inputs never veto exact ownership
cleanup. Release degrades them to
`unknown/healthy/cleanup-evidence-unknown`, quarantines any held capacity under
schema 4 or newer, writes `report-degraded=true` plus a stable
`report-validation-error`, and only then fails the action. Queue-only and no-op
cleanup have no capacity to quarantine. The rejected caller-controlled value is
not persisted or logged. Keep the final cleanup gate in place: the failed
release outcome and unknown evidence must remain red while the lock itself stays
recoverable.
Validation codes are `invalid-resource-safe`,
`invalid-resource-cleanup-status`, `invalid-resource-health`,
`invalid-resource-reason`, `blocked-health-reason-mismatch`,
`account-limit-health-mismatch`, `account-limit-cleanup-status-mismatch`,
`confirmed-cleanup-reason-mismatch`, `cleanup-confirmed-status-mismatch`, and
`resource-safe-contradiction`.

After recording release, the action publishes a redacted `peer-timeline`
output and a job summary. The `events` array covers the held session.
It lists observed holders, reservations and global incidents.
`peer-returned` means a holder disappeared from lock state. Check the
cleanup evidence separately. If release observed no held session, it
reports `not-applicable`. An unreadable admission time or history
reports `unavailable`.
An empty or incomplete replay reports `partial`. Check the commit
order and times before interpreting events from an incomplete replay.

The optional `priorRunnerCleanup` object describes an earlier confirmed
cleanup report on the same physical runner. It is separate from `events`.
`runId` and `runAttempt` identify a workflow attempt. Match the job
by runner and cleanup record. `recordedAt` is the lock report time.
`beforeAdmissionMs` is the gap from that report to this admission.
These times cannot prove when Unity changed a seat. Missing evidence
means unknown.

The action keeps the same read limit. When GitHub confirms the exact
release commit and file, the action reads history from that commit.
It reuses the written state and can check one more earlier commit.
Otherwise, check the branch history for updates after release.
It publishes no logs. This diagnostic never changes the release outcome.

Explicit release checks the exact logical `holderId`. In schema 3, a
monotonic run-attempt fence prevents a late older attempt from deleting a newer
rerun. `runnerId` controls admission only: a same-attempt fallback cleanup may
execute on a different physical runner. A separate fallback job must pass the
original acquire output as the release action's `holder-id`. If hard runner loss
makes that output unavailable, reconstruct it using the stable `v1` contract
`<repository>:<run-id>:<source-job-id>:<holder-id-suffix>`. Here `source-job-id`
is the acquiring job's YAML key (`GITHUB_JOB`), and every other value is the
exact value used by acquire. `GITHUB_RUN_ATTEMPT` is intentionally excluded so
a rerun can clean older ownership. Explicit targets are restricted to the
current repository and workflow run. The fallback passes its own non-empty
`runner-id` after runner serialization is activated.

Acquire and its post step have an extra check. If a holder or same-attempt
queue entry has a numeric job ID, they must prove that ID before reuse
or cleanup. A failed lookup leaves that entry in place. A rerun can
replace an earlier attempt's queue entry. An entry without a numeric ID
still uses the existing ownership checks. Explicit release keeps the
fallback above, including when another job performs the release.

A schema-5 `account-blocked` admission is an intentional nonzero, fail-closed
result. The acquire action writes `acquired=false`, the exact `incident-id`, and
the typed health/reason outputs before failing, so `if: always()` diagnostics and
cleanup can inspect them; ordinary licensed steps must not run. If the caller
was queued or had just been admitted, acquire attempts to remove only that
caller's exact pre-activation state before it fails. A confirmed cleanup reports
`account-blocked`; an unconfirmed cleanup reports
`account-blocked-cleanup-failed`. In the latter case, do not recover the incident
or rerun until supported release, post-action, or fallback cleanup has removed
the caller from both holders and queue and a fresh lock-state read confirms it.
The error identifies the sanitized source run and recovery inputs. Operators
must reconcile every Unity Portal activation, then dispatch `Recover build
lock` with `operation=recover-incident`, optionally the exact incident ID, and
`portal-cleanup-confirmed=true`. Leaving the ID blank binds the single active
incident from canonical state; never edit `lock-state` or recover an incident
without that external proof.

`holder-id-suffix` may contain internal spaces or colons, but must not contain
line breaks or leading/trailing whitespace; the actions reject those values so
every acquired holder ID remains exactly reproducible by fallback cleanup.

Consumers that want an additional cancellation backstop can replace
`acquire-build-lock` with `acquire-build-lock-with-cleanup`. Keep the explicit
release step. The post step can remove this job's queued request.
It needs the same admission time, schema and ownership to remove a holder.
In schemas 4 and 5 it moves that holder into quarantine because it cannot
prove external cleanup. During an account block it keeps any holder that
predates this acquire call.

Keep `runs-on` broad enough for all eligible Unity runners. The lock serializes
only the licensed section; it should not be replaced with a single-runner label.

## State

Lock files live on the `lock-state` branch under `locks/<lock-name>.json`.
The actions create the branch and state files on first use.

State schema 2 stores a `holders` array so a lock can admit more than one
concurrent holder (see Configurable Parallelism). A legacy `holder` mirror of
the first slot is still written so pre-semaphore clients keep waiting
conservatively; schema-1 files are migrated on read, and state files written by
a newer schema than the running action fail closed with an upgrade error.
Schema 3 adds `runnerId` to holders and queue entries. Compatible clients keep
writing schema 2 until `runnerSerialization` is activated, then the state
upgrades one-way so a temporary configuration outage cannot disable it.
Every schema can carry a numeric `jobId`. To record it, acquire must
find exactly one unfinished job on the declared runner. That job must
be in progress and its check run must match the caller's check run.
A stale list can still show the preceding job on the same runner.

Both acquire actions pass the job context to their Node.js step.
GitHub.com's [self repository reference](https://docs.github.com/en/actions/reference/workflows-and-actions/metadata-syntax#runsstepsuses)
keeps that step on the caller's chosen lock revision. Use the public
actions only. Never call the inner `runner` directly. Neither public
action accepts a check ID input. GitHub supplies [`job.check_run_id`](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#job-context)
for the current job. Acquire compares it with the selected job's
[`check_run_url`](https://docs.github.com/en/rest/actions/workflow-jobs)
in the existing attempt list. This check can reject a stale runner
assignment. It cannot select a job. Acquire never requests the URL.
Only a verified match logs `Verified the Actions job against the current check run.`
If the check ID is missing, empty or malformed, acquire skips the jobs
request. If the ID is valid, acquire checks it against the attempt list.
Without a match, acquire records no new `jobId` and leaves
`runner-wait-ms` empty. GitHub Enterprise Server does not support
the `$/` reference. Acquire cannot reuse a bound
holder or same-attempt queue entry without proving the job ID. The
reaper keeps unbound entries while the workflow runs. It can still
verify completion using an exact ID already in state.

Schema 4 adds `reservations`. Confirmed resource cleanup creates a cooldown;
unknown cleanup creates a non-expiring quarantine. Both consume capacity.
Cooldowns expire automatically. A queued job may atomically reclaim a
quarantine only on the same physical runner, preserving return-at-start
recovery. Stale holders, post-action cleanup, and central reaping become
quarantines because those paths cannot prove the external activation was
returned. Once schema 4 exists, configuration cannot downgrade lifecycle
protection.

Schema 5 adds at most one immutable global account incident. It is active for
`wallstop-organization-builds` because the committed config enables
`accountHealth`. The one-way migration required schema-4 holders, queue entries,
cooldowns, and quarantines to be empty. An
`unknown/blocked/unity-account-limit-20111` report blocks admission immediately
without growing the queue. Existing holders may finish and clean up. Incidents
never expire and cannot be recovered by same-runner admission.

State never stores tokens or environment dumps. It stores only run identity,
including the public numeric Actions job ID when proven, holder timing, queue
entries, and public run URLs.

Holder identity intentionally excludes `GITHUB_RUN_ATTEMPT`; reruns of the same
workflow run can therefore release a lock left by the previous attempt instead
of queueing behind themselves.

## Configurable Parallelism

Each lock defaults to a single holder (a mutex). To let N clients hold a lock
concurrently, commit `locks/<lock-name>.config.json` to this repository's
default branch:

```json
{
  "maxHolders": 2
}
```

The config lives on the default branch (not `lock-state`) so parallelism
changes go through normal pull-request review. `maxHolders` must be an integer
between 1 and 64; a missing file or an invalid value fails closed to 1, which
can never over-run a license. Acquire reads the config at start and refreshes
it on a TTL (`BUILD_LOCK_CONFIG_TTL_MS`, default 5 minutes) while waiting, so
raising the limit also unblocks runs that are already queued. With runner
serialization active, admission scans the FIFO queue for up to F distinct
runners; a blocked request does not waste a free slot when a later request is
on another runner, while FIFO order within each runner is preserved.

Add `"runnerSerialization": true` only after every consumer passes the same
non-empty `${{ runner.name }}` to acquire and release and all schema-2 holders
and queued requests have drained. Activation against non-empty schema-2 state
fails closed. This assumes one registered runner agent per physical machine.

Add `"resourceLifecycle": true` only after all consumers pass cleanup proof and
schema-3 holders and queue entries have drained. Activation fails closed on
non-empty state. `releaseCooldownSeconds` is a config knob (integer 0-86400) for
how long a confirmed resource-safe release keeps its slot reserved before the next
job may take it. It historically absorbed the observed ~five-minute Unity
activation handoff by holding the slot warm. That handoff is now absorbed
instead by **consumer-side bounded activation retry** (see below). The committed
live value is read from
`locks/wallstop-organization-builds.config.json` and is transitional while
issue #60 tracks the immutable-release and consumer-repin sequence required for
literal zero. At `0`, a proven-clean release frees its slot immediately and
writes no reservation. Zero never weakens leak protection: unproven cleanup
still creates a non-expiring quarantine, and a classified `20111` report still
raises the global account incident.

While queued, acquire normally uses the configured `poll-seconds` delay. If a
validated cooldown will expire sooner, it polls at that expiry plus at most 249
milliseconds of collision-spreading jitter. Quarantines and unknown evidence
never shorten the wait.

**Consumer requirement:** because the lock no longer holds a slot warm, every
consumer's licensed Unity step MUST wrap serial activation in a bounded
retry-with-backoff that retries the transient `20111` "maximum number of
activations" contention and fails closed to the existing incident evidence only
when it persists past the budget. Do not lower `releaseCooldownSeconds` below a
consumer's `minimum-release-cooldown-seconds` until that consumer has adopted the
retry.

## Authentication

Set `BUILD_LOCK_APP_ID` and `BUILD_LOCK_APP_PRIVATE_KEY` together as
selected-repository organization secrets available to enrolled repositories.
The required steady-state installation restricts the writer App to this lock
repository. Tokens are minted for only `ambiguous-organization-build-lock` with
`contents: write`; caller owner ID/name, canonical repository ID/name, lock
repository, and lock name are validated before any credential parsing or
network access. Enrollment does not require a lock-action code change, but
App-key possession and organization-secret repository access remain the
authorization boundary. See the runbook for the known live scope gap.

The reaper additionally uses `BUILD_LOCK_READER_APP_ID` and
`BUILD_LOCK_READER_APP_PRIVATE_KEY`. The required steady-state installation
restricts that reader App to the reviewed consumer set. It has Actions read,
Contents read, Metadata read, and organization Self-hosted runners read. Each
use mints a token restricted to the operation and repositories: the reaper
requests Actions/Metadata, hosted runner preflights request runner inventory,
and the central policy audit requests Contents for exact registered commits.
Acquire and release never read cross-repository Actions state; an unreaped
holder remains authoritative and admission fails closed. An acquire can ask
the central reaper for an earlier scan with the existing writer token.

The code retains a compatibility fallback that can mint an Actions/Metadata
token from a legacy broad writer installation when reader credentials are
absent. Steady-state deployment must not rely on it: the writer App remains
lock-repository-only and missing reader credentials fail the scheduled reaper.
Operator `recover` and `recover-incident` operations do not inspect workflow
runs and therefore do not require reader credentials. The read-only `status`
operation reads the public lock state with no credential at all, and it uses an
optional `github-token` only to name the last successful scheduled reaper run.
A token can read that history only when it has Actions read on the lock
repository, so a consumer reads anonymously within GitHub's anonymous read
limit. A refused token read retries anonymously, and a failed read leaves the
fact unproven without failing the report.

Legacy `BUILD_LOCK_TOKEN` authentication is rejected. Old pinned runs must drain
before the state-writer App key is rotated.

Consumers pin reviewed 40-character compatibility commits. Never run a
pre-semaphore client against the active two-holder state: although it sees the
mirrored first holder conservatively, its state write can drop additional
`holders` entries.

## Organization enrollment audit

The daily `Organization Unity enrollment audit` workflow enforces the reviewed extensible perimeter in
`unity-enrollment-policy.json`. It derives one exact Contents-read token scope
from that validated registry, checks out current default branches, audits immutable
Git objects without executing consumer code, and revalidates the heads before
reporting. Missing or moving repositories, malformed workflows, unsafe
licensed lifecycles, mutable actions, and stale policy exceptions fail closed.

Operators expand the perimeter through the secretless `Request Unity repository
onboarding` workflow on `main`. A trusted-main `workflow_run` then validates the
request, proves the reader App can access the exact repository, verifies its
canonical name, default branch, fork status, and exact branch-head commit, and
opens a registry-only pull request. Those sanitized facts and the evidence-run
link are retained in the PR body before merge. A typo, stale branch declaration,
off-main request, or missing App installation fails before PR creation.

Output is intentionally source-free: repository, commit SHA, workflow path,
job, classification, and stable reason code only. Drift opens or updates one
deduplicated issue; a complete clean audit closes it. The issue is the retained
sanitized inventory for issue #42 and rollout tracker #30. Synthetic or disabled
Unity-shaped files require an owned, expiring registry exception; paid-secret
jobs cannot use exceptions to bypass acquire, cleanup, preflight, or aggregate
requirements. Hosted runner-loss recovery jobs use the separate
`fallback-cleanup` classification only when they have no acquisition,
activation, or Unity credential path and their exact fail-closed release is
the job's only executable action, uses the source acquire's literal identity,
and is covered by a hosted always-reporting aggregate.

Every run uploads the complete source-free JSON audit for 30 days. The central
issue links that exact run artifact, reports total finding/inventory counts,
and renders a deterministic bounded preview with explicit omission counts so
large drift sets cannot exceed GitHub's issue-body limit. Missing artifact
identity, upload failure, incomplete evidence, or synchronization failure keeps
the workflow red.

Manual requests use the secretless `Request organization Unity enrollment
audit` launcher. The reader credential is available only to the resulting
`workflow_run`, which GitHub loads from trusted `main`; the secret-bearing audit
cannot be dispatched directly at a selected feature-branch ref.

The command exits nonzero on drift. In the scheduled workflow, a complete scan
stays green: a consumer's merge policy is not this repository's to change, and a
daily run that cannot go green would hide the failure that is. The run says what
its conclusion means. A green run means the audit read every repository. Its
summary lists every repository that carries a finding, and a warning annotation
counts every reason code. Incomplete retrieval, analysis, head revalidation, or
issue synchronization keeps the workflow itself red. The drift issue remains the
state an operator acts on, and the run names the same drift.

## Transient Auth Failures

GitHub sometimes rejects valid tokens with `401 Bad credentials` due to auth
replica lag. The shared build-lock API client retries 401 responses within
the standard backoff budget
(`BUILD_LOCK_API_MAX_ATTEMPTS`, `BUILD_LOCK_API_RETRY_BASE_MS`,
`BUILD_LOCK_API_RETRY_MAX_MS`). The acquire wait loop also keeps polling
through 401s under a consecutive-failure grace window
(`BUILD_LOCK_AUTH_GRACE_MS`, default 5 minutes; `0` restores fail-fast).
Genuinely bad credentials still fail once the grace window is exhausted, and
the holder-status poll continues to treat post-retry 401s as "status unknown"
governed by the holder lease. On the release path the same 401 retries are
bounded by that step's wall-clock deadline instead of the attempt ceiling; see
[Release Retry Budget](#release-retry-budget).

The optional [early reaper request](#stale-recovery) bypasses this retry
policy. It uses the cached writer token only if it has not expired.
It never refreshes the token or retries the request, even after a 401.

Minting the GitHub App installation token is itself an API call, on its own small
retry budget nested inside the call it serves. That budget is a fast inner loop,
never the ceiling for the operation: when it is exhausted the calling attempt has
failed, so the caller's own budget -- attempt-bounded or time-bounded -- decides
whether to try again, and the next attempt re-mints. The exhausted-budget error
names the credential failure rather than the last resource status, and because
the request never left the client, a minting failure never marks a later 409 or
422 on a mutation as a write GitHub may have accepted.

## Server-Directed Retry Waits

`Retry-After` is an instruction, not backoff. `BUILD_LOCK_API_RETRY_MAX_MS`
(`api-retry-max-ms`) exists to stop the shared build-lock API client's own
exponential growth from running away; truncating GitHub's number to it retries
*before* the window GitHub asked for and burns the budget against a limit the
action is itself re-triggering. On that client's attempt-bounded paths, a valid
`Retry-After` delta-seconds or HTTP-date value therefore has a ceiling of its
own, 60 seconds, and the backoff cap bounds only the waits the action generates
itself. A deadline replaces that ceiling as described below. This shared-client
ceiling is not universal to every standalone action.

Every caller must retain the raw instruction until its semantic and
remaining-budget decisions are complete, then cap only the eventual sleep
according to its own contract. The standalone current-PR-head guard intentionally
differs from the shared-client policy in its budget, not its instruction
handling: it retries transient 5xx and transport failures across a 120-second
budget, pacing capped backoff with each wait clamped to the remaining budget,
and it names its attempt count and last failure when the budget or the attempt
ceiling ends the lookup. A rate-limit
instruction is honored in full while it fits the remaining budget; the guard
fails on the current response with a rate-limit diagnosis when the instruction
cannot fit, without treating a capped sleep as evidence that another request
can succeed. Stale-head responses and permanent authorization failures stay
non-retryable in either policy.

Within the shared client, an instruction shorter than the configured base
backoff lengthens nothing and never shortens the wait below it: GitHub sometimes
sends `0` or an already-past HTTP date, which taken literally is an unthrottled
retry loop. That floor is capped like any other backoff the action generates,
and the instruction's own ceiling never cuts it short either.

While a shared-client deadline is active, a `Retry-After` from GitHub is honored
in full, because the deadline already bounds the total wait and clamps the last
one so the final attempt still starts inside the budget. Abort signals win over
both.

On a shared-client attempt-bounded path nothing clamps the wait to the
operation's own window, so honoring a long instruction can carry a single call
past it by up to one attempt budget of waiting -- at the 60-second ceiling and
the shared five-attempt budget, about four minutes. That is deliberate: the
windows it could overrun are orders of magnitude larger (the acquire wait is
measured in hours), the loop re-checks its deadline as soon as the call returns,
and retrying inside the window GitHub asked us to wait cannot succeed anyway.

A primary rate limit sends no `Retry-After`, only the epoch second its hourly
window reopens. That is inferred rather than instructed, and an hourly window
cannot reopen inside any attempt-bounded budget, so it is read only by a
deadline-bearing caller -- release -- where a window that reopens after the
budget ends is waited on once and then abandoned. Acquire and reap keep
exponential backoff there and fail fast rather than holding a runner through
minutes of retries that still cannot succeed.

## Release Retry Budget

Acquire and release are deliberately asymmetric. Acquire fails fast: waiting
holds a runner and delays the queue before any licensed work has started.
Release is the opposite. By the time it runs the guarded work is finished and
the licensed resource has already been returned, so the only thing left is
recording it — waiting costs this step's own clock, while failing costs the
consumer a full matrix re-run.

The release action therefore bounds its lock-state read and write by wall clock
instead of by a fixed attempt count. `release-retry-deadline-seconds` (default
120, and either 0 or 30-3600) is the budget for reaching the lock-state file;
retries continue for that long rather than stopping after the shared five-attempt
ceiling, which exponential backoff exhausts in roughly 15 seconds. Set it to `0`
to restore the attempt-bounded budget. A smaller positive budget is reported and
ignored, because its narrowest phase would have too little time to mint a token
and make one call, which performs worse than no deadline at all. Keep it below the
calling step's `timeout-minutes`.

The budget is split, never shared. The state-branch check gets the first eighth,
the lock-config read the rest of the first quarter, and the lock-state read and
write the remainder, so no phase can starve another — every one of them degrades
on failure, and a shared deadline would let whichever ran first consume the rest.
The lock-config read needs its own share in particular: left with nothing it falls
back to default lock configuration, which would apply the default release cooldown
to freed capacity instead of the configured one. Both preparatory calls degrade
rather than fail, because an outage broad enough to matter hits them first and
neither may red a release before the write is attempted. Every deadline is
absolute, so a phase that finishes early hands its remainder forward, and each one
carries a matching abort signal: a deadline consulted only between attempts cannot
stop a connection that stalls inside a single request, which would outlast the
whole budget and take the step's timeout with it. Each phase's deadline
bounds the API retries inside it and does not restart per call; the cleanup's
compare-and-swap loop keeps its own ten-round ceiling, so it can finish a round
just past the deadline.

The deadline and `api-max-attempts` are both ceilings: whichever a call reaches
first ends its budget, and a spent deadline ends it for every call that follows.
There is deliberately no per-call attempt floor underneath — one would let each
call spend a fresh attempt budget past the deadline, so a phase with several
calls would overrun by a multiple of the budget, which is the opposite of a
wall-clock bound. The guarantee holds at the level that matters: a release with
the default deadline gets roughly eight times the total retry time of the
five-attempt budget it replaces, even though an individual call that starts with
the budget already spent gets a single attempt.

An attempt ceiling inherited from the job or organization environment caps the
deadline the same way one set on the step does. Release warns when it finds a
ceiling that will take effect, because an inherited value is otherwise invisible
in the log; a value outside the documented range is reported and ignored by the
retry budget itself, so it is not reported here as if it applied.

An active deadline also changes how a server-directed wait is bounded, and it is
the only path that waits out a primary rate limit's reset; see
[Server-Directed Retry Waits](#server-directed-retry-waits).

Minting the GitHub App token inherits the budget of the call it serves, so a
credential outage during preparation is bounded by the preparation slice and one
during the lock-state write by the write's remainder. Minting otherwise runs on a
small fixed budget of its own, which would end a release whose deadline was almost
entirely unspent, and a wider one would let minting starve the call it serves.
Exhausting that inner budget fails the calling attempt, not the release, so the
deadline still decides when to stop.

The shared backoff knobs are also exposed as release inputs — `api-max-attempts`
(1-100), `api-retry-base-ms` (100-60000), and `api-retry-max-ms` (1000-300000) —
which set `BUILD_LOCK_API_MAX_ATTEMPTS`, `BUILD_LOCK_API_RETRY_BASE_MS`, and
`BUILD_LOCK_API_RETRY_MAX_MS` for the action. An explicit input wins over an
inherited environment value. The same ranges apply to both channels, and both
report and ignore a value outside them: neither may configure a zero backoff,
which under an active deadline would retry without pause for the whole budget,
nor a ceiling long enough to outlast the calling step. These knobs only change
how long a retry waits, so an out-of-range one is never fatal — failing a release
over a tuning typo would abandon the holder cleanup it exists to perform and pin
a licensed seat. `api-retry-max-ms` bounds `api-retry-base-ms` as well, whatever
the two are set to relative to each other. Leaving `api-max-attempts` unset means
the release deadline is the only bound.

When confirmed external cleanup cannot be confirmed as recorded because the
lock-state file stayed unreachable for the whole budget, the release step still
fails, but it reports `cleanup-result=lock-release-unreachable` before failing.
That is not a lock in an unknown state: the licensed resource was returned and
only its record is in doubt. A mutation GitHub applies without acknowledging is
covered by the same code, so the wording never asserts that a stale holder entry
exists. If the removal did not land, the scheduled reaper quarantines the stale
holder entry, which keeps consuming lock capacity until an acquire on the same
physical runner reclaims it or an operator runs the central recovery runbook — so
this is a real failure worth waiting to avoid, not a self-healing one. The
`require-confirmed-unity-cleanup` gate renders the same code so one diagnostic
line distinguishes it from a genuinely unsafe cleanup. The reservation outputs are
empty on this path because no reservation was confirmed; if a write GitHub
accepted without acknowledging did create one, `holder-id` identifies it, because
every reservation carries the holder identity that produced it. Compare-and-swap
exhaustion under contention and cleanup evidence that was never confirmed both
keep the raw failure, and no such claim is made for either.

## Stale Recovery

After joining the queue, a job that finds a holder on its own physical
runner can request an early scan. It sends at most one
`build-lock-runner-blocked` repository dispatch to this repository.
The event carries no client data.
The action uses at most three seconds of the current poll interval, within
the acquire deadline. GitHub can reject, delay or drop the request. The
job still waits for a state change. Only the central reaper checks other
jobs. A terminal holder still enters quarantine on schema 5.

This request cannot change how GitHub assigns runners before the action
starts. Compare `runner-wait-ms` with `wait-ms` to locate the delay.
Existing pins keep their previous behavior until consumers update.

The `Reap stale build locks` workflow requests reaping every five minutes with
cron `*/5 * * * *`; GitHub schedule delivery is best effort, not a guaranteed
five-minute recovery cadence. The independent `Reaper delivery audit` requests
checks every ten minutes and synchronizes one deduplicated operational issue
when the latest scheduled reaper delivery is older than 30 minutes, or when a
run is unsuccessful or remains active beyond 15 minutes. Every classified
outcome states its conclusion in the job summary, and every classified reason
code says what the conclusion means; a conclusion the run cannot publish fails
the run instead. The reason that keeps the run green also reaches the
annotations tab as one warning naming the reason code, the thresholds, the alert
issue, and the scheduled run when it has one. Scheduled/manual
reaping uses a stable group with `cancel-in-progress: false`. Early requests
use their own group so they cannot replace a pending schedule. Proof-bearing
recovery uses a separate workflow with no automatic concurrency cancellation.
A new schedule cannot cancel running or pending recovery; concurrent state
attempts remain inside the existing compare-and-swap retry contract. Before
routine queue cleanup, the reaper checks the holders from its initial read.
It saves each proven transition before checking the next holder in the same
run. A conflict requires the same holder version, including the job ID and
run attempt. A missing or unknown workflow status fails the scan. A bounded
eight-minute status-scan deadline leaves a separate one-minute write budget
inside the workflow's ten-minute timeout. If the scan deadline expires, every
unverified holder, reservation, and queue entry remains unchanged; a completed
queue entry already proven safe within the scanned FIFO prefix is checkpointed
without reordering, and the action fails visibly so delivery monitoring can
escalate it. Before schema 4 the reaper clears a holder when the holder workflow
run has completed, when its recorded numeric job ID is terminal, or when the
lease has expired and the run cannot be proven active. It never infers a matrix
job from runner timestamps: API and runner clocks can disagree, and sequential
matrix legs can share one runner. If an active run's holder has no exact numeric
job ID, the reaper retains it until run-level evidence becomes conclusive.
Both acquisition and reaping require a complete job list for the attempt.
A changing count, incomplete page, repeated ID or conflicting run identity
prevents the list from proving a job ID or completion. Only one unfinished
job can match the runner at acquisition. Its status must be `in_progress`.
Its check URL must match the repository and the caller's check run ID.
The central reaper alone evaluates staleness. Acquire treats every observed holder
and queued entry as live until the reaper has reconciled it.

Under schema 4 and 5, stale holders are quarantined instead of freed. A queued job
on the same physical runner reclaims a quarantine first (return-at-start), which is
the strongest recovery because it actually returns the seat. Under **schema 5** (account health enabled) the central reaper also
**auto-recovers a quarantine** once it confirms the owning run is terminal and the
reservation has aged past the lease: it converts the quarantine to a cooldown so
capacity is not pinned indefinitely (notably for quarantines tied to ephemeral
GitHub-hosted runners, which can never be same-runner-reclaimed). It is gated to
schema 5 on purpose — that is where the backstop lives: consumers wrap activation in
bounded retry, so a returned seat (the common, over-conservative case) frees the slot,
while a genuinely leaked seat trips an
`unknown/blocked/unity-account-limit-20111` **global account incident** that
halts admission (operator-visible) instead of silently pinning capacity. That
is a deliberate trade of graceful degradation for a loud, actionable signal.
The reaper fails closed when the owning run status cannot be confirmed (the
quarantine is kept) and skips recovery while a global incident is already
active.

Operators may still force recovery by dispatching `Recover build lock` with
`operation=recover`, the exact reservation ID, and `resource-safe=true` after
confirming Unity portal cleanup; like auto-recovery it starts a cooldown rather
than freeing capacity outright.

For schema 5, dispatch `Recover build lock` with
`operation=recover-incident` and `portal-cleanup-confirmed=true` only after the
Unity portal inventory is reconciled. Supplying the exact incident ID is
recommended; when it is omitted, the action binds to the one active incident
from its canonical lock-state read and still compares that immutable ID before
the CAS write. A wrong ID, no active incident, or missing proof fails closed.

Before either attestation, `operation=status` reports the lock-wide condition
without a write. It names the blocking incident, the quarantine that consumes
the last slot, or neither. It also reports the holders, the free capacity, the
waiting queue, and the last successful scheduled reaper run. It reads the public
`lock-state` files and the lock config with GET requests only, and it mints no
credential. It publishes `admission`, `blocking-cause`, `incident-id`,
`blocking-reservation-ids`, `free-capacity`, and `last-reaper-at`, so a consumer
job can report the shared cause of its denial. `admission=open` is not a
prediction for one caller: runner serialization and FIFO order still apply. A
consumer calls the same operation through the `reap-stale-locks` action with
`operation: status`, and it needs no secret.

Operators do not have to read `lock-state` to find that ID. The independent
`Build lock incident recovery audit` reads committed lock state every ten
minutes with the workflow token only, and synchronizes one deduplicated alert
issue carrying the exact incident ID, the declared `recover-incident` inputs,
and sanitized run/runner provenance. Its job summary states what the run
concluded, so a green run cannot hide an active incident: the summary says that
every new admission is blocked and names the incident ID. Its body is
deterministic, so an unchanged incident does not churn the issue, and a
recovered lock closes the alert without rewriting it, leaving the incident
record readable. Unavailable, malformed,
wrong-lock, unsupported-schema, or digest-inconsistent evidence fails the run red
and leaves any existing alert untouched. The alert is identified by its marker
plus this automation's own authorship rather than its title, so a foreign
lookalike in this public repository is ignored and an operator rename is safe.
The audit never writes lock state and never relaxes the exact-ID portal proof
that recovery requires.

`stale-recovered` remains in the versioned output contract but is always false:
consumer acquire no longer replaces stale holders. The central reaper is the
sole authority for cross-repository run observation and stale-state transitions.

## Dependabot Auto-Merge

The Dependabot auto-merge workflow only acts on same-repository Dependabot PRs.
It checks the exact PR head SHA against the `Build lock CI` workflow before
enabling auto-merge, and it also listens for successful `Build lock CI`
`workflow_run` completions so a later CI rerun can enable auto-merge without a
new PR event. PR and CI-completion triggers share one per-head-SHA concurrency
key, so duplicate automation for the same Dependabot commit is deduplicated by
canceling older same-SHA runs while stale CI completions for older commits
cannot cancel newer PR automation.
Pull request events also recheck the event head SHA against the freshly fetched
PR before emitting outputs, so delayed older events do not operate on newer
commits.
Actions API failures are not swallowed; `GITHUB_TOKEN` must include
`actions: read` in addition to the write scopes used to enable auto-merge.
