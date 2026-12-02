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

## Central pull request and merge

- #426 head `d39d39ab17d73d61ea8abcddd39697c77a30d096`.
- The full local verifier passed. Node reported 1,047 passes and six skips.
- Build lock CI run 46808396104 passed all three platform jobs. OpenAI review
  reported zero findings. CodeRabbit approved. No inline findings remained.
- #426 merged at `92694fb9fdfce5e613448ed995ec9d6b7afaecf2`. Build lock
  CI run 46808704233 passed all three jobs on the merge commit.

## Merge-policy audit remediation

- DxMessaging ruleset 17663217 now requires `Release Merge Guard` in addition
  to the three attested checks. The owner identified Bot-Auto-Commit as the
  bypass. PR DxMessaging#912 keeps the previously attested Integration
  3977200 grant and adds the missing context.
- The owner confirmed an empty bypass list for DxTerminal ruleset 28047556.
  PR DxTerminal#397 publishes that list with the live `Unity CI Success`
  required context.
- A scratch probe called the central parser, evidence resolver, and analyzer
  with the observed ruleset fields and the exact PR files. Both baselines
  failed closed for the reported reason. Both candidates were complete with
  zero findings. The live organization audit remains the post-merge gate.
- DxMessaging queued licensed jobs for the attestation-only change because
  it uses its own path filters. DxMessaging#913 tracks that gap.
- DxTerminal's original PR copy failed lint. The repository's copy linter
  passed on the revised title and body.
- On DxTerminal#397, OpenAI review flagged the repository name. The central
  registry and the actual ruleset identify the organization fork. The
  scratch probe passed with that name. The reply records this evidence and
  the review thread is resolved.

## Runner completion hook source search

- #425 remains open. DxMessaging#701 ties the completion timeout to the
  administrator-installed `post-job.ps1`, after all four cleanup gates.
- The accessible sibling repositories include runner bootstrap, host
  prerequisite, and audit scripts. They do not supply the installed
  watchdog source or installer. Some sibling Git trees required credentials.
  An authenticated code search found watchdog references in IshoBoy.
- IshoBoy#483 records access refusals in the same watchdog's pre-job path.
  Its stack names `DockerRunnerWatchdog.RunnerGate` and the
  `Global\DockerRunnerWatchdog.Maintenance` mutex. That does not establish
  the holder or cause of the DxMessaging completion timeout.
- DxTerminal post-merge job 143220659636 on ELI-MACHINE invoked the same
  pre-job and post-job paths and completed. It did not report a source
  identity or gate holder.
- Next evidence: the administrator-owned source and installed identity on
  the validation host. DxMessaging can validate the installed result.

## Consumer review scans

- DxMessaging#912 head `4701bf82f02d3767249cf34be82d5bb263b39c3f`.
  CodeRabbit reported its review limit in comment 7334765099. The review
  scan found no prior CodeRabbit findings. OpenAI review reported zero.
- DxTerminal#397 head `847d87d615b9c0e77bfed064db33696e3cd05b5c`.
  CodeRabbit reported its review limit in comment 7334788876. The review
  scan found no prior CodeRabbit findings. The only review finding was
  the repository-name thread, resolved with parser and registry evidence.
- DxTerminal's revised description passed PR Copy Lint run 46809157072.
  DxMessaging's `Release Merge Guard` reported success on its PR head.
- DxTerminal#397 passed Unity Tests run 46809002913, including
  `Unity CI Success`. It merged at
  `86124ecf7ac60f90ae94e5f44eaec0915d5e7cc5`. Git readback confirmed the
  attestation on `master`. Post-merge Unity run 46810896328 was queued.
- DxMessaging Unity Tests run 46808836904 passed runner registration
  preflight. Both licensed jobs were still queued. Unity runs in DxAudio
  and unity-helpers were also queued during the wait.
- DxTerminal post-merge Unity run 46810896328 and its aggregate passed.
  A new attempt of central audit run 46727875851 removed the DxTerminal
  finding. The remaining finding was the stale DxMessaging attestation.
  The audit still failed closed.

## Validation tool update

- #427 head `6b46a072cbd856e05bc8fd286326145a4a078228`.
- The available validation updates were Go 1.27.4, setup-node v7.2.0,
  Node 24.23.0, golangci-lint 2.15.0, GitHub CLI 2.106.0, and PowerShell
  7.7.0. The base moved to the current Go 1.27 Bookworm build. Four
  devcontainer Feature pins and their lock entries moved together.
- The existing pin test failed with the old config and passed with the new
  config. The full verifier passed with the new tools. Both fallback
  architectures' Go, Node, and GitHub CLI archives matched their hashes.
- Independent review found four available Feature updates and the newer base
  image. A separate remediator verified their manifests and updated the
  pins. The fresh independent review confirmed the fixes and found no new
  issue. Both image platforms are present in the published OCI index.
- CodeRabbit reported its review limit in comment 7335211164. The feedback
  scan found no threads or previous CodeRabbit findings. OpenAI review
  reported zero findings.
- PR Build lock CI run 46812016532 passed all platform jobs. Development
  container run 46812016549 passed both native image builds.
- #427 merged at `e3e4f7cc531ffa42aff80b8ce3c975df040c02d2`. Post-merge
  Build lock CI run 46812730151 and Development container run 46812729398
  passed every job.
- The release and registry checks are specific to this refresh. Existing
  pin and checksum rules cover the durable contract.

## Audit closeout

- DxMessaging#912 passed the all-modes and process-cold Unity jobs and the
  required aggregate in run 46808836904. It merged at
  `b09aeed7390ecafcf238dd30584150fca5302f0a`. Post-merge CI run 46818109362
  passed. The default-branch attestation includes `Release Merge Guard`.
- After both consumer merges, central run 46727875851, attempt 3, passed.
  The live audit closed #255 with zero findings across 28 required checks.
- The live rerun used the original audit revision. The audit implementation
  and policy inputs match current main. The Go toolchain changed separately
  and passed its hosted validation.
