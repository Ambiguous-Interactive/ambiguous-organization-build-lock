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
- Local fixtures encrypt and recover synthetic evidence. They also check
  refusal of an unapproved key and a pre-existing output file.

## Follow-up

Compare the private fingerprints and the sanitized invocation on both
machines. Preserve the failure exit code. Verify future timeout evidence
on a consumer job. Remove the temporary inspection workflow after use.
Keep the administration procedure in the operations runbook.
