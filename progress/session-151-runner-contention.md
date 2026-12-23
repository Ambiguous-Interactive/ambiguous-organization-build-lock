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
  limits and authority boundary to the lifecycle reference. No schema, permission, cooldown, seat or runner change is needed.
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
