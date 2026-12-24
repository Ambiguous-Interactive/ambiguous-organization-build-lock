# Session 157 — Check watchdog service timing

24 December 2026. Follow-up to #425 and #454.

## Problem

The [original workflow](https://github.com/Ambiguous-Interactive/ambiguous-organization-build-lock/pull/454)
checks runner eligibility before the read-only inspection. A task
inventory cannot establish which operations overlapped a job. A
completion failure can occur after the lock release. A timeout
alone cannot identify a gate holder or the file operation
that failed.

## Scope

The owner approved a private check of the watchdog service and
maintenance records. Compare operation and error categories during
the incident windows with the affected jobs and successful controls.
A matching time can support further investigation. Without direct
evidence, leave the cause open.

Keep the same protected manual workflow, registration freeze, host
checks, recipient and one-day retention. Omit task inventories, commands
and account queries. Limit event queries to the named providers, service
and one maintenance task on DAD.
Check fixed log paths without directory enumeration. Read only regular
files. Permit active writers and rotation on logs. Keep only UTC times,
fixed labels, file fingerprints and the previously approved sanitized
hook summary. Never act on a finding or change the host.

## Evidence

- The original 22 watchdog tests passed. A new time test rejected the
  old eight-window default. A second fixture showed missing operation
  and exception types in the hook summary.
- The service fixtures cover both occurrences of 01:00 in November.
  They check exact providers, service fields, UTC bounds, incomplete
  access, controls outside the windows and private event streams.
- File tests cover JSON and text, cut records, missing offsets, long
  lines, hard links, a concurrent writer and rotation. Check the row,
  file and time budgets separately. A synthetic keyword test rejected
  an unrelated word ending in "gate".
- These tests use synthetic records. They do not establish that a
  provider is installed or any incident history is still available.
  The diagnostic changes no public action, permission or lock state.
  Keep the time-limited procedure in the operator runbook. No change
  to durable agent guidance is needed.

## Independent review and remediation

The reviewer identified four defects. A separate remediator reproduced
them with synthetic fixtures and checked the command implementation in
PowerShell 7.6.0. Three focused tests failed before the fixes.

- Embedded control characters could attach a second record to the
  first timestamp. Remove one CR before LF. Reject remaining controls
  and line separators, including escapes in recognized JSON fields.
- Truncated event fields could appear complete or join fragments across
  a missing field. Mark incomplete data partial. Classify a contiguous
  prefix and keep field boundaries. A missing service field also gave
  false coverage in a separate failing test.
- The event cmdlet enumerates metadata, formats descriptions, tolerates
  query errors and checks its limit after reading. Use a strict native
  query per channel, with one selector per window. Test each selector
  on synthetic XML. Count reads and disposals, including the sentinel.
  Verify access denial, empty data and a failure after a successful read.
- A bare `--` can turn apparent parameters into literal values. Refuse
  the summary for ambiguous markers. Check argument boundaries before
  retaining flags. Preserve ordinary long options and quoted text rules.
- A further review found no query for the approved maintenance task
  and no checks for its three files. The file limit could also exclude
  `watchdog.jsonl`. Separate fixtures failed for each omission.
  Check that root log first. On DAD only, hash the fixed files and
  check task start and finish events in the same UTC windows.
  Select only the named `TaskName` field. Keep a separate status.
  A synthetic string ID passed a numeric comparison. Require an exact
  integer ID. The revised tests check both hosts, the event limit,
  field access, selector disposal and the order of log reads.
- Two review fixtures failed separately. A retry loop lost its summary
  on an attached decrement. A colon-bound parameter lost its name.
  Keep the decrement attached to a plain counter at the start of
  a simple expression.
  Keep only the fixed cmdlet parameter and hide its bound value.
  Bare markers, split dashes and ambiguous values still yield only
  the digest and a fixed status.
- Nested commands lost outer flags or exposed inner flags after a
  group. Restore the outer command at the matching delimiter. A
  closing brace in an argument cannot start a new command.
  Separate fixtures exposed fixed variable names in colon-bound
  data and rejected spaces after the colon. Hide one simple value
  even for unknown commands and parameters. Accept spaces and tabs.
  Refuse comments, continuations and incomplete bindings.
- A script block argument let a literal `catch` and exception type
  appear as a handler. An unknown command also exposed `while` after
  a hashtable. Keep the control header with its matching group.
  Synthetic checks now distinguish argument data from nested handlers,
  conditional branches and `do` loops. A follow-up fixture lost
  `if` and `try` on the right of a simple variable assignment.
  Recognize both after a checked `=`. Keep command arguments private.

No test reads a Windows log. Query and disposal tests use a replacement
reader. Only an approved inspection can establish actual record access.
