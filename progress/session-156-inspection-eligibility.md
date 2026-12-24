# Session 156 — Verify eligible Windows runners

23 December 2026. Follow-up to #425 and #452.

[Inspection on protected main](https://github.com/Ambiguous-Interactive/ambiguous-organization-build-lock/actions/runs/51448712099)
found a Windows registration outside the approved pair. The hosted
check stopped before comparing labels. GitHub skipped the Windows job.
The owner confirmed another Windows machine uses different labels.
The failed run cannot establish which machines could receive the job.
It gives no evidence about a maintenance task or a gate holder.

## Scope

The owner keeps registrations, group membership and labels fixed
through completion. Verify every member before emitting labels.
GitHub requires both the [group and every scheduling label](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/use-in-a-workflow).
It compares [labels without regard to case](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/apply-labels).
Use the existing filters. A named request must select only that host.
For a pool request every eligible host must be in the approved pair.
Never assume an offline or busy runner will stay that way. A preflight
alone cannot freeze the group. Keep the runtime host checks too.

## Checks

- The original two selection tests passed. A Windows member missing
  a required label then blocked the new synthetic fixture. It also
  blocked the hosted preflight simulation.
- Removing the blanket rejection allowed ambiguous labels. Reject
  non-ASCII labels and multiple platform labels. Check the exact
  spelling and platform of either approved name.
- Test all 16 subsets of the four remaining labels on another
  Windows host. Exercise all three target options. The hosted
  simulation rejects a shared `fast` match and emits no labels.
- A separate local check enumerated 196,608 combinations with two
  approved and two unrelated Windows members. It used a bit mask
  for each registration and included a busy offline member. The
  expected result matched all 27,104 selections and 169,504 refusals.
  This cannot establish the current live labels.
- Independent review exposed a second default group without a verified
  origin. The old check ignored it. Require an explicit origin on
  each matching group before choosing the one local default. Reject
  padded names. The new failure cases stop before any member lookup.
- The reader permissions, workflow, group, target labels and
  inspection script stay unchanged. The temporary procedure belongs
  in the operations runbook. No durable agent guidance needs to change.
