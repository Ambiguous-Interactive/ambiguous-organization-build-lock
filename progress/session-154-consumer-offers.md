# Session 154 — Review one consumer update at a time

23 December 2026. The release rollout needs manual review in each
consumer. Keep the existing daily schedule and the adoption decision
in #266. Keep release authorization separate.

## Reproduce the problem

The workflow only supported all enrolled repositories. Each new offer
requested auto-merge. Two consumer checks rejected the generated copy.
The DxTerminal copy check gave five findings. The IshoBoy text check
gave seven. The summary also counted a group of pin constants as one
line. DoxReloaded showed 19 in the report and 29 changed lines.

Rehearse with local Git remotes, a stub for the GitHub CLI and the eight
consumer snapshots from 21:01 UTC. Allow only the file transport. Use a
local release and authorization commit. Inject each error separately.

- Return a single repository from the list, then fail. The old loop
  returned success after just one offer.
- Fail the approval list after one older SHA. The old run offered
  a new policy snapshot under an older release label.
- Fail the workflow stage. The old DoxReloaded offer had four companion
  files and no workflow edits. The overall run returned success.

The loops read through process substitution. They lost the producer's
exit status. Bash also disables `errexit` inside a function used as an
`if` condition, even in its subshell. A successful later command hid
the failed stage.

## Changes and checks

- Require protected main and the current checkout before minting.
  Pass the same selector to the token scope and consumer loop.
  An exact registered name selects one consumer for manual merge.
  Leave existing offers alone. Keep daily behavior for explicit `all`.
- Read the complete approval list and available version tags. Require
  the latest approved lock release to have return approval too.
- Check each staging command. Compare the staged paths with the report
  and require a clean worktree before commit. Refuse linked parents.
  A test caught the rewrite editing another directory through a link.
- Name only actual updates in the offer. Count files, link to the run
  and retain companion and exception evidence. Use each consumer's
  review format. No generated text claims that checks have passed.
- Remove two obsolete qora-redux companion entries. The consumer removed
  both files in `f646dbbe9556ab13418e385481092e10b6a92465`. Keep all
  other enrollment and release approvals unchanged.
- The two partial producers now stop before any consumer clone. A
  failed stage makes the run fail with no offer for that consumer.
  The six other applicable repositories still get complete offers.
- Both all-repository and single-repository rehearsals produced seven
  offers across 26 files. Compare the exact authorized substitutions
  and file modes. Only the IshoBoy snapshot needs a JSON allowlist
  change. The eighth repository has no reference to move.
- A second all-repository pass created no duplicate. All eight single
  runs requested access to only the selected repository. None requested
  auto-merge. The DxTerminal and IshoBoy copy checks passed.
- A missing tag let a stale checkout select an older release. Require
  the recorded remote tag and the same approved commit. Missing and
  moved tags now stop before the first clone.
- Checking paths missed changes from line-ending conversion. Compare
  both Git blob IDs and the file mode for each staged change. With
  each consumer's Git blobs and attributes, all 26 files passed.
  Added text or a mode change failed in every applicable repository.
- Independent review reproduced a stale enrolled base, ambiguous
  branches, a cross-repository offer and a fork with the same branch
  name. Check the default branch, the recovered commit and tree, the
  offer URL, repository, App and base. Pass the expected commit with
  the auto-merge request. Reject contradictory rewrite counts before
  closing an offer. Fail if the warning summary cannot be written.
- A second review reproduced an existing branch with the right tree
  but extra commits. The three-dot PR diff also included an unrelated
  change. Require one parent at the exact checked default commit
  before reusing an otherwise identical update.
- Further tests accepted a nested release tag and a changed index or
  commit. A failed PR body write left a branch. A concurrent branch
  creation allowed an unintended fast-forward. Check each stable tag,
  verify the saved tree and parent, and prepare the body before push.
  Require the target ref to be absent at push. Record the exact ref
  and commit for recovery. Leave existing branches untouched.
- The old run offered moved tips and reported success after an invalid
  manual receipt. Check both remote commits before PR creation. Read
  back both IDs with the offer identity. Refuse an unconfirmed manual
  offer and keep the daily manual fallback. All 165 focused tests passed.
  The nine independent cases passed on Git 2.39.5 and 2.56.0.
- The 02:55 UTC sample covered 352 files across all eight consumers.
  Both modes produced seven matching updates in 26 files, including
  file modes. The 195 counted replacements included groups with ten
  extra literal lines. Repeating the runs produced no duplicate.
  Daily runs requested auto-merge seven times. Single runs requested
  none. Read-only checks of #455 and DxTerminal #607 matched both
  GraphQL commit IDs to REST.
- A later review reproduced a stale close after the default branch
  reverted adoption. Check each listed open PR again and compare both
  live commits before each close. Local cases changed the base after
  listing, between closes and after reading the PR. Stop closing offers
  for that repository on a change, duplicate row, partial result or failed
  read. A close can still race a later update. The maintainer can reopen
  the offer.
- In a local simulation of the daily run, a head mismatch kept the first
  repository's offer open. The workflow created an offer and requested
  auto-merge for the second repository, then failed the run. A missing
  release tag stopped a separate run before any clone.
- A request for PR 900 accepted a reply for PR 901. Check one complete
  reply with the exact number. A missing, ambiguous or failed reply now
  warns that auto-merge is unconfirmed. Keep the nonblocking policy in
  #266. A daily run can create an offer from a matching branch left by
  a failed manual run. The daily merge policy applies.
- When the base moved after PR 700 closed, the old summary lost the
  first close. Verify the same PR ID after closing. Log each confirmed
  number and update the summary before the next close. Warn and stop
  if the outcome is unclear. A closed or unreadable creation reply also
  produced a false open status. The daily run now marks the offer
  unconfirmed and skips auto-merge. A targeted run still fails.
- These are local results. Live delivery still needs an authorized
  release and the protected consumer checks. Promote the scope and
  error-handling rules to the workflow policy skill.
