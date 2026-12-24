# Plan

Open work only. Maintenance rules: [task-driven development](.llm/skills/task-driven-development/SKILL.md#plan-maintenance).

## Future work and blockers

- Credential scope (#51): the owner keeps both Apps installed org-wide. The
  remaining work is the org-secret repository scope and the permission probe.
- Enrollment drift (#113): address the reported DxAudio, DxMessaging, and
  DxTerminal workflow findings one consumer at a time. Eight expired
  unity-builder and unity-helpers exceptions await an owner re-review.
- Runner completion diagnostics (#425): verify the installed hooks and
  maintenance routine with the administrator. Confirm that an admitted
  job finishes across maintenance, a waiting job resumes and a blocked
  completion still fails with a bounded diagnostic. Keep evidence private.
- Seat attribution (#83, unity-helpers#1458): compare the next revocation
  with prior runner cleanup and the new job's own return and activation.
  Obtain Unity service evidence before changing license policy.
- Shared-seat capacity (#83): prove independent returnable identities and both
  return orders before deciding capacity or slot-aware state changes.
- Queue fairness (#53): verify early scans from an updated consumer and
  measure the time to reclaim a runner. Compare hosted admission against
  GitHub assignment before any change to seat grants or consumer workflows.
- Platform cleanup (#153, #229, #231, #249): collect native/container canary and
  macOS signing evidence; authorize the exact Darwin-capable release separately.
- Operational canaries (#29): obtain deliberate-failure and seven-day monitoring
  evidence before closing the rollout.
- Scheduler availability (#334): prove an independent delivery path or obtain
  an owner decision; recovered monitor runs alone do not close the issue.
- Consumer failure (#278): collect consumer test and retry evidence; recorded
  lock cleanup was clean.
- Cancellation attribution (#277): obtain actor evidence beyond run records.
- Linter compatibility (#335): the pinned linter still fails to build against
  YAML v4.0.0, which no longer exports `yaml.ParserError`. Move the dependency
  only after a linter release supports the newer API.
- Merge queue adoption (#379): DoxReloaded already runs the queue, so each
  entry runs the unlicensed gates only and a tree Unity never tested can merge.
  The fix needs a required-context decision first: `merge-queue.yml` and
  `build-deploy.yml` would both report `CI Success`. A licensed queue entry is
  a new paid path, so the owner decides it.
