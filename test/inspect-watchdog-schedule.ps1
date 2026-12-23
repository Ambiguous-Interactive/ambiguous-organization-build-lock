# Synthetic schedule data only. Do not read tasks or logs on this runner.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot '../tools/workflows/inspect-watchdog.ps1')
function New-SampleTask($Name, $Start, $Days, $ArgsText = 'private command', $Folder = '\', $Class = 'Weekly') {
    [pscustomobject]@{
        TaskName = $Name
        TaskPath = $Folder
        State = 'Ready'
        Settings = [pscustomobject]@{ Enabled = $true }
        Principal = [pscustomobject]@{ UserId = 'private user' }
        Triggers = @([pscustomobject]@{
            CimClass = [pscustomobject]@{ CimClassName = "MSFT_Task$($Class)Trigger" }
            DaysOfWeek = [uint16]$Days
            Enabled = $true
            StartBoundary = $Start
            EndBoundary = $null
            Repetition = [pscustomobject]@{ Interval = $null; Duration = $null }
        })
        Actions = @([pscustomobject]@{ Execute = 'C:\private\pwsh.exe'; Arguments = $ArgsText })
    }
}
$boundary = '2026-12-20T09:00:00Z'
$watchdog = New-SampleTask 'private maintenance' '2026-12-20T18:30:00Z' 2 '--secret 123456 DockerRunnerWatchdog'
$sunday = New-SampleTask 'private Sunday' $boundary 9
$daily = New-SampleTask 'private daily' '2026-12-20T10:15:00Z' 0 'secret' '\' 'Daily'
$script:inputTasks = @(
    $watchdog
    $sunday
    $daily
    New-SampleTask 'private weekday' $boundary 2
    New-SampleTask 'private afternoon' '2026-12-20T22:00:00Z' 1
    New-SampleTask 'private windows' $boundary 1 'secret' '\Microsoft\Windows\'
    New-SampleTask 'private invalid' '2026-12-20T09:00:00Z secret' 1
)
$script:reads = @()
$script:queries = @()
function Get-ScheduledTask { $script:inputTasks }
function Get-ScheduledTaskInfo($InputObject) {
    $script:reads += $InputObject.TaskName
    if ($InputObject.TaskName -eq 'private daily') { throw 'private task unavailable' }
    [pscustomobject]@{
        LastRunTime = [datetime]'2026-12-20T09:00:00Z'
        NextRunTime = [datetime]'2026-12-27T09:00:00Z'
        LastTaskResult = 0
    }
}
$script:history = @()
function Convert-WinEventTime($Value) {
    # Get-WinEvent converts each bound to text, parses it in local time,
    # then writes the UTC result to the query with millisecond precision.
    $utc = [datetime]::Parse($Value.ToString(), [Globalization.CultureInfo]::CurrentCulture).ToUniversalTime()
    $ticks = $utc.Ticks - ($utc.Ticks % [timespan]::TicksPerMillisecond)
    return [datetime]::new($ticks, [DateTimeKind]::Utc)
}

function Get-WinEvent([hashtable[]]$FilterHashtable, $MaxEvents) {
    $script:queries += ,$FilterHashtable
    if ($MaxEvents -ne 129) { throw 'Wrong event budget.' }
    $taskName = $FilterHashtable[0].TaskName
    if ($script:history.Count) {
        $bounds = foreach ($selector in $FilterHashtable) {
            @{
                StartTime = Convert-WinEventTime $selector.StartTime
                EndTime = Convert-WinEventTime $selector.EndTime
            }
        }
        # Match any selector before applying the per-task row limit.
        $sent = 0
        foreach ($instant in $script:history) {
            if (!$bounds.Where({ $instant -ge $_.StartTime -and $instant -le $_.EndTime }, 'First').Count) {
                continue
            }
            [pscustomobject]@{
                ProviderName = 'Microsoft-Windows-TaskScheduler'
                Id = 100
                TimeCreated = $instant.ToLocalTime()
                Properties = @([pscustomobject]@{ Value = $taskName })
            }
            if (++$sent -eq $MaxEvents) { return }
        }
        return
    }
    foreach ($id in 100, 102, 999) {
        [pscustomobject]@{
            ProviderName = 'Microsoft-Windows-TaskScheduler'
            Id = $id
            TimeCreated = [datetime]'2026-12-20T09:03:04Z'
            Properties = @([pscustomobject]@{ Value = $taskName })
            Message = 'private-log'
        }
    }
    [pscustomobject]@{
        ProviderName = 'Microsoft-Windows-TaskScheduler'
        Id = 100
        TimeCreated = [datetime]'2026-12-20T09:40:00Z'
        Properties = @([pscustomobject]@{ Value = 'private other task' })
    }
    [pscustomobject]@{
        ProviderName = 'Microsoft-Windows-TaskScheduler'
        Id = 100
        TimeCreated = [datetime]'2026-12-23T09:00:00Z'
        Properties = @([pscustomobject]@{ Value = $taskName })
    }
}
$report = Get-MaintenanceReport
$json = $report | ConvertTo-Json -Compress -Depth 6
if ($json -match 'private|123456|secret|command|##|\\Microsoft|powershell\.exe') { throw 'Sensitive task data escaped.' }
if ($report.items.Count -ne 3 -or $script:reads.Count -ne 3 -or $script:queries.Count -ne 3) {
    throw 'Unexpected task scope.'
}
if (($script:reads -join ',') -cne 'private maintenance,private Sunday,private daily') { throw 'Read a different task.' }
$sundays = '2026-11-01', '2026-11-08', '2026-11-15', '2026-11-22', '2026-11-29',
    '2026-12-06', '2026-12-13', '2026-12-20'
$otherDates = '2026-11-28', '2026-12-17'
foreach ($selectors in $script:queries) {
    $remaining = @($sundays + $otherDates)
    foreach ($query in $selectors) {
        if ($query.LogName -cne 'Microsoft-Windows-TaskScheduler/Operational' -or
            $query.ProviderName -cne 'Microsoft-Windows-TaskScheduler' -or
            ($query.Id -join ',') -cne '100,102' -or
            $query.TaskName -cne $selectors[0].TaskName -or
            $query.TaskName -cnotin '\private maintenance', '\private Sunday', '\private daily' -or
            $query.StartTime -isnot [string] -or $query.EndTime -isnot [string]) { throw 'Wrong task history scope.' }
        $date = $query.StartTime.Substring(0, 10)
        if ($date -notin $remaining) { throw 'Unexpected or repeated query date.' }
        $remaining = $remaining.Where({ $_ -ne $date })
        $first, $until = if ($date -in $otherDates) { '09:45', '10:31' }
            elseif ($date -eq '2026-11-01') { '07:45', '10:16' }
            else { '08:45', '10:16' }
        if ($query.StartTime -cne "$($date)T$($first):00.0000000Z" -or
            $query.EndTime -cne "$($date)T$($until):00.0000000Z") {
            throw 'Incorrect UTC limits on a task history query.'
        }
    }
    if ($remaining.Count) { throw 'Skipped an incident date.' }
}
if ($report.items[0].match -cne 'watchdog' -or $report.items[1].match -cne 'schedule' -or
    $report.items[0].id -cnotmatch '\A[0-9a-f]{64}\z' -or
    $report.items[0].id -ceq $report.items[1].id -or
    $report.items[0].result -cne 'success' -or $report.items[2].result -cne 'unknown' -or
    $report.items[0].events.Count -ne 2 -or $json -match '09:40:00') { throw 'Unexpected task evidence.' }

# A busy Wednesday must not crowd out either 01:00 hour on November 1.
# Keep the last tick of the window but reject its exclusive end.
$script:inputTasks = @($sunday)
$script:queries = @()
$wanted = @(
    '2026-12-20T10:15:59.9999999Z',
    '2026-12-20T09:51:00Z', '2026-12-20T09:07:00Z', '2026-12-20T09:00:00Z',
    '2026-12-17T10:15:00Z', '2026-11-28T10:15:00Z', '2026-11-01T09:00:00Z', '2026-11-01T08:00:00Z'
) | ForEach-Object { ([datetimeoffset]$_).UtcDateTime }
$end = ([datetimeoffset]'2026-12-20T10:16:00Z').UtcDateTime
$script:history = @(([datetimeoffset]'2026-12-23T09:00:00Z').UtcDateTime) * 130 + @($end) + $wanted
$originalZone = $env:TZ
try {
    if ($IsLinux) {
        $env:TZ = 'America/Los_Angeles'
        [TimeZoneInfo]::ClearCachedData()
        if ($end.ToLocalTime().Hour -ne 2) { throw 'Expected Pacific time in the event fixture.' }
    }
    $report = Get-MaintenanceReport
} finally {
    if ($IsLinux) {
        $env:TZ = $originalZone
        [TimeZoneInfo]::ClearCachedData()
    }
}
$expected = $wanted | ForEach-Object { "100 $($_.ToString('o'))" }
if ($script:queries.Count -ne 1 -or $report.items[0].history -cne 'observed' -or
    ($report.items[0].events -join ',') -cne ($expected -join ',')) { throw 'Incorrect incident times or limits.' }

$script:history = @($wanted[0]) * 100 + @($wanted[-1]) * 30
$report = Get-MaintenanceReport
if ($report.items[0].events.Count -ne 129 -or $report.items[0].history -cne 'partial') {
    throw 'The task history limit must apply across all incident windows.'
}
$script:history = @()

# Only the enabled, explicitly named maintenance task qualifies in this folder.
$script:inputTasks = @(
    New-SampleTask 'Docker Prune' '2026-12-20T22:00:00Z' 1 'secret' '\Microsoft\Windows\Docker\'
    New-SampleTask 'private windows' $boundary 1 'secret' '\Microsoft\Windows\Docker\'
    New-SampleTask 'Runner Cleanup' $boundary 1 'secret' '\Microsoft\Windows\Docker\'
    New-SampleTask 'Docker Restart' $boundary 1 'secret' '\Microsoft\Windows\Docker\'
)
$script:inputTasks[2].State = 'Disabled'
$script:inputTasks[3].Settings.Enabled = $false
$script:reads = @()
$script:queries = @()
$report = Get-MaintenanceReport
if ($report.status -cne 'observed' -or $report.items.Count -ne 1 -or
    $report.items[0].match -cne 'runner-maintenance' -or $script:reads.Count -ne 1 -or
    $script:queries.Count -ne 1 -or $script:queries[0][0].TaskName -cne '\Microsoft\Windows\Docker\Docker Prune' -or
    ($report | ConvertTo-Json -Compress -Depth 6) -match 'private|secret|command|Microsoft|Docker Prune') {
    throw 'Incorrect maintenance scope or privacy in a Microsoft task folder.'
}

function Get-ScheduledTask { throw 'private access error' }
if ((Get-MaintenanceReport).status -cne 'unavailable') { throw 'An inaccessible inventory is unknown.' }

# A failure, noisy module or untrusted task name must not expand the query.
function Get-ScheduledTask {
    Write-Warning 'private warning'
    Write-Information 'private information' -InformationAction Continue
    $script:inputTasks
}
$script:inputTasks = @(
    New-SampleTask 'DockerRunnerWatchdog' '2026-07-03T12:30:00Z' 2
    New-SampleTask 'private [wildcard]*' $boundary 1
    New-SampleTask 'private disabled' $boundary 1
    New-SampleTask 'private disabled task' $boundary 1
    New-SampleTask 'private injection' '2019-04-01T01:30:00-08:00' 1
    New-SampleTask "private x' or TaskName='x" $boundary 1
)
$script:inputTasks[2].Triggers[0].Enabled = $false
$script:inputTasks[3].State = 'Disabled'
$script:reads = @()
$script:queries = @()
$all = @(Get-MaintenanceReport *>&1)
if ($all.Count -ne 1 -or $all[0] -isnot [hashtable]) { throw 'A scheduler stream escaped.' }
$report = $all[0]
if ($script:queries.Count -ne 2 -or $script:reads.Count -ne 4 -or
    $report.items[1].history -cne 'unavailable' -or $report.items[3].history -cne 'unavailable') {
    throw 'Unsafe or disabled task read.'
}
if ($report.items[2].clocks[0].pacific -cne '01:30') { throw 'Incorrect time conversion.' }
if ($report.items[0].action -cne 'powershell' -or $report.items[0].principal -cne 'custom') { throw 'Unknown task owner class.' }
$script:inputTasks = @(1..20 | ForEach-Object { New-SampleTask "private $_" $boundary 1 })
$script:reads = @()
$script:queries = @()
$report = Get-MaintenanceReport
if ($report.items.Count -ne 12 -or $report.status -cne 'partial' -or $script:reads.Count -ne 12) {
    throw 'The task report exceeded its read limit.'
}

$script:inputTasks += @(
    New-SampleTask 'DockerRunnerWatchdog' $boundary 1
    New-SampleTask 'Docker Prune' '2026-12-20T22:00:00Z' 1
)
$script:inputTasks[-2].State = 'Disabled'
$script:inputTasks[-2].Principal.UserId = 'NT AUTHORITY\SYSTEM'
$script:inputTasks[-1].Principal.UserId = 'SYSTEM'
$script:reads = @()
$report = Get-MaintenanceReport
if ($report.status -cne 'partial' -or $report.items.Count -ne 12 -or $script:reads.Count -ne 12 -or
    $report.items[0].match -cne 'watchdog' -or $report.items[0].active -ne $false -or
    $report.items[1].match -cne 'runner-maintenance' -or $report.items[1].active -ne $true -or
    $report.items[0].principal -cne 'system' -or $report.items[1].principal -cne 'system') {
    throw 'The report must prefer watchdog and runner details over a time match.'
}

# A task with a literal offset can cross the date boundary. Sunday in
# the configured zone can be Saturday in Pacific time.
$script:inputTasks = @(
    New-SampleTask 'private wrong day' '2020-01-01T00:00:00-09:00' 2
    New-SampleTask 'private right day' '2020-01-01T23:00:00-10:00' 64
    New-SampleTask 'private Saturday' '2020-01-01T23:00:00-10:00' 1
    New-SampleTask 'private late' '2020-01-01T02:16:00-08:00' 1
)
$script:reads = @()
$report = Get-MaintenanceReport
if ($report.items.Count -ne 1 -or $script:reads[0] -cne 'private right day' -or
    $report.items[0].clocks[0].pacific -cne '01:00') { throw 'Incorrect Pacific day.' }

# Use the first matching start on the most recent incident Sunday.
$weekly = New-SampleTask 'private weekly' '2026-12-20T00:30:00-08:00' 1
$weekly.Triggers[0].Repetition.Interval = 'PT30M'
$weekly.Triggers[0].Repetition.Duration = 'PT2H'
$timed = New-SampleTask 'private timed' '2026-10-01T09:00:00Z' 0 'secret' '\' 'Time'
$timed.Triggers[0].Repetition = [pscustomobject]@{ Interval = 'PT24H' }
$script:inputTasks = @($weekly, $timed)
$script:reads = @()
$script:queries = @()
$report = Get-MaintenanceReport
if ($report.status -cne 'observed' -or $report.items.Count -ne 2 -or
    $script:reads.Count -ne 2 -or $script:queries.Count -ne 2 -or
    $report.items[0].clocks[0].pattern -cne 'weekly' -or $report.items[1].clocks[0].pattern -cne 'time' -or
    $report.items[0].clocks[0].pacific -cne '01:00' -or $report.items[1].clocks[0].pacific -cne '01:00') {
    throw 'Missed a repeating task in the incident window.'
}

$script:inputTasks = @(
    New-SampleTask 'private future' '2026-12-27T09:00:00Z' 1
    New-SampleTask 'private expired' '2025-01-01T09:00:00Z' 1
    New-SampleTask 'private no Sunday' '2026-12-21T09:00:00Z' 1
    New-SampleTask 'private early' '2026-12-20T08:44:59Z' 1
    New-SampleTask 'private lead' '2026-12-20T08:45:00Z' 1
    New-SampleTask 'private fall back' '2026-11-01T08:30:00Z' 1
    New-SampleTask 'private one time' '2026-12-21T09:00:00Z' 0 'secret' '\' 'Time'
)
$script:inputTasks[1].Triggers[0].EndBoundary = '2026-10-31T09:00:00Z'
$script:inputTasks[5].Triggers[0].EndBoundary = '2026-11-01T08:31:00Z'
$script:reads = @()
$script:queries = @()
$report = Get-MaintenanceReport
if ($report.status -cne 'observed' -or $report.items.Count -ne 2 -or
    ($script:reads -join ',') -cne 'private lead,private fall back' -or $script:queries.Count -ne 2 -or
    $report.items[1].clocks[0].pacific -cne '01:30') { throw 'Incorrect incident boundaries.' }

$weekly.Triggers[0].Repetition.Duration = 'PT10M'
$timed.Triggers[0].Repetition = [pscustomobject]@{ Interval = 'PT24H'; Duration = 'P2D' }
$script:inputTasks = @($weekly, $timed)
$script:reads = @()
$script:queries = @()
$report = Get-MaintenanceReport
if ($report.status -cne 'observed' -or $report.items.Count -or $script:reads.Count -or $script:queries.Count) {
    throw 'Read a task outside its repetition duration.'
}
$weekly.Triggers[0].Repetition.Duration = 'PT2H'
$weekly.Triggers[0].EndBoundary = '2026-12-20T09:00:00Z'
$timed.Triggers[0].Enabled = $false
$report = Get-MaintenanceReport
if ($report.status -cne 'observed' -or $report.items.Count -or $script:reads.Count -or $script:queries.Count) {
    throw 'Read a disabled task or a repetition at the end boundary.'
}

# A local schedule uses the offset for the incident date. Keep the
# configured weekday even when the incident crosses a date boundary.
$local = ([datetimeoffset]$boundary).LocalDateTime
$summer = $local.AddMonths(-5).ToString('yyyy-MM-ddTHH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)
$localTask = New-SampleTask 'private local' $summer (1 -shl [int]$local.DayOfWeek)
$localTask.Triggers[0].PSObject.Properties.Remove('Repetition')
$localTask.Triggers[0].PSObject.Properties.Remove('EndBoundary')
$localTask.Triggers[0].CimClass = $null
$localTask.Triggers[0] | Add-Member -NotePropertyName CimSystemProperties -NotePropertyValue @{
    ClassName = 'MSFT_TaskWeeklyTrigger'
}
$cross = New-SampleTask 'private midnight' '2026-12-19T23:30:00-08:00' 64
$cross.Triggers[0].Repetition = @{ Interval = 'PT90M'; Duration = 'PT90M' }
$disabled = New-SampleTask 'private settings' $boundary 1
$disabled.Settings.Enabled = $false
$script:inputTasks = @($localTask, $cross, $disabled)
$report = Get-MaintenanceReport
if ($report.status -cne 'observed' -or $report.items.Count -ne 2 -or
    ($script:reads -join ',') -cne 'private local,private midnight' -or
    $report.items[0].clocks[0].pacific -cne '01:00' -or $report.items[1].clocks[0].pacific -cne '01:00') {
    throw 'Incorrect local clock, day shift or enabled state.'
}

# Unknown patterns must not hide a second valid trigger or escape the report.
$script:reads = @()
$script:queries = @()
$broken = New-SampleTask 'private unsupported' $boundary 1 'private' '\' 'Monthly'
$badEnd = New-SampleTask 'private bad end' $boundary 1
$badEnd.Triggers[0].EndBoundary = 'private invalid'
$tooLong = New-SampleTask 'private unbounded' $boundary 1
$tooLong.Triggers[0].Repetition.Interval = 'PT1M'
$delayed = New-SampleTask 'private delayed' $boundary 1
$delayed.Triggers[0] | Add-Member -NotePropertyName RandomDelay -NotePropertyValue 'PT2H'
$biweekly = New-SampleTask 'private biweekly' $boundary 1
$biweekly.Triggers[0] | Add-Member -NotePropertyName WeeksInterval -NotePropertyValue ([uint16]2)
foreach ($unknown in $broken, $badEnd, $tooLong, $delayed, $biweekly) {
    $script:inputTasks = @($unknown)
    $report = Get-MaintenanceReport
    if ($report.status -cne 'partial' -or $report.items.Count -or $script:reads.Count -or $script:queries.Count) {
        throw 'An unassessed schedule must yield partial status without detail queries.'
    }
}
$malformed = New-SampleTask 'private malformed' $boundary 1
$malformed.Triggers[0].Repetition.Interval = 'PT0S private'
$malformed.Triggers += $sunday.Triggers
$script:inputTasks = @($broken, $malformed)
$report = Get-MaintenanceReport
if ($report.status -cne 'partial' -or $report.items.Count -ne 1 -or $script:reads.Count -ne 1 -or
    $script:reads[0] -cne 'private malformed' -or $report.items[0].clocks.Count -ne 1 -or
    ($report | ConvertTo-Json -Compress -Depth 6) -match 'private|PT0S|secret|command|##') {
    throw 'Misreported unassessed schedules.'
}

$script:inputTasks = @($disabled) * 1000 + @($watchdog)
$script:reads = @()
$script:queries = @()
$report = Get-MaintenanceReport
if ($report.status -cne 'partial' -or $report.items.Count -or $script:reads.Count -or $script:queries.Count) {
    throw 'Read past the first 1000 tasks.'
}

$script:inputTasks = @($watchdog, $sunday)
function Get-CurrentRunnerClass { 'network-service' }
function Read-CompletionScript { throw 'private missing file' }
function Get-WatchdogBinaryHash { throw 'private missing binary' }
function Get-CimInstance { throw 'private service account' }
$all = @(Get-WatchdogReport *>&1)
if ($all.Count -ne 1 -or $all[0] -isnot [hashtable]) { throw 'A host stream escaped.' }
$assembled = $all[0]
if ($assembled.runnerAccount -cne 'network-service' -or $assembled.serviceAccount -cne 'unavailable' -or
    $assembled.hook -cne 'unavailable' -or $assembled.binaries.Count -ne 0 -or
    $assembled.maintenance.items.Count -ne 2 -or $assembled.maintenance.items[0].events.Count -ne 2) {
    throw 'One partial query suppressed independent evidence.'
}
$assembled.machine = 'ELI-MACHINE'
$export = $assembled | ConvertTo-Json -Depth 6 -Compress -WarningAction Stop
if ($export -match 'private|secret|command|123456|##') { throw 'Unexpected host data.' }
