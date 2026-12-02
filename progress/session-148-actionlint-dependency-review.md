# Session 148: review open work and refresh actionlint dependencies

Date: 2026-12-02

Issues: #335, #255, #425.

## Baseline

- Central `main` at `ed03c41c310252ff95dfd08f01ee5904ea00a949`.
- The central repository had 16 open issues and zero open pull requests,
  including drafts. The worktree had no pending changes.
- Build lock CI run 46727875688 and enrollment audit run 46727875843 passed.
  Merge-policy audit run 46727875851 failed at its sanitized counts step.
- #255 reports a stale ruleset attestation for DxMessaging and a missing one
  for DxTerminal. Both live public ruleset responses omit `bypass_actors`.
  The audit fail-closed result is expected until the bypass evidence is
  available. Ask an owner to verify the evidence and publish the attestations.

## Priority

| Rank | Issues | Impact, next step, and Unity CI churn |
| --- | --- | --- |
| 1 | #51 | Shared credential scope. Remaining access changes need the owner. |
| 2 | #255 | Merge-policy evidence is incomplete. Obtain verified bypass actor data for two rulesets. No licensed workflow edits. |
| 3 | #113 | The latest report has 19 findings. Fix consumer workflows one repository at a time. Exception renewal needs owner review. |
| 4 | #379 | DoxReloaded queue entries can merge without Unity validation. Resolve required check ownership before adding paid queue runs. |
| 5 | #83, #29 | Cleanup safety and incident recovery. Collect portal evidence and use controlled licensed canaries. |
| 6 | #334 | A hosted scheduler failure can hide missing monitor delivery. Prove independent delivery or obtain an owner decision. |
| 7 | #425 | Unattributed runner hook timeout after clean lock release. Locate the administrator-owned source and a test runner. |
| 8 | #53 | Runner starvation before FIFO admission. Measure live two-runner load before changing admission. |
| 9 | #153, #229, #231, #249 | Restore trusted return on additional platforms after licensed canaries and exact SHA authorization. |
| 10 | #277, #278 | Historical cancellation and test failure. Retain the evidence gaps and collect data on recurrence. |
| 11 | #335 | Refresh the compatible linter dependency. No Unity CI churn. The YAML upgrade needs upstream support. |

## Dependency refresh and evidence

The latest actionlint release is v1.7.12. A scratch module with YAML v4.0.0
failed to compile: the parser error type is gone and `TypeError.Errors`
contains strings. Keep the isolated module on its compatible YAML release.

The isolated module can move doublestar from v4.10.4 to v4.10.7. Actionlint
calls its validator and matcher for path-based config. A scratch Go probe
called actionlint's config parser with a literal closing bracket inside a
character class. The old version rejected the pattern. The new version
accepted it and matched both intended paths while rejecting an unrelated path.
Actionlint also passed against the repository workflows.

The root Go module has no available update. The isolated module's goldmark
and x/net graph entries are unused by actionlint and need no new requirements.
Use a writable temporary GOPATH when the local default lacks its sumdb
directory. Keep checksum verification enabled.

The diff keeps dependency changes inside the isolated linter module. Review
checked the upgraded APIs, resolved graph, and checksum changes. No production
lock path or workflow changed. No durable knowledge edit is needed. #335
already tracks YAML compatibility and #255 already tracks attestation drift.
