---
name: github-workflow-policy
description: Apply repository GitHub Actions safety policy. Use when editing workflows, action manifests, reusable workflows, action pins, permissions, concurrency, or credential handling.
---
# GitHub Workflow Policy

## Safety constraints

- Use full immutable commit SHAs for third-party actions.
- Grant the smallest job/workflow permissions required.
- Every workflow concurrency scope capable of reaching licensed acquire must
  have a block that literally sets `cancel-in-progress: true`; a queued
  superseded run wastes the paid seat. Cancellation stays safe: the acquire
  action traps signals and releases before activation, the licensed cleanup
  chain runs under `if: always()`, and the scheduled reaper recovers dead
  holders. An existing job-level group must cancel too, and a group that
  omits `cancel-in-progress` fails closed. Aggregate-reporter jobs keep the
  literal false default in their own group so a sibling cannot cancel the
  report; run-level cancellation of a superseded run is fine, because the
  successor run reports the context instead.
- Cancellation supersedes an older pending member of the same group as well.
  Periodic work must not share a concurrency group with proof-bearing
  recovery. Keep recovery outside automatic concurrency cancellation or
  isolate it from periodic groups, and preserve CAS/exact-ID fencing for any
  resulting concurrent state attempts.
- Licensed matrices set `strategy.fail-fast: false`.
- Keep credentials out of command text, URLs, diagnostics, and direct secret
  interpolation in shell.
- Preserve fork and missing-secret fail-closed behavior.
- Validate JSON value types before extraction. Do not use `jq -e` to read a
  boolean that may validly be `false`; its truthiness exit status rejects that
  value. After an exact schema check, read typed booleans with `jq -r`.
- Keep repin token scope and the consumer write loop on the same
  reviewed selection. Read the full list before taking any action.
  Bash ignores `errexit` in a function used as an `if` condition.
  Guard each fallible operation, including those inside subshells.
  Check staged paths, modes and contents against the rewrite report.
  Inject failing producers and staging commands in
  `test/consumer-repin-safety.test.js`. A branch name alone can match
  a fork. Test offer identity in `test/consumer-repin-identity.test.js`.
- Current-head checks and acquire-time revalidation are complementary.
- Release association is not issue-completion proof. Automated release comments
  must describe linkage without claiming resolution, and must not apply a
  `released` label unless acceptance evidence is independently enforced.

## Validation

Run focused workflow and manifest tests first. Then run actionlint, all Node
tests, the Go enrollment tests, and the credential audit. Existing policy tests
may deliberately inventory workflow run blocks; update expectations only after
proving the new block is safe.
