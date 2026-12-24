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
  documentation checks. In a full checkout the tests rejected the original
  stale record. Shallow CI checked both approvals. Authorization uses
  a full checkout to establish the latest tag.
- A local retry replaced three branches that held other work. A failed
  PR request also removed a change pushed during creation. No live
  collision was found. Require an absent ref for creation.
  Check the remote before PR creation and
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
- Review of #455 found a ready PR after `main` changed during creation.
  The script stopped before CI but left the offer ready. A local
  simulation reproduced this. The first repair created a draft, checked
  it and marked it ready. It passed 29 checks. Independent review then
  reproduced a change during that last request. Three uncertain reads
  left the offer ready. Remove automatic promotion. Only a reviewer
  marks the verified draft ready. Merging remains the approval.
- A lost receipt and an empty listing removed an accepted draft's branch.
  Use one writer request. Check the HTTP result and PR identity privately.
  An intermediate fix limited cleanup to verified 401 or 403 refusals.
  It checked for an empty PR list and the exact branch commit.
- In local tests a moved tag and a deleted tag still started CI.
  Malformed or foreign history also changed the decision. Check both
  tag objects again. Require one matching writer and PR identity for
  any existing offer or decline. Leave verified open offers untouched.
- Four more tests exposed mode, filter and index changes. Verify the
  commit parent, both file modes, exact bytes and changed paths on
  new and existing offers. All four then passed. These tests use a
  local remote and a simulated API. Refs can still move after a check.
- Ten linked checkouts changed disposable copies outside the working
  tree. Check the `docs` directory and both single-link files before
  discovery and after checkout. Write only through the checked handles.
  All ten copies stayed unchanged in the repeat tests.
- Four local tests still started CI after another stable tag changed.
  New aliases on either selected commit can change the consumer target.
  Compare every stable tag object with the full checkout. All 19 focused
  cases then passed, including empty and failed reads. Changes to `v1`
  and prereleases still passed the offer checks.
- Review of #455 supersedes the #244 cleanup rule in
  [session 078](session-078-release-train-repair.md). That rule removed
  unused branches after creation failed. A new draft can use the same
  commit between the last PR check and deletion. The lease cannot detect
  this. Tests recorded deletion attempts after 401 and 403 with stale
  empty listings. Remove all automatic branch deletion.
- Before intervention, check the logged branch and full commit, the
  owner and any draft or prior decision. Retry only a matching offer.
  A separate local receive hook recorded one branch creation per case
  across failure and retry for 401, 403, 422 and 500. No deletion occurred.
  Each retry reused the commit and obtained a simulated draft and CI
  request. The failure logs omitted raw responses.
- Stable tags on a tree or an annotated blob passed the old check.
  Reject non-commit tags before filtering approvals. A duplicate Darwin
  field and a rounded schema version also changed unrelated policy data.
  Check for a lossless rewrite. Compact and formatted policy, custom
  whitespace and an annotated commit all passed the local controls.
- Review of #455 found that shallow CI skipped the newest approved tag
  check. A local depth-one PR checkout accepted a stale v1.18.2 record
  with and without tags. Fetch the tags only in `Validate lock action
  files`. Keep the checkout shallow to avoid the `lock-state` history.
  Require a Git checkout and stable tags for that job's JavaScript tests.
  All 16 local controls passed. A tagged shallow checkout rejected stale
  facts and accepted a current annotated release. A full checkout with
  no tags failed. Outside validation, a source archive or a shallow
  checkout without stable tags reports one named skip. The devcontainer
  smoke test still checks both approvals.
- A further #455 review found a gap in the recovery instructions.
  A branch without a PR can block a retry after `main` advances.
  The script compares the offer's parent. Keep that check and the
  ban on automatic deletion. Document how the owner can approve one
  exact removal after checking the failed run, branch and PR history.
  Keep other writers idle and preserve a recovery ref. Recheck the
  newest publication on a fresh run. Recovery grants no approval.
- Three local tests used a disposable Git remote. A simulated 403 left
  the offer intact. After an empty commit on `main`, retries with
  a discovered or explicit version stopped before PR creation or CI.
  A wrong expected SHA blocked removal. After saving the commit and
  removing the confirmed orphan, a fresh retry created one two-file
  draft on the new base.
  It requested CI once. The saved commit remained available.
  A prior decline prevented another offer. A newer stable release
  received its own branch and left the old branch intact.
- The enrollment guide promised an open PR and retries until merge.
  Local checks confirmed that a refusal can leave only a branch.
  Discovery skips older releases. A decline stops automatic offers.
  Document the draft, both files, the protected merge and recovery
  when a change to `main` prevents reuse.
- The release check stopped at the first approved tag. In a local
  replay, 16 of 34 cases passed incorrectly across full and shallow
  checkouts. The consumer resolver selected `v1.019.0` on an older
  approval while the test accepted `v1.18.3`. Eight focused checks
  failed. Check every stable tag target and every approved version.
  Require return approval for the selected commit.
- Git 2.56.0 followed a nested tag to a commit. Git 2.39.5 stopped
  at the inner tag. Four checks failed on 2.56.0. Require the direct
  target and the resolved object to identify the same commit.
  All 19 focused checks passed on both versions. A single annotated
  commit still produced a draft.
- A failed `mktemp` or draft write left an offer branch before the
  run logged its full ref and commit. Four checks failed. Prepare
  the draft before the first push. Log the intended ref and SHA,
  then confirm only an acknowledged push. All five local checks passed,
  including a lost response, a matching retry and a stale parent.
- Keep the existing operations guidance. Its requirement to synchronize
  live facts already covers this case. Keep the release-specific history
  rule in the runbook and regression tests.
