# Session 149 — Recover both Windows runners in one scan

23 December 2026. Related to #53. Base `11fd6c98b5`.

## Evidence

A review of lock history from 22 November through 23 December found
6,345 completed Windows holds. Seventeen had a saved queue entry. Seven
waited over 100 seconds. Each waited behind a holder on the same runner.
The counts exclude requests that never acquired. A job ID was missing
on 103 holds across all platforms. The history cannot prove every job end.

On 21 December both Windows jobs had ended by 00:00:18 UTC.
[One scan](https://github.com/Ambiguous-Interactive/ambiguous-organization-build-lock/actions/runs/50701744481)
saved the first quarantine at 00:34:56. It stopped before the second lookup.
[The next scan](https://github.com/Ambiguous-Interactive/ambiguous-organization-build-lock/actions/runs/50704331021)
saved the other quarantine at 00:58:37.
[The next job on that runner](https://github.com/Ambiguous-Interactive/unity-helpers/actions/runs/50696221254/job/156434671968)
waited 558 seconds in the lock queue. Earlier delivery still depends on GitHub.

Pre-runner wait has a separate cause.
[On 23 December](https://github.com/Ambiguous-Interactive/unity-helpers/actions/runs/51325206827/job/158558576035)
one job waited 4,349 seconds for runner assignment. The acquire step took
five seconds. Other jobs occupied both runners for 4,335 seconds of that
wait. A later request with the same labels started first. The lock cannot
order those jobs yet. These figures use job timestamps across repositories.

## Reproduction and review

- A two-holder test expected a write before the next lookup. Both the base
  and `e5007de9db` stopped after the first write.
- Unknown workflow status and an array in place of job status could prove
  completion. The new tests require terminal evidence for the right run.
- Independent review reproduced wrong attempts, ambiguous jobs, malformed
  stored identities, and an invalid quarantine. The fixes check scalar
  identity, job count, matching run metadata and the new reservation.
- The review also reproduced an aborted read after a 401, missing write
  SHAs and ambiguous writes with replaced holders. Tests now cover both
  lookup paths, partial progress and replacement under both state models.
- The runbook and lifecycle reference now require a checkpoint before the
  next lookup. A stale holder still enters quarantine on schema 5.
- PR review found that a status response could omit the run ID. The test
  failed on `6468fe0d36`. Run status now requires the exact scalar ID.
  Only the extra run fields in job records remain optional.
- The baseline verifier passed 1,162 Node tests. The revised build-lock
  suite passed 521 tests. The full verifier passed 1,202 Node tests with six
  platform skips. Go race tests, lint, workflow checks and the credential
  audit also passed.

Measure the wait after deployment. The replay cannot predict live latency.
Keep #53 open for pre-runner fairness and delivery evidence.
