# Session 158 — Retire the temporary Windows inspection

24 December 2026. Follow-up to #425.

## Problem

The temporary operator workflow reads sensitive host metadata. A short
certificate lifetime and manual dispatch guard do not justify keeping
that code available after the approved check. Host diagnostics and
changes belong with the runner administrator.

## Scope

- Remove the manual workflow, the hosted eligibility check and the
  inspection readers. Remove their certificate and dedicated tests.
- Reverse only the original inspection step and workflow registrations
  in CI and its policy test. Keep unrelated changes to both files.
- Replace the dispatch instructions with a standing maintenance and
  completion test for the administrator. Keep source and event evidence
  private. Leave runner settings, license handling and lock code alone.

## Evidence

- Before opening the PR, verify the hosted and Windows jobs reached a
  terminal state. Confirm that no run still needs the inspection code.
- The initial check found nine dedicated paths and active references
  in eight files on the protected branch. It refused retirement.
- Before removal, compare all dedicated paths against the inspected
  revision. Confirm the original two-file CI change still applies in
  reverse. After removal, reapply that change in memory and check both
  files against the current base. Check all nine deleted paths and search
  for remaining active references.
- Run workflow policy, documentation and release tests plus the full
  repository verifier. The PR records their results. The native CI gates
  continue to validate the protected revision on each platform.

Use a representative consumer job to verify the installed behavior
across maintenance. Keep the administrator's evidence private. No standing
exception or durable agent instruction is required.
