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
The owner also approved the schedule check. No installation, service
change, deliberate outage or lock repair is in scope.

## Maintenance timing

A sample of 2,131 DAD jobs across six consumers covered 24 November
through 23 December at 14:38 UTC. Three jobs ran across 01:00 Pacific
on Sunday. All three had a 60-second completion gate timeout. Five jobs
later in that hour passed the hook. Two ELI jobs crossed the same weekly
boundary and passed. The owner confirmed custom maintenance on both hosts.

This identifies a timing pattern. It does not identify the gate owner.
Compare the scheduled task history with both successful and failed jobs.
A missing event cannot exclude maintenance inside the service itself.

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
  A later review found that a new label could admit a third host.
  The first fixture accepted a third member with only a Linux label.
  Reject incomplete data, duplicate names and every unexpected Windows
  member. A Linux job reported the same default group. Requiring an empty
  group outside the pair would reject a verified Linux host that cannot
  match the Windows labels. The owner confirmed a registration, group
  and label freeze. Require that confirmation before checkout and check
  the platform and labels on every member. Reject any other Windows
  label. Only the operator can maintain this freeze.
- Review found a race between path validation and open. Open from the
  verified Windows drive root with
  [OBJ_DONT_REPARSE](https://learn.microsoft.com/en-us/windows/win32/api/ntdef/ns-ntdef-_object_attributes).
  The Windows fixture checks that the open itself rejects a junction.
- An escaped separator made an argument appear to start a command.
  An unsupported escape now leaves only the script digest.
- A hash inside a bare word and two Unicode quotation marks hid an exit
  path. Those inputs now yield a digest only. Tests retain the exit path
  for ordinary comments and quoted hash signs. Review also reproduced a
  hidden exit in an expandable string and a false exit after `--%`.
  Refuse ambiguous subexpressions and unquoted stop-parsing markers.
- Bare argument text after an equals sign produced a false mutex match.
  Accept assignments only to plain variables at a statement boundary.
  A command option that looks like an assignment yields a digest only.
  A comma at the end of a line can continue a command argument.
  Reject that ambiguous continuation before interpreting the next line.
- The runbook omitted the certificate expiry and the account lookup
  failure case. Check the documented expiry against the public certificate
  and verify that the code pins its digest. Test expired keys.
- A synthetic task warning exposed a name. Suppress lookup streams and
  return only typed data. Prefer direct references before schedule matches
  so the read limit cannot hide a watchdog behind unrelated timers.
  Tests use synthetic tasks, service responses and events only.
- The first time filter missed a 00:30 task that repeated at 01:00.
  It included expired and future tasks. Check actual incident windows,
  include the repeated hour on 1 November and mark unsupported schedules
  as partial. An event is still needed to establish execution.
- A task in a Microsoft folder can still name Docker maintenance.
  Use the folder exclusion only for time matches. Test the explicit
  match, the generic task and disabled tasks in the same folder.
- A busy task could use the event limit before local date filtering.
  Apply all ten incident windows in the scheduler log query.
  Check task, event type and time again before keeping a timestamp.
- [PowerShell converts each time bound to text](https://github.com/PowerShell/PowerShell/blob/v7.4.0/src/Microsoft.PowerShell.Commands.Diagnostics/GetEventCommand.cs#L1278-L1350)
  before it parses the value and converts it to UTC. A bare date lost its
  zone in a Pacific test. The query used 16:45 UTC instead of 08:45 UTC.
  Pass UTC text with an explicit zone. Keep the exact end in the query
  and exclude it in the final check. Subtracting one tick could lose
  matching events when the query rounded down.
- A dot-relative invocation lost the executable and verb. Test it in
  command and data positions. Two built-in service accounts also have
  spaced names. Classify those names with their compact forms.
- Local fixtures encrypt and recover synthetic evidence. They also check
  refusal of an unapproved key and a pre-existing output file.

## Follow-up

Compare the private fingerprints and the sanitized invocation on both
machines. Preserve the failure exit code. Verify future timeout evidence
on a consumer job. Remove the temporary inspection workflow after use.
Keep the administration procedure in the operations runbook.
