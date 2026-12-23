# Session 152 — Separate earlier runner cleanup from peer activity

23 December 2026. Related to [unity-helpers #1458](https://github.com/Ambiguous-Interactive/unity-helpers/issues/1458)
and #83.

## What the records show

[The selected job](https://github.com/Ambiguous-Interactive/unity-helpers/actions/runs/47690051250/job/146210336619)
reported a revoked license at startup on 6 December. A job on the other
runner held the second lock. Its return step started at 19:26:55 UTC,
about 11 minutes after the failure. That return step did not overlap the
failure. This evidence cannot identify who revoked the entitlement.

An earlier job on the same machine ended its return step at 19:15:05.
The lock recorded confirmed cleanup at 19:15:06.835. The next job acquired
at 19:15:35.567. These lock timestamps differ by 28,732 milliseconds.

The [preparation script](https://github.com/Ambiguous-Interactive/unity-helpers/blob/8e8116a710a53a53e9d4489ccd43cdf0fe282a79/scripts/unity/run-ci-tests.ps1#L5627-L5655)
also attempts a local return before activation.
[The controller](https://github.com/Ambiguous-Interactive/unity-helpers/blob/8e8116a710a53a53e9d4489ccd43cdf0fe282a79/scripts/unity/run_ci_modes.py#L388-L410)
prepares one shared session. Four workers starting does not prove four
activations. Public timings cannot show whether the initial return worked
or when Unity processed either request.

## Tests and limits

- The first timeline runtime in `b5e7b0facd` and the former release
  omitted earlier cleanup. A replay with zero snapshots also reported
  success. Both regressions failed before the change.
- Reuse the two earlier snapshots already read for clock skew. Require
  a valid lifecycle record and the exact licensed admission. A fallback
  release can run on another machine. Reject gaps, changed admissions,
  malformed identity, ambiguous ownership and invalid times.
- Replay the existing history for 36 handoffs on the same machine.
  Each involved the same two projects in that order within one minute.
  The action found 31 matching reports and left five unknown. It returned
  no wrong run or interval. The incident retained one overlapping event
  and separately reported the earlier 28,732 millisecond gap.
- At least five successful starts in this sample followed the earlier
  return step by 33 seconds or less. Timing alone cannot establish cause.
  Keep the current seat limit, cooldown and cleanup policy. Use the next
  revocation and licensing service evidence to test the cause.
- Keep the evidence fields in the release manifest and runbook. They
  change no verdict or admission.

## Independent review

- Added tests that failed for conflicting reservation copies, different
  admissions, an unverified runner and padded holder suffixes. Match the
  licensed holder read by cleanup. Permit a later job ID only if it was
  absent. Never replace or drop a known ID.
- Reject a reservation observed before its creation. Skip earlier evidence
  if extra nested fields prevent a comparison. Keep the peer events.
- All 83 focused tests and 686 adjacent tests passed after the fixes.
  The replay still matched 31 handoffs and left the other five unknown.
- A second review found overlapping owners and a reservation that came
  back after admission. Require one continuous set of matching copies
  before admission. Reject conflicting intervals on the same runner.
  The new cases failed before the fix. Then 99 focused tests and 702
  adjacent tests passed. The same replay counts held.

## Scope of the recurrence check

From 6 December at 19:15 UTC through 23 December at 14:38 UTC, the lock
history identified 695 admitted Unity Helpers `unity-tests` jobs on
the two Windows runners. GitHub reported 539 successes, 92 failures
and 64 cancellations. The 156 unsuccessful jobs had no explicit license
revocation annotation. Of those, 153 had readable job logs. None showed
an explicit revocation there. This includes the original job, whose
evidence was in an editor artifact. Expired artifacts and missing runner
logs prevent a complete count. Do not infer that no other revocation
occurred. The observation covers these admissions only.

The editor artifact review covered 76 of the 92 failed jobs. Match
the Unity version, run and upload time inside the job or within ten
seconds of its end. Verify the archive SHA-256 before reading. Scan
only `mode-controller.log` entries in memory. None of 477 entries in
361 archives contained the reported revocation message. The original
job has no retained archive. Some archives include earlier attempts.
The entries are evidence sources, not independent incidents. No editor
logs or license data are part of this record.

## History cost and coverage

The two earlier reads can miss a short cooldown when other jobs update
the queue. Reading a third earlier commit on every replay added 3,899
requests in a local trial. Instead, verify the release response against
the submitted Git blob and path. Require its exact commit once in the
listing. Reuse the submitted bytes at that commit only. If this saves a
session read, try one older commit when evidence is still missing.
Keep the same deadline. Do not refresh credentials or retry this read.

Use first-parent history for the lock file through
`a6bb85bc5dbdce0c4adc0b8185ad2661470105f5` on 23 December at 19:38 UTC.
Include five hours of history before 22 November at 00:00 UTC.
Replay the 14,999 commits in order. Track each admission and its previous
holder on that runner. Match each removal to a cleanup reservation.
Use Git's actual object IDs and committed bytes to simulate successful
write responses. Return up to 100 commits per listing at each release.
Compare results with and without a write response.

- Of 6,372 admissions, 6,371 ended. Exclude the 17 without confirmed
  cleanup from the replay. Of 6,354 sessions, 5,644 had an eligible
  earlier cleanup. Require a different holder, a confirmed cooldown
  within five minutes and expiry by admission.
- The action matched 5,454 of these, up from 4,804. It gave no wrong
  run, attempt, time or interval. All peer events and statuses matched.
  Of the 190 unknowns, 180 needed an older commit. Ten had partial
  history. Three of those ten had state timestamps that went backwards.
- Simulated requests fell from 41,219 to 35,785. No session used more.
  This experiment assumes GitHub returns a verifiable write response
  and lists that commit. It does not measure live latency or API savings.
- Tests first failed on missed history, retries, late responses and
  invalid commit metadata. All 121 focused tests passed after the fixes.
  Check the UTF-8 blob against `git hash-object`. Preserve the original
  reads on an unverified write. Prevent an optional failure from changing
  the session events or their status.
- Promote the evidence and read limits to the lifecycle invariants.
  Keep the measured counts here. They depend on workload and retention.

## Review of the wider replay

Separate reviewers reproduced an early cooldown removal, an owner change
and backdated history. Each could give an incorrect earlier report.
Require a consistent source holder when seen. Check the commit order
before using the selected snapshots as earlier evidence. Do not infer a
cleanup when a cooldown disappears before expiry.

Clock skew also let a missed session opening look empty. The optional
read could then see an in-session peer. Mark this coverage partial
from the baseline reads. Leave this status independent of the optional
read. Reject unreadable snapshots as gaps and keep legacy single-holder
history. Tests also reproduced a release summary error after a successful
write. Validate scalar evidence and render the admission time and reason
as plain text in the summary.

All 146 focused tests passed after independent remediation. The original
36 handoffs and the wider replay retained the counts above.

A further review found that a missing admission time looked like no
session. Cover the initial read, a conflict and an ambiguous write.
Keep the release outcome and show unavailable history without a commit
lookup. All 155 focused tests passed after this fix.

## PR review of incomplete history

An invalid opening date and a readable later commit gave `status=ok`.
The earlier report was absent, but the status ignored the order check.
Require valid times and the original order for all selected commits.
Keep readable observations in a partial replay. A failed optional read
outside that replay still leaves session coverage unchanged.

Tests also reproduced a branch name in place of a commit ID and a date
with extra text in an event. Require distinct full commit IDs. Accept
UTC snapshot times with seconds or milliseconds. Fall back to the
commit time only when a legacy snapshot omits the time. A separate
sample of 100 recent GitHub commit records had distinct full IDs
and UTC times. None of these simulated errors proves a past incident.

In the replay, three sessions had state times that went backwards
by 75, 75 and 94 milliseconds. Commit times were in order. Two
new tests reproduced a complete status for this gap. Mark the session
partial when the state time goes back after the window opens.
Keep the observed peer events. The rerun matched the same handoffs
and skipped two optional reads. The counts above include this change.

A timestamp with extra text also reached the admission and four event
fields. Tests now require UTC times in each field when present. An
invalid admission needs no history lookup. A malformed event leaves
a gap. All 83,903 distinct state files in the history through the
commit above retained the same snapshot fields and values.

## End the window at release

Another runner can write after release and before the first history
request. For each confirmed release above, simulate a listing that
also includes the next commit. In 31 cases the next commit was within
two seconds by author time. It changed the events in 25 replays.
One empty replay gained activity. This test cannot show when a live
action sent its request.

Use the verified release commit as the [start of the listing](https://docs.github.com/en/rest/commits/commits#list-commits).
Require that commit once at the head. Test a missing, displaced or
duplicate commit. The updated simulation kept all 31 event lists
and read counts unchanged. Queries to GitHub for those 31 commit IDs
returned the same 253 rows as local history. No query returned the
next commit. With no verified response, keep the branch lookup and
check its end manually before attributing a failure.

## Check event order and repeated jobs

Independent review reproduced an invented peer return. Using author
dates to group snapshots had moved a peer before its admission.
Use dates for the read budget. Replay the selected commits in listing
order, oldest first. Skip an optional earlier read if its author time
contradicts the next commit. Require state timestamps on schemas 4
and 5. A verified release must show the admission observed during
cleanup or report partial coverage.

A holder ID can return on a later attempt. Count each appearance
after an absence in the selected session snapshots. Of 10,466 peer
admissions in the replay, 17 reused an ID after removal across 14
sessions. Each had a new attempt and admission time. The original
report missed all 17. It showed nine returns without a matching
admission. The new report included all 10,466 and no unmatched return.

Discarding a snapshot with a later peer time lost 702 historical
snapshots. Keep the observations and mark the session partial for
conflicting clocks in its window. Do not infer earlier cleanup from
a conflict in the buffer. An expiry can lie in the future. All
83,903 snapshot comparisons passed after this change.

A second review reproduced a hidden peer one millisecond before
the recorded start. A later snapshot showed the correct admission.
It could not recover the missing peer. When the release commit is
verified, report partial coverage if the same admission also appears
before its own start. Unrelated earlier clock conflicts and optional
reads keep the session status unchanged.
