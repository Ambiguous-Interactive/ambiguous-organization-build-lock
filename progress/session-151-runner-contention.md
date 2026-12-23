# Session 151 — Ask for a scan when a runner still has a holder

23 December 2026. Related to #53 and #334.

## What delayed the jobs

[Session 149](session-149-reaper-checkpoints.md) separates two waits.
The GitHub job timeline measures assignment. The lock measures acquisition
after assignment. A job created later can start first. Lock history cannot
show jobs that never reached a runner.

Compare queue times with the preceding hold on the same Windows machine
from 22 November through 23 December at 14:38 UTC. Eight of 6,345 completed
holds had queued behind a predecessor that the reaper later removed.
All seven waits over 100 seconds were in this group. For six predecessors,
the job API showed a failed job on the same runner and attempt. Each had
ended 19 to 2,968 seconds before its successor joined the queue. The other
two job records returned 404. The next quarantine took 64 to 1,422 seconds
from queue entry in the six confirmed cases. These are historical delays.
They do not predict dispatch latency or prove an external license return.

## What a faster acquire can improve

Match Unity Helpers `unity-tests` admissions from 6 December at 19:15 UTC
through 23 December at 14:38 UTC to GitHub job IDs, attempts and runners.
All 695 IDs matched. Exclude failures, cancellations and compatibility
builds. The remaining 306 successful Unity 6000.6.0f1 jobs used selected
modes. This sample includes different triggers and mode selections.
It cannot compare identical work on the two machines.

| Job phase | Median seconds | 95th percentile seconds |
| --- | ---: | ---: |
| GitHub creation to start | 293 | 3,182 |
| Lock acquire step | 5 | 7 |
| Run Unity modes concurrently | 423.5 | 1,206 |
| License return and lock release | 8 | 11 |
| Job start to completion | 519.5 | 1,329 |
| GitHub creation to completion | 1,029 | 4,047 |

Use the job and step timestamps in whole seconds. For each column, sort
the sample separately. Use the mean of the middle two observations for
the median and rank 291 for the 95th percentile. The phases overlap the
totals. Creation to start can include GitHub delays besides contention.

Only 59 jobs completed within eight minutes of creation. Even from start,
only 149 finished in under eight minutes. Subtracting the entire acquire
step from execution would raise that count to 150. Faster recovery matters
to stranded jobs. It cannot by itself meet the target in
[unity-helpers #1190](https://github.com/Ambiguous-Interactive/unity-helpers/issues/1190).
Keep normal Windows routing load-balanced.

## How often both machines had jobs

For each of the 306 jobs, take the interval from creation to start.
Check other Windows jobs that reached the lock in the same history.
Match each job ID, repository, run, attempt and runner. Use GitHub job
start and completion times. Drop one second at each end to allow for
timestamp precision. Count each second once per waiting job when both
machines had a recorded job. Exclude holds without a confirmed job ID.

The 306 intervals totaled 232,877 seconds. Both machines had jobs for
217,563 of those seconds (93.4%). This is time summed across waiting jobs.
It can count the same wall-clock second for several of them.
A total of 826 jobs from six repositories overlapped at least one wait.
This count includes jobs on either machine even when only one had a
recorded job. Both a count by second and a sweep over interval boundaries
gave the same results.
Missing records can reduce the observed overlap. The remaining seconds
do not establish that a machine was free.

In at least 49 cases, another repository requested the same three labels
later and its job started first. Require more than one second between the
creation times and between the start times. For example, on 23 December
[Unity Helpers](https://github.com/Ambiguous-Interactive/unity-helpers/actions/runs/51248698469/job/158302757580)
waited from 04:38:34 to 06:43:28 UTC.
[DxAudio](https://github.com/Ambiguous-Interactive/DxAudio/actions/runs/51255575354/job/158325164528)
requested a runner at 05:22:40 and started at 05:32:01.
Both ran on ELI. Creation order can differ from start order. The job
records do not show when every GitHub scheduling constraint cleared.

## Validate the list before an early scan

An early scan can reach a workflow while it still has active jobs.
A synthetic response with a completed row and a total count of zero
previously let the reaper remove a holder and waiter. A duplicate job ID
on a different runner also passed. Acquisition could bind either list
to the caller. These are reproduced failure modes. The timing data does
not show that either one caused a past incident.

Require a stable count, full pages except the last, distinct valid job IDs
and consistent run metadata. Check before selecting by runner. An assignment
can also appear before a job starts. Acquire now requires one unfinished
job on that runner with status `in_progress`. A pending job alone or a
sibling with unknown status cannot identify the caller. Keep workflow
status as the fallback when job evidence is inconsistent.

- Thirteen inconsistent list cases failed the original test. Four complete
  lists passed, including a target on the second page. Additional cases
  exposed an invalid runner field and the premature binding of queued jobs.
- Read 89 of 105 sampled run attempts, including 64 retries. Sixteen
  returned HTTP 404. The 89 lists contained 688 rows. Each fit on one page.
  Keep IDs, status and start and creation times. Replace runner names
  with categories. Omit conclusions and completion times. Replay 143
  completed licensed jobs one at a time. Set only the target status to
  `in_progress` and simulate a still-active run. All 143 matched their
  saved ID and stayed held. Restoring the recorded completion let the
  reaper recognize each finished job. Only fixtures exercised multiple pages.
- Independent review reproduced two running rows where one had no runner
  or a padded name. The first snapshot could bind the wrong job. A later
  snapshot could then remove a live holder. Reject ambiguous assignments
  at acquisition. Keep unassigned queued jobs distinct.
- Of 103 missing job IDs in the broader study, five benchmarks omitted
  the lookup token. Another 85 build jobs lacked Actions read permission.
  Three old runs were unavailable. Seven other lookups found no active
  job. Three returned HTTP 502. Never guess a job from timing in those cases.
  Keep the membership checks in the lifecycle reference.

## Check the current job when a runner changes jobs

In a test, the attempt list still showed job 41 on the runner. The caller,
job 42, still appeared in the queue. Acquire recorded 41. When job 41
finished, the reaper treated the live holder and waiter as finished.

All 3,301 matched Windows holds had admission times within the saved job
times. There were 658 pairs of successive jobs on the same runner in the
same attempt. In 222 pairs, admission came less than 30 seconds after the
previous job ended. These times do not show a wrong assignment.

GitHub.com supplies [`job.check_run_id`](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#job-context)
to each step. The [workflow jobs API](https://docs.github.com/en/rest/actions/workflow-jobs)
includes `check_run_url`. A sample of 13 attempts covered ten failed lookups
and three permission cases. All 82 finished job records had the expected URL
format. Each URL was unique within its attempt. These records cannot show
what the API returned at admission.

Both acquire actions use the job context. Compare the selected
job's URL with the expected repository and check ID. Reject malformed
or duplicate links. Never fetch the URL or use the check ID as the job ID.
The test now keeps both entries while the workflow runs.

PR review reproduced the same failure with a caller-supplied check ID.
An input default let job 42 supply the check ID for job 41. The earlier
job matched. Its completion made both live entries eligible for removal.
Node.js action metadata cannot set a step environment. Each public action
now contains one step. Its environment takes the ID from the job context.
No check ID comes from caller inputs. A [self repository reference](https://docs.github.com/en/actions/reference/workflows-and-actions/metadata-syntax#runsstepsuses)
selects the Node.js action at the same revision. Keep post cleanup only
on the opt-in variant. Both Windows machines reported runner 2.338.2.
Test the nested step in CI without a license or App credential.

Require the public action directory before using the check ID. A test
supplied a different location with the same final path components.
It passed the first suffix check. Compare the full path instead.
The enrollment audit must reject direct references to the inner
actions. Following calls missed a workspace action inside a self
reference. An attempted fix relied on checkout order. It stopped at
a conditional checkout and lost 41 jobs in a replay of eight saved
consumer snapshots. A later fix still missed a skipped checkout
before an `always()` step. A multiline path and a different checkout
revision also exposed limits of that approach.

Check each workflow and action manifest in the snapshot directly.
The rule applies even when another job or a checkout hides the call.
Keep job IDs, custom inputs and shell examples intact. This checks
the audited source. It cannot certify files from a different revision
that a workflow might select later.

A stale cleanup setting also made the explicit-only action expect
the wrong directory. Each entry point now sets its own cleanup mode.
The test starts each one with the opposite setting.

- The digest matched the official [runner 2.338.2 release](https://github.com/actions/runner/releases/tag/v2.338.2).
  The offline tests used its template reader, evaluator and action schema
  without registration. Both public actions passed all five tests with
  synthetic job context. One test omitted the ID. Four used numeric IDs.
  A stale input and inherited environment value could not override it.
  Each test checked all 13 original inputs and 14 outputs, including
  false, zero and an unknown wait. This tests the expressions offline.
- A second replay used fresh check URLs for all 688 job records from
  the 89 attempts above. All 143 target jobs matched. Acquire rejected
  all 143 incorrect check IDs. An earlier version also bound all 143
  jobs without check context. The requirement below supersedes that result.

Review of [#451](https://github.com/Ambiguous-Interactive/ambiguous-organization-build-lock/pull/451)
reproduced the stale assignment with an empty check ID. Omitting the
input in the runtime test gave the same result. Both cases recorded
job 41 and let its completion retire the live holder and waiter.
Require a matching check run for every new job ID and runner wait.
Without that proof, keep unbound entries while the workflow runs.
Refuse reuse of a bound holder or same-attempt queue entry. Tests with
matching check evidence still cover runner selection and complete pages.
The reaper continues to check IDs already in state.

Replaying the same 89 attempts retained all 143 unbound holders and
waiters with each missing, empty or incorrect check ID. Valid check IDs
matched all 143 targets. Only those jobs became eligible for removal
after their recorded completion while the run was still active.

An HTTP 429 test made five jobs requests and simulated four 60-second
waits even when no check ID was available. Validate the ID before the
request. Missing, empty and malformed IDs now cause no request or wait.
A valid ID still requires a lookup, even when the job URL later disagrees.

Independent review also tested a holder that already recorded job 41.
A null check URL on a third job prevented verification of job 42.
Acquire then reused the holder. The reaper could remove it immediately.
In the equivalent queue test, acquire dropped the recorded ID and admitted
the caller. Missing links on the selected job and stale assignments also
exposed this problem.

Require the same job ID before acquire can reuse a bound holder or a
same-attempt queue entry. Apply this rule even when the lookup lacked a
token. Check before each cleanup write, including incident cleanup. The post
step uses the job ID saved by acquire. A replacement job keeps its entry
even after a previous write registered post cleanup. Tests cover schemas
1 through 5, cancellation and a change during incident cleanup. A second
test exposed an incident during job ID backfill. Check for an incident
again before reporting success. Keep explicit release available to a
fallback job on another runner.

PR #451 review found that a failed job lookup hid an active incident
when the caller had a bound queue entry. Tests reproduced the missing
outputs for both a queue entry and a holder. Report `account-blocked`
and the incident ID even when ownership is uncertain. Keep the entry.

Review also found a gap between the write that added a job ID to a
holder and the read that verified the write. A test saw no post cleanup
state at the write. Register the optional post step before that write.
On each cleanup read, check the schema, job ID, run, attempt and runner
where the schema records it. Preserve the original unbound holder and
any replacement. Keep an existing holder during an active incident. Tests
cover failed verification, a conflict during post cleanup and a write
that becomes visible on the second cancellation check.

Further tests replaced a new holder before incident cleanup and after a
write conflict. Both paths removed the replacement. A queue entry also
enabled post cleanup of a different holder. Save the admission time,
schema, job ID and origin of each holder in one JSON value for the post
step. Check the current holder on each read. Only retract the matching
new admission before activation. A later backfill cannot use that right.
Tests cover an uncertain write, a drained upgrade from schema 4 to 5,
and cancellation before the first read or during either verification.

Schemas 1 and 2 also allowed an earlier attempt to add its job ID to a
later holder. Check the run, attempt, repository and logical job before
reuse or backfill in every schema. Reject a missing admission time.
Do not create a timestamp during the read to prove the write.

Review found two more ways to lose the recorded ID in synthetic legacy
state. A nonempty array hid a conflicting singleton in schema 1 or when
the version was absent. A queue rewrite also dropped another caller's ID
when the first copy lacked it. Check all copies before merging them.
Tests now reject both conflicts without a write. Legacy singletons and
matching copies still migrate.

Follow-up tests exposed a second queue problem. In schemas 1 and 2,
attempt 1 could take the place of attempt 2 with or without a check ID.
In all five schemas a matching job ID could hide a different repository,
run or logical job. Check those fields and the attempt before a refresh.
Reject conflicting legacy copies even when neither has a numeric job ID.
Tests keep matching copies in order, protect a later attempt during
cancellation and allow a verified rerun to replace its own earlier entry.

All 83,903 saved state files still read the same, apart from the generated
update time. No queue had two copies of a holder ID. In 43 schema 1 files,
one ID was present in both the holder and the queue. Each pair had
the same attempt. No saved holder lacked its admission time. The conflicting
cases above come from tests.

## Decision and checks

The first queue write already uses a token with write access to this
repository. One fixed dispatch can request the normal central scan.
A consumer must never decide that another job has finished.
Keep the request inside the current poll. A failure leaves normal polling,
cancellation and the periodic scan in effect. The event supplies no inputs.
An accepted dispatch does not prove that a scan ran.

- The old action sent no request. New fixtures exercise three repositories
  on two runners. They check denied, missing, delayed and accepted replies.
  They also cover conflicts, deadlines, cancellation, cooldown, quarantine
  and the account block.
- A redirect can replay a POST. Refuse it and never retry the request.
- Give requested scans their own concurrency group. A pending run can
  replace another pending run in the same group even with cancellation off.
  A race test forces a conflict between two scans. Each holder transitions
  once and the queue stays intact.
- An assertion inside a simulated fetch was lost when the client retried
  the read. The tests now check the captured state after the operation.
  Requiring the central reaper reason failed on the previous wording.
  A review mutation also inserted a cross-repository read. The first
  mock swallowed the failure. The revised request log caught the extra
  read from both the acquire and the overlapping scans.
- Independent review found that a new token refresh during dispatch could
  cost a cancellation cleanup attempt. A 503 on the next read left a
  waiter queued. The fix uses only an unexpired cached token. Tests
  exercise both sides of the expiry boundary. The README now distinguishes
  the dispatch from operations that retry authentication failures.
- Promote the retry test rule to the validation skill. Add the request
  limits and authority boundary to the lifecycle reference. No schema,
  permission, cooldown, seat or runner change is needed.
  An old pin cannot send requests. Reverting the trigger leaves cron in place.

## Remaining assignment problem

A hosted queue can order requests before Windows assignment. It needs
cancellation and a current-head check both before dispatch and at claim.
An expiring claim would require a new state contract. An unclaimed job
must yield to the next waiter without enabling two owners. A late job
must reject the expired grant. The actual runner must still claim before
activation, return on that machine and respect quarantine and incidents.
A dedicated queue runner has the same handoff problem and adds capacity
and availability costs. Neither design can assume a seat is free just
because a worker was assigned.

Measure live demand and assignment delay before changing every caller.
Keep #53 open for this work. Keep #334 open because the request also
uses GitHub. It cannot guarantee recovery during a GitHub outage.
