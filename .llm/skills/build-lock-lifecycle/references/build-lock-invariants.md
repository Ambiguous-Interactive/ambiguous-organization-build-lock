<!-- summary: Safety invariants that every build-lock state transition must preserve. -->
# Build Lock Invariants

- State writes use compare-and-swap semantics; conflicts are retried from a
  newly validated snapshot.
- Admission never exceeds configured capacity and respects queued order.
- Every explicit acquire-loop delay, including normal polling, cooldown-aware
  polling, authentication grace, and CAS/verification retry, is capped by the
  remaining acquire deadline. Deadline cleanup still runs afterward so an exact
  queued identity is not abandoned.
- Holder and queue cleanup targets the caller's exact logical identity.
- A newer run attempt cannot be deleted by an older attempt.
- Schema versions newer than the client fail closed.
- Only the central reaper checks stale ownership. After a queue entry
  exists, a job blocked by a holder on its own runner may ask once for
  an earlier scan. Use only a cached, unexpired token. Never start or
  join a refresh for the request. Keep it inside one poll. Do not attach
  client data, follow redirects, retry dispatch or infer admission.
  Keep dispatch concurrency separate from scheduled scans. The delivery
  audit must continue to measure scheduled runs only.
- Central reaping evaluates and checkpoints capacity-critical ownership
  before routine queue cleanup. Save each proven holder change before the
  next lookup. Continue with the remaining original versions in the same scan.
  Missing or unrecognized run status cannot prove terminal ownership.
  Its status reads and CAS reconciliation use
  internal deadlines shorter than the outer workflow timeout; unverified
  identities remain unchanged, while a partial safe checkpoint fails visibly.
- Job-level stale proof requires a recorded numeric Actions job ID bound to the
  exact run attempt and physical runner, an explicitly recognized job status,
  and CAS verification that the ID survived admission or backfill. Never infer
  a job from runner/API clock windows or names; missing, malformed, ambiguous,
  mismatched, or concurrently dropped evidence retains an active run.
  Before selecting a job by runner, check the entire attempt list for
  stable counts, complete pages, unique job IDs and matching run metadata.
  Bind a caller only to the sole unfinished job on its runner. Require
  `in_progress` even when a queued job already names that runner.
  Another running job with a missing or ambiguous runner can hide a match.
  Require `job.check_run_id` and its exact check URL on that job in
  the caller's repository. Reject malformed or duplicate URLs.
  An input default permits an override. Pass the check ID directly
  from the step context in the public composites. Keep the Node.js
  step on the same revision with the GitHub.com `$/` reference.
  Reject direct calls to the inner step in every consumer workflow
  and action manifest in the audited snapshot. A checkout can skip,
  change paths or select another revision. Do not infer that an unused
  manifest in the snapshot is safe to ignore.
  Never compare a check ID to a job ID or use it to choose a job.
  Reject missing or malformed check IDs before requesting the job list.
  Leave the job ID and runner wait empty in that case.
  Keep run-level evidence for unbound entries. The reaper can
  still verify existing exact IDs without the original check context.
  Never reuse or clear a bound holder or same-attempt queue entry on
  acquire without proving the same job ID. Check again on cleanup retries
  and in the post step. Preserve queue advancement on reruns and explicit
  release from a fallback job. Check for an incident after backfill as
  well as after a new admission. Publish the incident even when
  a job binding prevents cleanup. Save the proposed admission time,
  schema, job ID and admission type before each opt-in holder write. Recheck
  run, attempt, job and holder evidence on every implicit cleanup read.
  Never invent a missing admission time or infer a holder from a queue
  entry. Keep an older holder during an incident.
  Check all legacy holder copies and queued duplicates before removing
  duplicates. Never discard a sibling's numeric job ID on a state rewrite.
- Invalid or contradictory cleanup diagnostics never veto exact ownership
  cleanup; degrade their evidence conservatively, preserve capacity as unsafe,
  and fail only after the cleanup attempt.
- Unconfirmed resource cleanup creates quarantine or an account-level block; it
  does not silently return capacity.
- Caller-local cleanup evidence and account-global incident evidence remain
  distinct. An unrelated active incident never rewrites the caller's cleanup
  report, while all new admission remains blocked until exact incident recovery.
- A final licensed-cleanup gate may be non-applicable only for exact
  `acquired=false`, with licensed work guarded by exact `acquired == 'true'`
  and acquisition failures allowed to propagate. Missing or invalid acquisition
  state remains fail-closed.
- Recovery requires the exact reservation or incident identity plus external
  evidence required by the public contract.
- Recovery diagnostics name the exact workflow path that accepts every
  instructed input, with a contract test binding emitted guidance to that
  workflow declaration.
- Recovery evidence may be published automatically only by a read-only path
  that proves the state it reports. Unprovable state never opens, edits, or
  closes a published alert, and publication never relaxes the exact identity
  and external proof that recovery requires.
- Pull-request admission remains bound to the event head while queued and
  immediately before licensed work.
- Diagnostics and outputs identify safe next actions without exposing secrets.
  Separate earlier same-runner cleanup from session events. Match the
  licensed admission across retries, even when a fallback job releases.
  Lock times alone cannot establish a license revocation cause.
  Keep history reads within the original time and request limits.
  Read from the confirmed release commit to exclude later activity.
  Reuse submitted state only at that commit and matching file blob.
  See `test/build-lock-cleanup-context.test.js`.

Use the current action tests and operational runbook for detailed schema and
result-code behavior; this file is an invariant map, not a duplicate contract.
