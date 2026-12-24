# Synthetic events only. Do not read any real task, service or event log.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot '../tools/workflows/inspect-watchdog.ps1')

$windows = @(Get-IncidentWindows)
if ($windows.Count -ne 10 -or $windows[0].start -ne [datetimeoffset]'2026-12-20T08:45:00Z' -or
    $windows[7].start -ne [datetimeoffset]'2026-11-01T07:45:00Z' -or
    $windows[7].end -ne [datetimeoffset]'2026-11-01T10:16:00Z' -or
    $windows[8].start -ne [datetimeoffset]'2026-11-28T09:45:00Z' -or
    $windows[9].end -ne [datetimeoffset]'2026-12-17T10:31:00Z') {
    throw 'Inspect only the ten incident windows, including both repeated hours.'
}

# Keep both entry points synthetic even if the implementation regresses.
function Get-WinEvent { throw 'Do not use the event cmdlet.' }
$script:deny = $false
$script:failAt = 0
$script:when = '2026-12-20T09:01:02.321Z'
function New-Event($Channel, $Provider, $When, $Fields, $Id = 1) {
    $row = [pscustomobject]@{
        LogName = $Channel
        ProviderName = $Provider
        TimeCreated = ([datetimeoffset]$When).LocalDateTime
        Id = $Id
        Properties = @($Fields | ForEach-Object { [pscustomobject]@{ Value = $_ } })
        Rendered = $false
        Disposed = 0
    }
    $row | Add-Member ScriptProperty Message { $this.Rendered = $true; throw 'private message' }
    $row | Add-Member ScriptMethod FormatDescription { $this.Rendered = $true; throw 'private description' }
    $row | Add-Member ScriptMethod Dispose { $this.Disposed++ }
    $row
}
$script:application = @(
    foreach ($time in '2026-11-01T08:00:00Z', '2026-11-01T09:00:00Z', '2026-12-17T10:30:59.999Z',
        '2026-12-17T10:31:00Z', '2026-11-01T07:44:59Z', '2026-12-21T09:00:00Z') {
        New-Event Application DockerRunnerWatchdog $time @('maintenance started', 'private ##[error]123')
    }
    New-Event Application DockerRunnerWatchdog $when @('gate sharing violation private')
    New-Event Application DockerRunnerWatchdogExtra $when @('gate timed out')
    New-Event Security DockerRunnerWatchdog $when @('gate timed out')
)
$script:system = @(
    New-Event System 'Service Control Manager' $when @('DockerRunnerWatchdog', 'running') 7036
    New-Event System 'Service Control Manager' $when @('Docker Runner Watchdog', 'private') 7031
    New-Event System 'Service Control Manager' $when @('other service', 'DockerRunnerWatchdog') 7036
    New-Event System 'Service Control Manager' $when @('DockerRunnerWatchdog extra', 'running') 7036
    New-Event System 'Service Control Manager' $when @('DockerRunnerWatchdog', 'running') 999
    New-Event System 'wrong provider' $when @('DockerRunnerWatchdog', 'private') 7034
)
$script:taskProvider = 'Microsoft-Windows-TaskScheduler'
$script:taskChannel = "$taskProvider/Operational"
$script:taskName = '\DockerRunnerWatchdog\UnityPlatformModules'
$script:taskReads = 0
function New-WatchdogTaskSelector {
    $script:selector = [pscustomobject]@{ Disposed = 0 }
    $script:selector | Add-Member ScriptMethod Dispose { $this.Disposed++ }
    $script:selector
}
function New-TaskEvent($Name, $Id = 100, $Time = $when, $Provider = $taskProvider, $Channel = $taskChannel) {
    $row = New-Event $Channel $Provider $Time @() $Id
    $row | Add-Member -Force ScriptProperty Properties { $this.Rendered = $true; throw 'private fields' }
    $row | Add-Member ScriptMethod ToXml { $this.Rendered = $true; throw 'private XML' }
    $row | Add-Member NoteProperty Names @($Name)
    $row | Add-Member ScriptMethod GetPropertyValues {
        param($Selector)
        if (![object]::ReferenceEquals($Selector, $script:selector) -or $Selector.Disposed) { throw 'Wrong selector.' }
        return ,$this.Names
    }
    $row
}
$script:task = @(
    New-TaskEvent $taskName 100 '2026-11-01T08:00:00Z'
    New-TaskEvent $taskName 102 '2026-11-01T09:00:00Z'
    New-TaskEvent $taskName 101
    New-TaskEvent $taskName '0100'
    New-TaskEvent $taskName 100 '2026-12-20T10:16:00Z'
    New-TaskEvent $taskName 100 $when "$taskProvider extra"
    New-TaskEvent $taskName 102 $when $taskProvider 'System'
    New-TaskEvent "$taskName extra"
    New-TaskEvent $taskName.ToLowerInvariant()
)
function Open-WatchdogEventReader([string]$Query) {
    Write-Warning 'private warning'
    Write-Information 'private info' -InformationAction Continue
    if ($script:deny) { throw 'private denial' }
    $script:query = [xml]$Query
    $items = $script:application
    if ($script:query.QueryList.Query.Path -ceq 'System') { $items = $script:system }
    if ($script:query.QueryList.Query.Path -ceq $taskChannel) {
        $script:taskReads++
        $items = $script:task
    }
    $script:reader = [pscustomobject]@{
        Items = @(foreach ($item in $items) { $item.PSObject.Copy() })
        Calls = 0
        FailAt = $script:failAt
        BatchSize = 64
        Disposed = 0
    }
    $script:reader | Add-Member ScriptMethod ReadEvent {
        $this.Calls++
        if ($this.Calls -eq $this.FailAt) { throw 'private read error' }
        if ($this.BatchSize -ne 1 -or $this.Calls -gt 513) { throw 'unbounded read' }
        if ($this.Calls -le $this.Items.Count) { return $this.Items[$this.Calls - 1] }
    }
    $script:reader | Add-Member ScriptMethod Dispose { $this.Disposed++ }
    $script:reader
}
function Assert-Disposed([int]$Reads, [int]$Returned) {
    if ($script:reader.Disposed -ne 1 -or $script:reader.Calls -ne $Reads) { throw 'Reader leak or extra read.' }
    for ($i = 0; $i -lt $script:reader.Items.Count; $i++) {
        $item = $script:reader.Items[$i]
        if ($item.Rendered -or $item.Disposed -ne [int]($i -lt $Returned)) { throw 'Rendered or leaked an event.' }
    }
}

# XPath 1.0 compares numbers. Substitute UTC milliseconds for the two
# exact Windows time literals. Evaluate the remaining selector unchanged.
function Assert-Selection($XPath, $Time, $Provider, $Id, $Service, $Expected, $Task = 'other') {
    $xml = [xml]@"
<Event><System><Provider Name="$Provider"/><EventID>$Id</EventID><TimeCreated SystemTime="$Time"/></System>
<EventData><Data Name="param1">$Service</Data><Data Name="param2">DockerRunnerWatchdog</Data>
<Data Name="TaskName">$Task</Data></EventData></Event>
"@
    if (($null -ne $xml.SelectSingleNode($XPath)) -ne $Expected) { throw 'Unexpected event query match.' }
}
function Assert-Query($Channel) {
    $selectors = $script:query.SelectNodes('/QueryList/Query/Select')
    if ($script:query.QueryList.Query.Path -cne $Channel -or $selectors.Count -ne $windows.Count) {
        throw 'Expected a single fixed channel and one selector per window.'
    }
    for ($i = 0; $i -lt $windows.Count; $i++) {
        $window = $windows[$i]
        $start = $window.start.ToUnixTimeMilliseconds()
        $end = $window.end.ToUnixTimeMilliseconds()
        $xpath = $selectors[$i].InnerText
        foreach ($bound in $window.start, $window.end) {
            $stamp = $bound.UtcDateTime.ToString('o', [Globalization.CultureInfo]::InvariantCulture)
            if (!$xpath.Contains("'$stamp'")) { throw 'Use the exact UTC time bounds.' }
            $xpath = $xpath.Replace("'$stamp'", [string]$bound.ToUnixTimeMilliseconds())
        }
        if ($selectors[$i].Path -cne $Channel) { throw 'Wrong selector path.' }
        if ($Channel -ceq $taskChannel) {
            Assert-Selection $xpath ($start - 1) $taskProvider 100 'other' $false $taskName
            Assert-Selection $xpath $start $taskProvider 100 'other' $true $taskName
            Assert-Selection $xpath ($end - 1) $taskProvider 102 'other' $true $taskName
            Assert-Selection $xpath $end $taskProvider 102 'other' $false $taskName
            Assert-Selection $xpath $start "$taskProvider extra" 100 'other' $false $taskName
            Assert-Selection $xpath $start $taskProvider 101 'other' $false $taskName
            Assert-Selection $xpath $start $taskProvider 100 $taskName $false "$taskName extra"
            continue
        }
        $provider = if ($Channel -eq 'System') { 'Service Control Manager' } else { 'DockerRunnerWatchdog' }
        Assert-Selection $xpath ($start - 1) $provider 7036 DockerRunnerWatchdog $false
        Assert-Selection $xpath $start $provider 7036 DockerRunnerWatchdog $true
        Assert-Selection $xpath ($end - 1) $provider 7036 DockerRunnerWatchdog $true
        Assert-Selection $xpath $end $provider 7036 DockerRunnerWatchdog $false
        Assert-Selection $xpath $start "$provider extra" 7036 DockerRunnerWatchdog $false
        if ($Channel -eq 'System') {
            foreach ($id in 7000, 7023, 7031, 7034, 7036) {
                Assert-Selection $xpath $start $provider $id 'Docker Runner Watchdog' $true
                Assert-Selection $xpath $start $provider $id DockerRunnerWatchdog $true
                Assert-Selection $xpath $start $provider $id 'other service' $false
            }
            Assert-Selection $xpath $start $provider 999 DockerRunnerWatchdog $false
        } else {
            Assert-Selection $xpath $start $provider 1 'unrelated' $true
        }
    }
}

$all = @(Get-ServiceHistory Application $windows *>&1)
if ($all.Count -ne 1 -or $all[0].status -cne 'observed' -or $all[0].events.Count -ne 4 -or
    $all[0].events[3].outcome -cne 'sharing' -or $all[0].events[0].utc -ceq $all[0].events[1].utc) {
    throw 'Check the exact application log and provider. Preserve both occurrences of 01:00.'
}
Assert-Disposed 10 9
Assert-Query Application
$all = @(Get-ServiceHistory System $windows *>&1)
if ($all.Count -ne 1 -or $all[0].status -cne 'observed' -or $all[0].events.Count -ne 2 -or
    $all[0].events[0].operation -cne 'service' -or $all[0].events[0].outcome -cne 'running' -or
    $all[0].events[1].outcome -cne 'failed') {
    throw 'Require the exact service field. Never render event messages.'
}
Assert-Disposed 7 6
Assert-Query System
$originalSystem = $script:system
$script:system = @(
    New-Event System 'Service Control Manager' $when @() 7036
    New-Event System 'Service Control Manager' $when @('DockerRunnerWatchdog', 'stopped') 7036
)
$sample = Get-ServiceHistory System $windows
if ($sample.status -cne 'partial' -or $sample.events.Count -ne 1 -or $sample.events[0].outcome -cne 'stopped') {
    throw 'A missing service field is not proof of complete history.'
}
Assert-Disposed 3 2
$script:system = $originalSystem

$original = $script:application
$script:application = @(foreach ($i in 1..514) {
    New-Event Application DockerRunnerWatchdog $when @('Runner gate timed out')
})
$script:application[512] | Add-Member -Force ScriptProperty LogName { $this.Rendered = $true; throw 'sentinel' }
$capped = Get-ServiceHistory Application $windows
if ($capped.status -cne 'partial' -or $capped.events.Count -ne 512) { throw 'Discard the sentinel row.' }
Assert-Disposed 513 513
$script:application[0] | Add-Member -Force ScriptProperty Properties { throw 'private payload error' }
$sample = Get-ServiceHistory Application $windows
if ($sample.status -cne 'partial' -or $sample.events.Count -ne 511) {
    throw 'A malformed event must count toward the read limit.'
}
Assert-Disposed 513 513

foreach ($fields in @(
    ,(@('gate acquired') + @('private') * 7 + 'denied')
    ,@('gate acquired', ('x' * 8193 + 'denied'))
    ,@('gate acquired', ('x' * 8193), 'denied')
    ,@('gate acquired timed', ('x' * 8193), 'out')
)) {
    $script:application = @(New-Event Application DockerRunnerWatchdog $when $fields)
    $sample = Get-ServiceHistory Application $windows
    if ($sample.status -cne 'partial' -or $sample.events.Count -ne 1 -or $sample.events[0].outcome -cne 'acquired') {
        throw 'Report truncation and do not combine labels across gaps.'
    }
    Assert-Disposed 2 1
}
$script:application = @(New-Event Application DockerRunnerWatchdog $when @())
$sample = Get-ServiceHistory Application $windows
if ($sample.status -cne 'partial' -or $sample.events.Count) { throw 'Missing payload must not imply coverage.' }
Assert-Disposed 2 1
$script:application = @(New-Event Application DockerRunnerWatchdog $when (@('x' * 8192) + @('private') * 6 + 'gate acquired'))
$sample = Get-ServiceHistory Application $windows
if ($sample.status -cne 'observed' -or $sample.events.Count -ne 1) { throw 'Accept an exact field limit.' }
Assert-Disposed 2 1
$script:application = @()
$sample = Get-ServiceHistory Application $windows
if ($sample.status -cne 'unavailable' -or $sample.events.Count) { throw 'Do not infer absence from empty history.' }
Assert-Disposed 1 0
$script:application = @(New-Event Application DockerRunnerWatchdog $when @('gate acquired'))
$script:failAt = 2
$sample = @(Get-ServiceHistory Application $windows *>&1)
if ($sample.Count -ne 1 -or $sample[0].status -cne 'partial' -or $sample[0].events.Count -ne 1) {
    throw 'Keep earlier rows but mark a failed read partial.'
}
Assert-Disposed 2 1
$script:failAt = 1
$sample = @(Get-ServiceHistory Application $windows *>&1)
if ($sample.Count -ne 1 -or $sample[0].status -cne 'unavailable' -or $sample[0].events.Count) {
    throw 'A failed first read cannot establish coverage.'
}
Assert-Disposed 1 0
$script:failAt = 0
$script:application = $original
$script:deny = $true
$denied = @(Get-ServiceHistory Application $windows *>&1)
if ($denied.Count -ne 1 -or $denied[0].status -cne 'unavailable' -or $denied[0].events.Count) {
    throw 'Do not infer absence from an event query failure.'
}

# Synthetic text and JSON records. No source field can supply a result label.
foreach ($pair in @(
    ,@('2026-12-20T09:01:02.321Z gate acquired private', 'gate', 'acquired')
    ,@('[2026-12-20 01:01:02.321 -08:00] [INF] maintenance deferred private', 'maintenance', 'deferred')
    ,@('2026-12-20T09:01:02.321+00:00 post-job System.UnauthorizedAccessException', 'completion', 'denied')
    ,@('2026-12-20T09:01:02.321Z maintenance gate held 0x80070020', 'gate', 'sharing')
    ,@('2026-12-20T09:01:02.321Z Waiting for runner to become idle', 'idle', 'waiting')
    ,@('2026-12-20T09:01:02.321Z maintenance mutex timed out', 'gate', 'timeout')
    ,@('{"time":"2026-12-20T09:01:02.321Z","operation":"prune","message":"started","account":"gate timeout"}', 'cleanup', 'started')
    ,@('{"@t":"2026-12-20T09:01:02.321Z","@mt":"Pre-job gate released","cmd":"private denied"}', 'gate', 'released')
    ,@('{"timestamp":"2026-12-20T09:01:02.321Z","message":"pre-job IOException"}', 'startup', 'io')
)) {
    $entry = Convert-WatchdogLine $pair[0] $windows
    if ($entry.Count -ne 3 -or $entry.utc -cne '2026-12-20T09:01:02.3210000Z' -or
        $entry.operation -cne $pair[1] -or $entry.outcome -cne $pair[2]) {
        throw 'Expected a UTC instant and two fixed labels.'
    }
}
foreach ($text in '2026-12-20T10:16:00Z gate acquired', '2026-12-20T09:00:00Z private mundane text',
    '2026-12-20T09:00:00Z investigate client aggregate',
    '2026-12-17T01:44:59-08:00 gate acquired') {
    if ($null -ne (Convert-WatchdogLine $text $windows)) { throw 'Unrelated record.' }
}
foreach ($bad in '2026-12-20T09:00:00 gate timed out', '2026-12-20T09:00:00Zextra maintenance started',
    'private 2026-12-20T09:00:00Z gate released', '2026-11-31T09:00:00Z gate released', '2026-12-20T09:00:00-00:00 gate',
    '{"time":"2026-12-20T09:00:00Z","time":"2026-12-20T09:00:00Z","event":"gate"}',
    '{"time":"2026-12-20T09:00:00Z","message":"private\r2026-12-21T09:00:00Z maintenance started"}',
    '{"time":"2026-12-20T09:00:00Z","operation":"private\u0000gate","status":"started"}',
    '{"time":"2026-12-20T09:00:00Z","@m":"private\u2028maintenance started"}',
    '{"message":"gate","account":"2026-12-20T09:00:00Z"}', '{"time":"2026-12-20T09:00:00Z","message":"gate"',
    ('2026-12-20T09:00:00Z gate timed out' + 'x' * 8192)) {
    $rejected = $false
    try { $null = Convert-WatchdogLine $bad $windows } catch { $rejected = $true }
    if (!$rejected) { throw 'Malformed or ambiguous records must signal incomplete coverage.' }
}

$root = [IO.Directory]::CreateTempSubdirectory('history-fixture-').FullName
try {
    $log = Join-Path $root 'service.log'
    $nl = [char]10
    $line = '2026-12-20T09:01:02Z Gate released private' + $nl
    [IO.File]::WriteAllText($log, $line + '2026-12-20T09:02:00Z maintenance started')
    $writer = [IO.File]::Open($log, 'Open', 'Write', 'ReadWrite, Delete')
    try {
        $live = Open-InspectionFile $log 2MB -LiveLog
        try {
            if ($live.CanWrite) { throw 'Never request write access to a live file.' }
            [IO.File]::Move($log, "$log.1")
        } finally { $live.Dispose() }
        [IO.File]::Move("$log.1", $log)
        $sample = Read-WatchdogTail $log $windows
        if ($sample.status -cne 'partial' -or $sample.events.Count -ne 1 -or $sample.events[0].outcome -cne 'released') {
            throw 'Ignore incomplete trailing records without blocking the writer.'
        }
    } finally { $writer.Dispose() }
    foreach ($separator in [char]13, [char]0, [char]11, [char]12, [char]0x85, [char]0x2028, [char]0x2029) {
        $split = '2026-12-20T09:00:00Z private' + $separator + '2026-12-21T09:00:00Z maintenance started'
        [IO.File]::WriteAllText($log, $split + $nl + $line)
        $sample = Read-WatchdogTail $log $windows
        if ($sample.status -cne 'partial' -or $sample.events.Count -ne 1 -or $sample.events[0].outcome -cne 'released') {
            throw 'Do not attribute the second record to the first timestamp.'
        }
    }
    $crlf = '2026-12-20T09:00:00Z maintenance started' + [char]13 + $nl
    [IO.File]::WriteAllText($log, $crlf + $crlf.Replace([string]$nl, [string][char]13 + $nl))
    $sample = Read-WatchdogTail $log $windows
    if ($sample.status -cne 'partial' -or $sample.events.Count -ne 1) { throw 'Remove only one CR before LF.' }
    [IO.File]::WriteAllText($log, ('x' * 2MB) + $line + 'private invalid' + $nl + $line)
    $sample = Read-WatchdogTail $log $windows
    if ($sample.status -cne 'partial' -or $sample.events.Count -ne 1) { throw 'Discard the cut record at the front.' }
    [IO.File]::WriteAllText($log, $line * 513)
    $sample = Read-WatchdogTail $log $windows
    if ($sample.status -cne 'partial' -or $sample.events.Count -ne 512) { throw 'Bound each file result.' }
    $expired = [pscustomobject]@{ Elapsed = [timespan]::FromSeconds(45) }
    $sample = Read-WatchdogTail $log $windows $expired
    if ($sample.status -cne 'partial' -or $sample.events.Count) { throw 'Stop parsing at the total budget.' }
    $link = Join-Path $root 'maintenance.log'
    $null = New-Item -ItemType HardLink -Path $link -Target $log
    $refused = $false
    try { $null = Read-WatchdogTail $link $windows } catch { $refused = $true }
    if (!$refused) { throw 'Do not follow a hard link into another file.' }
} finally {
    [IO.Directory]::Delete($root, $true)
}

$script:logs = [Collections.Generic.List[string]]::new()
$script:hashes = [Collections.Generic.List[string]]::new()
$script:disabled = $false
$script:available = $false
$script:maintenance = @{
    'maintenance-invoke' = @('Invoke-UnityHelpersMaintenance.ps1', 'b')
    'maintenance-module' = @('RunnerMaintenance.psm1', 'c')
    'maintenance-platform' = @('Ensure-UnityPlatformModules.ps1', 'd')
}
function Read-WatchdogTail($Path, $Windows, $Clock) {
    $script:logs.Add($Path)
    Write-Warning 'private warning'
    if (!$script:available -and $Path -cne 'C:\ProgramData\DockerRunnerWatchdog\logs\watchdog-20261220.log') { throw 'private missing' }
    $row = Convert-WatchdogLine '2026-12-20T09:01:02Z maintenance started private' $Windows
    @{ status = 'observed'; events = @($row) }
}
function Read-CompletionScript { throw 'private missing file' }
function Get-WatchdogBinaryHash($Path) {
    $script:hashes.Add($Path)
    if ($Path -ceq 'C:\ProgramData\DockerRunnerWatchdog\hooks\pre-job.ps1') { return 'a' * 64 }
    foreach ($file in $script:maintenance.Values) {
        if ($Path -ceq "C:\ProgramData\DockerRunnerWatchdog\maintenance\$($file[0])") { return $file[1] * 64 }
    }
    throw 'private missing binary'
}
function Get-ScheduledTask { $script:disabled = $true }
function Get-CimInstance { $script:disabled = $true }
function Get-CurrentRunnerClass { $script:disabled = $true }
$script:deny = $false
$runner = $env:RUNNER_NAME
try {
    $env:RUNNER_NAME = 'ELI-MACHINE'
    $all = @(Get-WatchdogReport *>&1)
    $null = Get-ServiceHistory Task $windows
} finally { $env:RUNNER_NAME = $runner }
if ($all.Count -ne 1 -or $all[0] -isnot [hashtable]) { throw 'A host stream escaped.' }
$report = $all[0]
if ($report.records.ContainsKey('task') -or $script:taskReads -or $script:hashes -match '\\maintenance\\') {
    throw 'Do not query the task or open maintenance files on ELI.'
}
if ($script:disabled -or $report.Count -ne 4 -or $report.hook -cne 'unavailable' -or $report.fingerprints.Count -ne 1 -or
    $report.fingerprints[0].id -cne 'startup' -or $report.records.application.events.Count -ne 4 -or
    $report.records.system.events.Count -ne 2 -or $report.records.files.events.Count -ne 1) {
    throw 'Limit the report to independently available timing, labels, hook and file evidence.'
}
if (($report | ConvertTo-Json -Depth 6 -Compress -WarningAction Stop) -match 'private|secret|account|##|cmd|123456|C:\\') {
    throw 'Raw host data escaped the allowlist.'
}
if (!$script:logs.Count -or $script:logs.Count -gt 1200 -or $script:hashes.Count -gt 24) { throw 'Bound all paths.' }
foreach ($file in $script:logs) {
    if ($file -cnotmatch '\AC:\\ProgramData\\DockerRunnerWatchdog\\(?:logs?\\)?(?:watchdog|DockerRunnerWatchdog|maintenance|service|events|watchdog-service)(?:-?2026(?:11|12)\d\d|-2026-(?:11|12)-\d\d)?\.(log|jsonl|ndjson)(?:\.1)?\z') {
        throw 'Read only fixed watchdog log names.'
    }
}
$script:available = $true
$script:logs.Clear()
$stopped = Get-WatchdogLogs $windows $expired
if ($script:logs.Count -or $stopped.status -cne 'unavailable') { throw 'Stop opening logs at the total budget.' }
$files = Get-WatchdogLogs $windows
if ($script:logs.Count -ne 12 -or $files.events.Count -ne 12 -or $files.status -cne 'partial') {
    throw 'Limit all log reads together. Never claim full coverage.'
}
$first = 'C:\ProgramData\DockerRunnerWatchdog\watchdog.jsonl'
if ($script:logs[0] -cne $first -or @(Get-WatchdogLogPaths $windows | Where-Object { $_ -ceq $first }).Count -ne 1) {
    throw 'Check the fixed root JSON log first and only once.'
}
$script:hashes.Clear()
try {
    $env:RUNNER_NAME = 'DAD-MACHINE'
    $all = @(Get-WatchdogReport *>&1)
    if ($all.Count -ne 1 -or $script:disabled -or $all[0].fingerprints.Count -ne 4 -or $script:hashes.Count -ne 22) {
        throw 'Check only the three additional maintenance files on DAD.'
    }
    foreach ($id in $script:maintenance.Keys) {
        $expected = $script:maintenance[$id][1] * 64
        $found = @($all[0].fingerprints | Where-Object { $_.id -ceq $id -and $_.sha256 -ceq $expected })
        if ($found.Count -ne 1) { throw 'Missing maintenance fingerprint.' }
    }
    if ($script:taskReads -ne 1 -or $all[0].records.Count -ne 4 -or
        ($all[0] | ConvertTo-Json -Depth 6 -Compress -WarningAction Stop) -match 'private|account|TaskName|UnityPlatformModules|C:\\') {
        throw 'Keep only the fixed task timing and file labels.'
    }
    $history = $all[0].records.task
    if ($history.Count -ne 2 -or $history.status -cne 'observed' -or $history.events.Count -ne 2 -or
        $history.events[0].utc -cne '2026-11-01T08:00:00.0000000Z' -or $history.events[0].outcome -cne 'started' -or
        $history.events[1].utc -cne '2026-11-01T09:00:00.0000000Z' -or $history.events[1].outcome -cne 'finished') {
        throw 'Verify task name, channel, provider, IDs and the UTC window again after reading.'
    }
    foreach ($row in $history.events) {
        if ($row.Count -ne 3 -or $row.operation -cne 'maintenance') { throw 'Unexpected task fields.' }
    }
    Assert-Query $taskChannel
    Assert-Disposed 10 9
    if ($script:selector.Disposed -ne 1) { throw 'Dispose the task selector.' }
    $script:task = @(New-TaskEvent @($taskName, 'private'))
    $sample = Get-ServiceHistory Task $windows
    if ($sample.status -cne 'partial' -or $sample.events.Count) { throw 'Refuse ambiguous task names.' }
    Assert-Disposed 2 1
    $script:task = @(New-TaskEvent $taskName) * 514
    $sample = Get-ServiceHistory Task $windows
    if ($sample.status -cne 'partial' -or $sample.events.Count -ne 512) { throw 'Bound the task sample.' }
    Assert-Disposed 513 513
    $script:deny = $true
    $denied = @(Get-ServiceHistory Task $windows *>&1)
    if ($denied.Count -ne 1 -or $denied[0].status -cne 'unavailable' -or $denied[0].events.Count) {
        throw 'Denied task history cannot establish coverage.'
    }
} finally { $env:RUNNER_NAME = $runner }
