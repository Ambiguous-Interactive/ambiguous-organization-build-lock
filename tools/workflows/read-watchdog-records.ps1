# These labels indicate words in a record. They do not prove ownership,
# causation or the result of an operation. Never copy input text to a row.
function New-WatchdogObservation([datetime]$Utc, [string]$Text) {
    $operation = switch -Regex ($Text) {
        '\b(?:runner|maintenance|file)?gate\b|\bmutex\b|\block(ing|ed)?\b' { 'gate'; break }
        'post[-_ ]?job|complet(ion|ed)[-_ ]?hook' { 'completion'; break }
        'pre[-_ ]?job|start(up|ing)[-_ ]?hook' { 'startup'; break }
        'maintenance|drain' { 'maintenance'; break }
        'prun(e|ing)|clean[-_ ]?up|purg(e|ing)' { 'cleanup'; break }
        'restart|reboot' { 'restart'; break }
        'idle|busy|active[-_ ]?job' { 'idle'; break }
        'service' { 'service'; break }
        '\bjob\b|runner[-_ ]?job' { 'job'; break }
        '\bdocker\b|container' { 'docker'; break }
        default { 'unknown' }
    }
    $outcome = switch -Regex ($Text) {
        'denied|unauthorized|0x80070005' { 'denied'; break }
        'sharing violation|used by another process|0x8007002[01]' { 'sharing'; break }
        'timed?[-_ ]?out|deadline' { 'timeout'; break }
        'not[-_ ]?found|missing|0x8007000[23]' { 'missing'; break }
        'IOException|I/O error' { 'io'; break }
        'fail|exception|\berror\b' { 'failed'; break }
        'defer|postpon|skip|busy' { 'deferred'; break }
        'waiting|blocked|retry' { 'waiting'; break }
        'released|unlocked' { 'released'; break }
        'acquired|holding|obtained' { 'acquired'; break }
        'complete|finished|succeed|success' { 'finished'; break }
        'started|starting|begin' { 'started'; break }
        'stopped|stopping' { 'stopped'; break }
        'running' { 'running'; break }
        default { 'unknown' }
    }
    if ($operation -eq 'unknown' -and $outcome -eq 'unknown') { return }
    return @{ utc = $Utc.ToString('o'); operation = $operation; outcome = $outcome }
}

function Convert-WatchdogLine([string]$Line, [array]$Windows) {
    if ($Line.Length -gt 8192) { throw 'Long record.' }
    # A second record must never inherit the time of the first one.
    # Check decoded JSON too. A separator can arrive as an escape.
    $controls = '[\p{Cc}\u2028\u2029]'
    if ($Line -match $controls) { throw 'Ambiguous record.' }
    $timestamp = $null
    if ($Line.TrimStart().StartsWith('{')) {
        $options = [Text.Json.JsonDocumentOptions]::new()
        $options.MaxDepth = 8
        $document = [Text.Json.JsonDocument]::Parse($Line, $options)
        try {
            $fields = foreach ($field in $document.RootElement.EnumerateObject()) {
                if ($field.Name -match $controls) { throw 'Ambiguous field.' }
                if ($field.Name -in 'timestamp', 'time', 'utc', 'timestampUtc', 'timeUtc', 'ts', '@t', 'dateTime') {
                    if ($null -ne $timestamp) { throw 'Multiple times.' }
                    $timestamp = $field.Value.GetString()
                    if (!$timestamp) { throw 'Missing time.' }
                } elseif ($field.Name -in 'message', 'msg', '@m', '@mt', 'event', 'operation', 'action', 'status', 'error', 'result' -and
                    $field.Value.ValueKind -eq 'String') { $field.Value.GetString() }
            }
            $text = $fields -join ' | '
            if ($text -match $controls) { throw 'Ambiguous field.' }
        } finally { $document.Dispose() }
    } elseif ($Line -cmatch '\A\s*(?:\[([^\]]{20,40})\]|([0-9T:.-]{10}[T ][0-9:.]{8,16} ?(?:Z|[+-][0-9:]{5})))\s+(.+)\z') {
        $timestamp = if ($Matches.ContainsKey(1)) { $Matches[1] } else { $Matches[2] }
        $text = $Matches[3]
    } else { throw 'Unsupported record.' }
    # Never guess the time zone of a wall clock or accept a client-supplied
    # timestamp embedded in a message. Use a single explicit offset.
    if (!$timestamp -or $timestamp -cnotmatch '\A2026-[01][0-9]-[0-3][0-9][T ][0-2][0-9]:[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,7})? ?(?:Z|[+-][0-9]{2}:[0-9]{2})\z' -or
        $timestamp.EndsWith('-00:00')) { throw 'Unknown time.' }
    $instant = [datetimeoffset]::Parse($timestamp, [Globalization.CultureInfo]::InvariantCulture).UtcDateTime
    if (Test-IncidentTime $instant $Windows) { New-WatchdogObservation $instant $text }
}

# Read a bounded snapshot. Never block appends or rotation. The caller
# supplies fixed local paths and discards per-file exceptions.
function Read-WatchdogTail([string]$Path, [array]$Windows, $Clock = [Diagnostics.Stopwatch]::StartNew()) {
    $file = Open-InspectionFile $Path 1GB -LiveLog
    try {
        $end = $file.Length
        $length = [int][Math]::Min([long]2MB, $end)
        $file.Position = $end - $length
        $bytes = [byte[]]::new($length)
        $file.ReadExactly($bytes, 0, $length)
    } finally { $file.Dispose() }
    $result = @{ status = 'observed'; events = [Collections.Generic.List[object]]::new() }
    $start = 0
    if ($length -lt $end) {
        $start = [Array]::IndexOf($bytes, [byte]10) + 1
        $result.status = 'partial'
        if (!$start) { return $result }
    }
    $decoder = [Text.UTF8Encoding]::new($false, $true)
    $lines = 0
    while ($start -lt $length) {
        $stop = [Array]::IndexOf($bytes, [byte]10, $start)
        if ($stop -lt 0 -or ++$lines -gt 20000 -or $result.events.Count -ge 512 -or $Clock.Elapsed.TotalSeconds -ge 45) {
            $result.status = 'partial'
            break
        }
        try {
            $size = $stop - $start
            if ($size -gt 0 -and $bytes[$stop - 1] -eq 13) { $size-- }
            if ($size -gt 8192) { throw 'Long record.' }
            $line = $decoder.GetString($bytes, $start, $size).TrimStart([char]0xfeff)
            if ($line) {
                $row = Convert-WatchdogLine $line $Windows
                if ($row) { $result.events.Add($row) }
            }
        } catch { $result.status = 'partial' }
        $start = $stop + 1
    }
    return $result
}

function Get-WatchdogLogPaths([array]$Windows) {
    $root = 'C:\ProgramData\DockerRunnerWatchdog'
    $first = "$root\watchdog.jsonl"
    $first
    $names = 'watchdog', 'DockerRunnerWatchdog', 'maintenance', 'service', 'events', 'watchdog-service'
    foreach ($folder in 'logs\', '', 'log\') {
        foreach ($name in $names) {
            foreach ($suffix in 'log', 'jsonl', 'ndjson', 'log.1', 'jsonl.1') {
                $path = "$root\$folder$name.$suffix"
                if (!$first.Equals($path)) { $path }
            }
        }
    }
    foreach ($window in $Windows) {
        $day = $window.start.UtcDateTime.ToString('yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture)
        $short = $day.Replace('-', '')
        foreach ($folder in 'logs\', '') {
            foreach ($name in $names) {
                foreach ($date in "-$short", "-$day", $short) {
                    "$root\$folder$name$date.log"
                    "$root\$folder$name$date.jsonl"
                }
            }
        }
    }
}

function Get-WatchdogLogs([array]$Windows, $Clock = [Diagnostics.Stopwatch]::StartNew()) {
    $result = @{ status = 'unavailable'; events = [Collections.Generic.List[object]]::new() }
    $read = 0
    foreach ($path in (Get-WatchdogLogPaths $Windows)) {
        if ($read -ge 12 -or $result.events.Count -ge 512 -or $Clock.Elapsed.TotalSeconds -ge 45) { break }
        try {
            $tail = Read-WatchdogTail $path $Windows $Clock 2>$null 3>$null 4>$null 5>$null 6>$null
            $read++
            # Fixed paths cannot prove that there are no other records.
            $result.status = 'partial'
            foreach ($row in $tail.events) {
                if ($result.events.Count -ge 512) { break }
                $result.events.Add($row)
            }
        } catch { }
    }
    return $result
}

function Get-WatchdogRecords {
    $windows = @(Get-IncidentWindows)
    $records = @{
        application = Get-ServiceHistory Application $windows
        system = Get-ServiceHistory System $windows
        files = Get-WatchdogLogs $windows
    }
    if ('DAD-MACHINE'.Equals($env:RUNNER_NAME)) {
        $records.task = Get-ServiceHistory Task $windows
    }
    return $records
}
