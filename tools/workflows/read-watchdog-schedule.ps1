# Keep only typed schedule data and exact task event times. A task's
# arguments, path, author and event messages can contain private data.
function Get-IncidentWindows([switch]$History) {
    # Check the most recent Sunday first. Convert both limits separately
    # because Pacific time repeats the 01:00 hour on November 1.
    $zone = [TimeZoneInfo]::FindSystemTimeZoneById('Pacific Standard Time')
    $dates = foreach ($week in 0..7) { [datetime]::new(2026, 12, 20).AddDays(-7 * $week) }
    if ($History) { $dates += [datetime]::new(2026, 11, 28), [datetime]::new(2026, 12, 17) }
    foreach ($day in $dates) {
        # Include 00:45 through 02:15 on Sundays. The other two
        # affected mornings need events from 01:45 through 02:30.
        $first, $until = if ($day.DayOfWeek -eq 'Sunday') { 45, 136 } else { 105, 151 }
        @{
            start = [datetimeoffset][TimeZoneInfo]::ConvertTimeToUtc($day.AddMinutes($first), $zone)
            end = [datetimeoffset][TimeZoneInfo]::ConvertTimeToUtc($day.AddMinutes($until), $zone)
        }
    }
}

function Convert-ScheduleBoundary([string]$Boundary) {
    $time = [DateTimeOffset]::MinValue
    if ($Boundary -cnotmatch '\A\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?(?:Z|[+-]\d\d:\d\d)?\z' -or
        ![DateTimeOffset]::TryParse($Boundary, [Globalization.CultureInfo]::InvariantCulture,
            [Globalization.DateTimeStyles]::AssumeLocal, [ref]$time)) { throw 'Invalid schedule boundary.' }
    return $time
}

function Convert-ScheduleDuration([string]$Value) {
    if ($Value -cnotmatch '\AP(?:[0-9]{1,8}D)?(?:T[0-9HMS]{1,24})?\z') { throw 'Unsupported duration.' }
    return [Xml.XmlConvert]::ToTimeSpan($Value)
}

function Get-ScheduleClock($Trigger, $Windows = (Get-IncidentWindows)) {
    $days = 0
    $class = $Trigger.PSObject.Properties['CimClass']?.Value?.CimClassName ?? $Trigger.CimSystemProperties.ClassName
    $kind = switch ([string]$class) {
        'MSFT_TaskWeeklyTrigger' { $days = [int]$Trigger.DaysOfWeek; 'weekly' }
        'MSFT_TaskDailyTrigger' { $days = 127; 'daily' }
        'MSFT_TaskTimeTrigger' { 'time' }
        default { throw 'Unsupported trigger.' }
    }
    if ($Trigger.Enabled -isnot [bool] -or ($kind -ne 'time' -and ($days -lt 1 -or $days -gt 127))) {
        throw 'Invalid schedule.'
    }
    $start = Convert-ScheduleBoundary $Trigger.StartBoundary
    $local = $Trigger.StartBoundary -cnotmatch '(Z|[+-]\d\d:\d\d)\z'
    $sample = [datetime]::new(2026, 12, 20).Add($start.TimeOfDay)
    $offset = if ($local) { [TimeZoneInfo]::Local.GetUtcOffset($sample) } else { $start.Offset }
    $instant = if ($kind -eq 'time') { $start } else { [datetimeoffset]::new($sample, $offset) }
    $pacific = [TimeZoneInfo]::ConvertTimeBySystemTimeZoneId($instant, 'Pacific Standard Time')
    $clock = @{
        enabled = $Trigger.Enabled
        pattern = $kind
        days = $days
        pacific = $pacific.ToString('HH:mm', [Globalization.CultureInfo]::InvariantCulture)
        inWindow = $false
    }
    if (!$Trigger.Enabled) { return $clock }

    $endText = $Trigger.PSObject.Properties['EndBoundary']?.Value
    $end = if ($endText) { Convert-ScheduleBoundary $endText } else { [datetimeoffset]::MaxValue }
    if (($Trigger.PSObject.Properties['WeeksInterval']?.Value ?? 1) -ne 1 -or
        ($Trigger.PSObject.Properties['DaysInterval']?.Value ?? 1) -ne 1 -or
        $Trigger.PSObject.Properties['RandomDelay']?.Value -notin $null, '', 'PT0S') {
        throw 'Unsupported calendar interval or delay.'
    }
    $repeat = [pscustomobject]$Trigger.PSObject.Properties['Repetition']?.Value
    $durationText = if ($repeat) { $repeat.PSObject.Properties['Duration']?.Value }
    $interval = [timespan]::Zero
    $duration = [timespan]::Zero
    if ($repeat -and ($repeat.Interval -or $durationText)) {
        $interval = Convert-ScheduleDuration $repeat.Interval
        $duration = if ($durationText) { Convert-ScheduleDuration $durationText } else { [timespan]::MaxValue }
        if ($interval.TotalMinutes -lt 1 -or $interval.TotalDays -gt 31 -or
            ($kind -ne 'time' -and $duration.TotalDays -gt 1)) { throw 'Unsupported repetition.' }
    }

    foreach ($window in $Windows) {
        if ($start -ge $window.end -or $end -le $window.start) { continue }
        # A calendar repeat can start the previous day. The window can
        # also cross midnight in the configured time zone.
        $bases = if ($kind -eq 'time') { $start } else {
            $date = if ($local) { $window.start.LocalDateTime.Date } else { $window.start.ToOffset($start.Offset).Date }
            foreach ($shift in -1..1) {
                $sample = $date.AddDays($shift).Add($start.TimeOfDay)
                if (!($days -band (1 -shl [int]$sample.DayOfWeek))) { continue }
                if ($local) { [datetimeoffset]$sample } else { [datetimeoffset]::new($sample, $start.Offset) }
            }
        }
        foreach ($base in $bases) {
            if ($base -lt $start) { continue }
            $run = $base
            if ($run -lt $window.start) {
                if (!$interval.Ticks) { continue }
                # Jump directly to the first possible repetition in the window.
                $elapsed = ($window.start - $base).Ticks
                $wait = ($interval.Ticks - ($elapsed % $interval.Ticks)) % $interval.Ticks
                $run = $window.start.AddTicks($wait)
            }
            if ($run -ge $window.end -or $run -ge $end -or ($run - $base) -gt $duration) { continue }
            $pacific = [TimeZoneInfo]::ConvertTimeBySystemTimeZoneId($run, 'Pacific Standard Time')
            $clock.pacific = $pacific.ToString('HH:mm', [Globalization.CultureInfo]::InvariantCulture)
            $clock.inWindow = $true
            return $clock
        }
    }
    return $clock
}

function Get-MaintenanceAction($Task) {
    $actions = @($Task.Actions)
    if ($actions.Count -ne 1 -or !$actions[0].PSObject.Properties['Execute']) { return 'other' }
    switch -Regex ([string]$actions[0].Execute) {
        '(?:\A|[\\/])DockerRunnerWatchdog(?:\.exe)?"?\z' { return 'watchdog' }
        '(?:\A|[\\/])(?:pwsh|powershell)(?:\.exe)?"?\z' { return 'powershell' }
        '(?:\A|[\\/])docker(?:\.exe)?"?\z' { return 'docker' }
        default { return 'other' }
    }
}

function Get-WatchdogTaskTimes($Task, [string]$FullName, [string]$Match, [array]$Clocks) {
    $bytes = [Text.Encoding]::UTF8.GetBytes($FullName)
    $item = @{
        id = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
        match = $Match
        action = Get-MaintenanceAction $Task
        active = $Task.State -in 'Ready', 'Queued', 'Running'
        principal = if ($Task.Principal -and $Task.Principal.PSObject.Properties['UserId']) {
            Get-AccountClass $Task.Principal.UserId
        } else { 'unavailable' }
        clocks = $Clocks
        result = 'unknown'
        lastUtc = $null
        nextUtc = $null
        events = @()
        history = 'unavailable'
    }
    try {
        $info = Get-ScheduledTaskInfo -InputObject $Task -ErrorAction Stop
        if ($info.LastRunTime -is [datetime] -and $info.LastRunTime.Year -gt 2000) {
            $item.lastUtc = $info.LastRunTime.ToUniversalTime().ToString('o')
            $item.result = if ($info.LastTaskResult -eq 0) { 'success' } else { 'nonzero' }
        }
        if ($info.NextRunTime -is [datetime] -and $info.NextRunTime.Year -gt 2000) {
            $item.nextUtc = $info.NextRunTime.ToUniversalTime().ToString('o')
        }
    } catch { }
    # Never interpolate a task path into a query. Reject wildcard and
    # expression characters even for the named data field.
    if ($FullName -cnotmatch '\A\\[a-zA-Z0-9 ._\\-]{1,240}\z') { return $item }
    try {
        # Get-WinEvent parses the text of each bound in local time.
        # Keep the UTC suffix and query through the next whole minute.
        # Exclude that endpoint below, after the millisecond query.
        $windows = Get-IncidentWindows -History
        $provider = 'Microsoft-Windows-TaskScheduler'
        $ids = @(100, 102)
        [hashtable[]]$filters = foreach ($window in $windows) {
            @{
                ProviderName = $provider
                LogName = 'Microsoft-Windows-TaskScheduler/Operational'
                TaskName = $FullName
                Id = $ids
                StartTime = $window.start.UtcDateTime.ToString('o', [Globalization.CultureInfo]::InvariantCulture)
                EndTime = $window.end.UtcDateTime.ToString('o', [Globalization.CultureInfo]::InvariantCulture)
            }
        }
        $rows = @(Get-WinEvent -FilterHashtable $filters -MaxEvents 129 -ErrorAction Stop)
        $times = @()
        foreach ($event in $rows) {
            if ($event.ProviderName -cne $provider -or $event.Id -notin $ids -or
                $event.TimeCreated -isnot [datetime] -or $event.Properties[0].Value -cne $FullName) { continue }
            $instant = $event.TimeCreated.ToUniversalTime()
            if (!$windows.Where({
                $instant -ge $_.start.UtcDateTime -and $instant -lt $_.end.UtcDateTime
            }, 'First').Count) { continue }
            $times += "$([int]$event.Id) $($instant.ToString('o'))"
        }
        $item.events = $times
        $item.history = if ($rows.Count -ge 129) { 'partial' } else { 'observed' }
    } catch { }
    return $item
}

function Read-MaintenanceInventory {
    $report = @{ status = 'unavailable'; items = @() }
    try {
        $tasks = @(Get-ScheduledTask -ErrorAction Stop | Select-Object -First 1001)
    } catch { return $report }
    $report.status = if ($tasks.Count -gt 1000) { 'partial' } else { 'observed' }
    # Prefer explicit references to time matches. Bound all detail
    # queries together and discard the sentinel row.
    $priority = 'watchdog', 'runner-maintenance', 'schedule'
    $candidates = @{ watchdog = @(); 'runner-maintenance' = @(); schedule = @() }
    $windows = Get-IncidentWindows
    foreach ($task in ($tasks | Select-Object -First 1000)) {
        try {
            $name = [string]$task.TaskPath + [string]$task.TaskName
            $watchdog = $name -match 'DockerRunnerWatchdog'
            $runnerMaintenance = $name -match '(docker|runner)' -and $name -match '(maintenance|cleanup|prune|restart)'
            foreach ($action in $task.Actions) {
                if ($action.PSObject.Properties['Execute'] -and $action.Execute -match 'DockerRunnerWatchdog') { $watchdog = $true }
                if ($action.PSObject.Properties['Arguments'] -and $action.Arguments -match 'DockerRunnerWatchdog') { $watchdog = $true }
            }
            if (!$watchdog -and !$runnerMaintenance -and
                $name.StartsWith('\Microsoft\', [StringComparison]::OrdinalIgnoreCase)) { continue }
            if (!$watchdog -and ($task.State -eq 'Disabled' -or
                ($task.PSObject.Properties['Settings'] -and $task.Settings.Enabled -eq $false))) { continue }
            $clocks = @()
            foreach ($trigger in $task.Triggers) {
                if (!$trigger) { continue }
                try {
                    $clocks += Get-ScheduleClock $trigger $windows
                } catch { $report.status = 'partial' }
            }
            $match = if ($watchdog) { 'watchdog' } elseif ($runnerMaintenance) { 'runner-maintenance' }
                elseif ($clocks.Where({ $_.inWindow }).Count -gt 0) { 'schedule' } else { continue }
            if ($candidates[$match].Count -ge 12) { $report.status = 'partial'; continue }
            $candidates[$match] += @{ Task = $task; FullName = $name; Match = $match; Clocks = $clocks }
        } catch { $report.status = 'partial' }
    }
    $queries = 0
    foreach ($match in $priority) {
        foreach ($candidate in $candidates[$match]) {
            if ($queries -ge 12) { $report.status = 'partial'; return $report }
            $queries++
            try {
                $report.items += Get-WatchdogTaskTimes @candidate
            } catch { $report.status = 'partial' }
        }
    }
    return $report
}

function Get-MaintenanceReport {
    # A native module warning or lookup error can include the task name.
    try {
        $result = Read-MaintenanceInventory 2>$null 3>$null 4>$null 5>$null 6>$null
        if ($result -is [hashtable]) { return $result }
    } catch { }
    return @{ status = 'unavailable'; items = @() }
}
