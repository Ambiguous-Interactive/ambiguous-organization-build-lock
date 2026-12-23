# Plan

Open work only. Maintenance rules: [task-driven development](.llm/skills/task-driven-development/SKILL.md#plan-maintenance).

## Future work and blockers

- Credential scope (#51): the owner keeps both Apps installed org-wide. The
  remaining work is the org-secret repository scope and the permission probe.
- Enrollment drift (#113): address the reported DxAudio, DxMessaging, and
  DxTerminal workflow findings one consumer at a time. Eight expired
  unity-builder and unity-helpers exceptions await an owner re-review.
- Runner completion diagnostics (#425): inspect the installed watchdog on
  the approved Windows runners. Remove the temporary workflow after use.
  Test the administrator-owned timeout diagnostics in a consumer job.
- Seat attribution (#223): use Unity portal evidence to determine whether peer
  activation can invalidate an incumbent seat.
- Shared-seat capacity (#83): prove independent returnable identities and both
  return orders before deciding capacity or slot-aware state changes.
- Queue fairness (#53): measure stranded jobs after the reaper change. Test
  how to request an earlier scan when a new job waits on its own runner.
  Runner assignment before lock admission still needs a fair scheduling design.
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
