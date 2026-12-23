# Session 150 — Identify the installed completion hook

23 December 2026. Related to #425.

## What we know

[One consumer job](https://github.com/Ambiguous-Interactive/unity-helpers/actions/runs/50596505331/job/156121805246)
completed license return and lock release before the runner called its
completion hook. The hook failed after 60.57 seconds. The message did
not identify a gate holder. Other incidents include mutex access errors.
Those incidents cannot establish the cause of this timeout.

The organization lock cannot release a Windows gate. No watchdog installer
or source is present in this repository. The owner authorized read-only
inspection on two machines, including an encrypted, sanitized script copy.
No installation, service change, deliberate outage or lock repair is in scope.

## Safety checks

- An unfiltered copy failed the fixture with a simulated secret. The
  report now includes only fixed terms, aliases and structural tokens.
- Review found that the PowerShell parser opens modules named in input.
  A file trace reproduced that read. The replacement scans bounded text.
  A second trace showed no module read. No script is imported or run.
- A hard link exposed a different file in the first fixture. The Windows
  helper now checks the exact opened file and link count. Tests cover
  linked ancestors, hard links, valid files and size limits.
- Review also found lost quotation, a vacuous host test, and a missing
  digest on unsupported input. Each has a regression test.
- A third matching runner and a simulated API outage exposed values in
  preflight diagnostics. Preflight now rejects unexpected matches before
  publication. It suppresses shared retry messages. Only fixed labels
  reach the second job.
- PR review found that a repository runner could share the approved
  labels. Both dispatch and preflight now require the same organization
  group. Tests reject unexpected, inherited and ambiguous groups.
  Check the exact main ref before checkout and inventory access.
  A second review reproduced a contradictory inventory count. Require
  one complete page per list with unique IDs and an exact count.
- A synthetic PIN matched a timeout value in the first vocabulary.
  The scanner now hides numeric values and quoted data. The fixtures
  check collisions with known commands and arguments. Further tests
  cover a filename in an assignment and a member name in a message.
- A change to the labels can change assignment after preflight.
  Check the registered name and host before checkout and before inspection.
  Moving both runners to a workflow-only group would remove them from
  ordinary Unity work. No administrator change is authorized.
- Review found a race between path validation and open. Open from the
  verified Windows drive root with
  [OBJ_DONT_REPARSE](https://learn.microsoft.com/en-us/windows/win32/api/ntdef/ns-ntdef-_object_attributes).
  The Windows fixture checks that the open itself rejects a junction.
- An escaped separator made an argument appear to start a command.
  An unsupported escape now leaves only the script digest.
- Local fixtures encrypt and recover synthetic evidence. They also check
  refusal of an unapproved key and a pre-existing output file.

## Follow-up

Compare the private fingerprints and the sanitized invocation on both
machines. Preserve the failure exit code. Verify future timeout evidence
on a consumer job. Remove the temporary inspection workflow after use.
Keep the administration procedure in the operations runbook.
