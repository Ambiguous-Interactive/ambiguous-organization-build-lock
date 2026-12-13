# Recognize the hosted review dispatcher

The Unity enrollment check counted a review job as licensed work after
[DxAudio #339](https://github.com/Ambiguous-Interactive/DxAudio/pull/339).
The pinned dispatcher used GitHub's hosted `ubuntu-slim` runner. The audit
at `997e553` knew only the latest and numbered Ubuntu labels.

## Evidence

- A new Go test reproduced the classification. On DxAudio `c6bcc3d` and
  `e888bad`, the audit counted 14 jobs. It reported `missing-licensed-steps`
  and `unsafe-hosted-unity-runner` for the review job.
- A local mirror served the same public dispatcher from
  `Ambiguous-Interactive/review-tools` at
  `cb3cba76bff7f523329efe92d06809bf6de050f9` to both versions of the audit.
  After the fix both revisions had 13 jobs and zero DxAudio findings.
  This first check covered DxAudio alone. The audit marked the missing
  repositories and refused to report a complete result.
- I then ran the audit on the same eight default-branch commits before
  and after the change. Both runs read all eight repositories and the
  same three pinned workflows. Findings fell from 37 to 23. The inventory
  went from 171 jobs to 164. The only differences were seven hosted
  review jobs and their two findings each.
- On DxAudio `34e3c37`, both licensed jobs and the cleanup job kept their
  classifications. The two review findings cleared. Both full commands
  still returned exit code 1 because the other 23 findings remain. See
  [the organization audit](https://github.com/Ambiguous-Interactive/ambiguous-organization-build-lock/issues/113).
- The focused enrollment tests, the 14 documentation tests and
  `bash .devcontainer/scripts/verify.sh` passed. This included normal
  and race tests for 14 Go packages. The Node suite passed 1,162 tests
  and skipped six.

## Review and decisions

The implementer added the hosted label and recorded the boundary in
[consumer enrollment](../docs/consumer-enrollment.md). An independent
reviewer found that the matcher normalized the new label and that a pinned
workflow could call a mutable action. A separate remediator required the
exact label and checked action pins.

A second reviewer found two more cases. The parser could read the last
`@` in a reference and skip Docker actions. The remediator added tests
for both runners. Fourteen cases failed before the change. All passed
with a single separator, a full commit SHA and a plain repository path.
Docker image actions still require review.

After fresh verification the second reviewer found no further issues in
the code, tests or guide. The reviewer also checked 72 independent cases.
The guide and regression tests own the policy. A second copy in agent
instructions would add another source to maintain.
