function Get-IncidentWindows {
    # Check the most recent Sunday first. Convert both limits separately
    # because Pacific time repeats the 01:00 hour on November 1.
    $zone = [TimeZoneInfo]::FindSystemTimeZoneById('Pacific Standard Time')
    $dates = foreach ($week in 0..7) { [datetime]::new(2026, 12, 20).AddDays(-7 * $week) }
    $dates += [datetime]::new(2026, 11, 28), [datetime]::new(2026, 12, 17)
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

function Test-IncidentTime([datetime]$Utc, [array]$Windows) {
    foreach ($range in $Windows) {
        if ($Utc -ge $range.start.UtcDateTime -and $Utc -lt $range.end.UtcDateTime) { return $true }
    }
    return $false
}

# Open only the channels in the structured query. The PowerShell cmdlet
# enumerates providers and formats descriptions before returning records.
function Open-WatchdogEventReader([string]$Query) {
    $filter = [System.Diagnostics.Eventing.Reader.EventLogQuery]::new(
        [NullString]::Value, [System.Diagnostics.Eventing.Reader.PathType]::LogName, $Query)
    $filter.TolerateQueryErrors = $false
    $filter.ReverseDirection = $true
    return [System.Diagnostics.Eventing.Reader.EventLogReader]::new($filter)
}

function New-WatchdogTaskSelector {
    return [System.Diagnostics.Eventing.Reader.EventLogPropertySelector]::new(
        [string[]]@("Event/EventData/Data[@Name='TaskName']"))
}

# Use only fixed providers, names, event IDs and UTC instants.
# Keep each selector short and verify the same conditions locally.
function Get-ServiceHistory([ValidateSet('Application', 'System', 'Task', IgnoreCase = $false)][string]$Channel, [array]$Windows) {
    $result = @{ status = 'unavailable'; events = [Collections.Generic.List[object]]::new() }
    $task = $Channel -eq 'Task'
    if ($task -and !'DAD-MACHINE'.Equals($env:RUNNER_NAME)) { return $result }
    $control = $Channel -eq 'System'
    $selector = $null
    try {
        $log = $Channel
        $provider = 'DockerRunnerWatchdog'
        $data = ''
        if ($task) {
            $provider = 'Microsoft-Windows-TaskScheduler'
            $log = 'Microsoft-Windows-TaskScheduler/Operational'
            $taskName = '\DockerRunnerWatchdog\UnityPlatformModules'
            $ids = 100, 102
            $data = " and EventData[Data[@Name='TaskName']='$taskName']"
        } elseif ($control) {
            $provider = 'Service Control Manager'
            $services = 'DockerRunnerWatchdog', 'Docker Runner Watchdog'
            $ids = 7000, 7023, 7031, 7034, 7036
            $data = " and EventData[Data[@Name='param1']='$($services[0])' or Data[@Name='param1']='$($services[1])']"
        }
        $system = "Provider[@Name='$provider']"
        if ($control -or $task) { $system += ' and (EventID=' + ($ids -join ' or EventID=') + ')' }
        $selectors = foreach ($window in $Windows) {
            $start = $window.start.UtcDateTime.ToString('o', [Globalization.CultureInfo]::InvariantCulture)
            $end = $window.end.UtcDateTime.ToString('o', [Globalization.CultureInfo]::InvariantCulture)
            $time = "TimeCreated[@SystemTime &gt;= '$start' and @SystemTime &lt; '$end']"
            "<Select Path='$log'>*[System[$system and $time]$data]</Select>"
        }
        $query = "<QueryList><Query Id='0' Path='$log'>$($selectors -join '')</Query></QueryList>"
        $reader = Open-WatchdogEventReader $query 2>$null 3>$null 4>$null 5>$null 6>$null
        try {
            if ($task) { $selector = New-WatchdogTaskSelector }
            # Prevent native prefetch beyond the sentinel. Never send an
            # event object down the pipeline or request formatted text.
            $reader.BatchSize = 1
            for ($i = 0; $i -lt 513; $i++) {
                $event = $reader.ReadEvent()
                if ($null -eq $event) { break }
                try {
                    if ($i -eq 512) { $result.status = 'partial'; break }
                    if (!$i -and !$task) { $result.status = 'observed' }
                    if (!$event.LogName.Equals($log) -or !$event.ProviderName.Equals($provider)) { continue }
                    if ($event.TimeCreated -isnot [datetime]) { throw 'Missing event time.' }
                    $utc = $event.TimeCreated.ToUniversalTime()
                    if (!(Test-IncidentTime $utc $Windows)) { continue }
                    if (($control -or $task) -and !$ids.Contains($event.Id)) { continue }
                    if ($task) {
                        # Never request the other task fields.
                        $names = $event.GetPropertyValues($selector)
                        if ($names.Count -ne 1 -or $names[0] -isnot [string]) { throw 'Missing task name.' }
                        if (!$taskName.Equals($names[0])) { continue }
                        $outcome = if ($event.Id -eq 100) { 'started' } else { 'finished' }
                        $result.events.Add(@{ utc = $utc.ToString('o'); operation = 'maintenance'; outcome = $outcome })
                        if ($result.status -eq 'unavailable') { $result.status = 'observed' }
                        continue
                    }
                    $fields = $event.Properties
                    if ($control) {
                        if (!$fields.Count -or $fields[0].Value -isnot [string]) { throw 'Missing service.' }
                        if (!$services.Contains($fields[0].Value)) { continue }
                        $state = if ($event.Id -ne 7036) { 'failed' }
                            elseif ($fields.Count -lt 2 -or $fields[1].Value -isnot [string]) { throw 'Missing state.' }
                            elseif ($fields[1].Value.Equals('running')) { 'running' }
                            elseif ($fields[1].Value.Equals('stopped')) { 'stopped' }
                            else { 'unknown' }
                        $result.events.Add(@{ utc = $utc.ToString('o'); operation = 'service'; outcome = $state })
                    } else {
                        # Keep only a contiguous prefix. Skipping a field
                        # could combine unrelated mentions into one label.
                        if ($fields.Count -gt 8) { $result.status = 'partial' }
                        $text = for ($j = 0; $j -lt [Math]::Min(8, $fields.Count); $j++) {
                            $value = $fields[$j].Value
                            if ($value -isnot [string] -or $value.Length -gt 8192) {
                                $result.status = 'partial'
                                break
                            }
                            $value
                        }
                        $row = New-WatchdogObservation $utc ($text -join ' | ')
                        if ($row) { $result.events.Add($row) } else { $result.status = 'partial' }
                    }
                } catch { $result.status = 'partial' }
                finally { $event.Dispose() }
            }
        } finally { $reader.Dispose() }
    } catch {
        if ($result.status -eq 'observed') { $result.status = 'partial' }
    } finally { if ($null -ne $selector) { $selector.Dispose() } }
    return $result
}
