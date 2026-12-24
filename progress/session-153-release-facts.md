# Session 153 — Keep the release record current

23 December 2026. The December rollout exposed a stale release record.
[Authorization #447](https://github.com/Ambiguous-Interactive/ambiguous-organization-build-lock/pull/447)
approved v1.18.3 at `5f9cab6878b0ada700e1913db566cc8447c88761`.
The tag and both standard allowlists agreed. The runbook and operator
facts still directed readers to v1.15.0.

## Cause and change

The authorization PR updated only the policy. The documentation test
accepted any authorized commit. Even the unchanged record passed that test
after eight more releases. The repin workflow itself resolves the newest
approved tag. Its target did not depend on the stale record.

Link the runbook to one release record. Use the highest stable version
on an approved lock commit. Require its standard return approval. Verify
the prior tag and record before writing. Advance the version and commit
in the same review as both allowlists. Keep Darwin approval separate.
Authorization still requires a protected merge.

## Checks

- The 35 former focused tests passed. Seven new checks failed before
  the fix. They cover the live record, changed files, missing or damaged
  facts, wrong tag or SHA, and a version downgrade.
- A competing Git ref and a prerelease tag also failed the offer test.
  Resolve the exact tag ref. Compare stable version components numerically.
  The updated 40 focused tests passed.
- Independent review found that the last lock approval can be untagged.
  A higher tag can point to an earlier entry. The existing approval
  paths also bypassed the record and return checks. Six regression cases
  failed. The script now checks the same facts before reporting success
  or making an offer. It rejects invalid version numbers on both paths.
- Another review exposed a higher tag on the same proposed commit.
  Tests also caught differences in version order with leading zeros
  and tags added after checkout. Refresh release tags, reject ambiguous
  numbers and check the proposed result against both the tag and commit.
  Both simulated offers matched the consumer resolver.
- An old checkout retained the previous tag after remote deletion.
  Requiring both exact remote refs stops a review from using a stale
  baseline. Disable pruning to preserve local tags.
- A review reproduced an authorization for the wrong commit on both
  entry points. Moving the proposed tag on the remote replaced the
  checkout's evidence. A new publication must match the workflow commit.
  A retry can run on a later commit. Compare any cached candidate with
  the refreshed tag. The major alias can still advance. A retry alone
  cannot prove the first publication if the tag moved before checkout.
- All 57 original focused and 131 related tests passed before this
  review. The added regression checks cover both tag moves, a wrong
  publishing commit, an annotated tag and later retries with a new
  tag and a moving alias.
- A local rehearsal against
  a bare copy of this repository used a synthetic release. It changed
  only the policy and facts, preserved Darwin approval and passed all 14
  documentation checks. In a full checkout the tests reject the original
  stale record. Shallow CI checks both approvals. Authorization uses
  a full checkout to establish the latest tag.
- A local retry replaced three branches that held other work. A failed
  PR request also removed a change pushed during creation. No live
  collision was found. Require an absent ref for creation and the exact
  pushed commit for cleanup. Check the remote before PR creation and
  again before requesting CI. Reuse a matching orphan without editing
  or deleting it. Compare the raw commit except for the two timestamps.
  The local tests use a bare remote. A branch can still move after
  a check. Review the PR head and its checks before approval.
- A retry from the unmerged offer reported that the release was
  already authorized. Uncommitted policy and facts files did the same.
  A stale checkout also recovered an offer and requested CI after
  `main` advanced. Limit the job to protected `main`. Check the exact
  policy and facts bytes against the base commit. Check that commit
  on the remote before authorization, push, PR creation and CI dispatch.
  Set the PR base to `main` explicitly.
- Nine local checks failed before the fix. All 61 focused tests then
  passed. The fixtures moved `main` during commit, push and PR creation.
  A checkout hook damaged a synthetic policy to exercise the second
  UTF-8 check without moving `main`.
- On 24 December, four retry tests created offers with matching tags
  but invalid history. An older commit and two side commits passed.
  One side commit had already merged. The fourth case put the previous
  release on a side branch. Check both commits in order on the
  first-parent path from the verified `main` commit. All nine targeted
  checks then passed, including detached retries and a repeat approval.
  All 35 stable `v1` tags in the local checkout followed that order on
  base `38ddb500a3`. This check cannot prove the original publishing SHA.
  The PR now asks the reviewer to compare it with the publishing run.
- Keep the existing operations guidance. Its requirement to synchronize
  live facts already covers this case. Keep the release-specific history
  rule in the runbook and regression tests.
