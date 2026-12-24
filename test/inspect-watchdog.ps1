# Use synthetic files only. The diagnostic must treat hook text as data.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot '../tools/workflows/inspect-watchdog.ps1')

function Assert-Refusal([scriptblock]$Operation, [string]$Reason) {
    try { & $Operation } catch {
        if ($Reason -and $_.Exception.Message -cne $Reason) { throw }
        return
    }
    throw 'Expected a refusal.'
}

function Assert-DigestOnly([string]$Path) {
    $result = Read-CompletionScript $Path
    if ($result.Count -ne 2 -or $result.script -cne 'unsupported' -or
        $result.sha256 -cne (Get-FileHash -LiteralPath $Path).Hash.ToLowerInvariant()) {
        throw 'Unsupported text must yield only its digest and a fixed status.'
    }
}

$root = [IO.Directory]::CreateTempSubdirectory('hook-inspection-').FullName
try {
    $hook = Join-Path $root 'post-job.ps1'
    $source = @'
# private-comment
$privateName = "unrelated-credential"
Write-Host "##[error]Never run this $($privateName)"
& 'C:\ProgramData\DockerRunnerWatchdog\bin\DockerRunnerWatchdog.exe' job-completed --config secret-argument
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
throw 'The hook ran'
'@
    [IO.File]::WriteAllText($hook, $source)
    $parsed = Read-CompletionScript $hook
    if ($parsed.sha256 -cne (Get-FileHash -LiteralPath $hook).Hash.ToLowerInvariant()) {
        throw 'The digest must bind the original file.'
    }
    if ($parsed.script -match 'private|unrelated|credential|Never|##|secret|The hook ran') {
        throw 'Unreviewed text escaped from the hook.'
    }
    if ($parsed.script -notmatch 'DockerRunnerWatchdog.exe.*job-completed' -or
        $parsed.script -notmatch 'exit.*LASTEXITCODE') {
        throw 'The summary lost the watchdog invocation or the exit path.'
    }
    [IO.File]::WriteAllText($hook, @'
try {
    $f = [IO.File]::Open($g, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    Remove-Item -LiteralPath (Join-Path $localRoot 'private') -Force -ErrorAction SilentlyContinue
    [IO.File]::Delete($private)
} catch [System.IO.IOException] { Start-Sleep -Milliseconds 12345 }
Write-Output Remove-Item [IO.IOException] [IO.FileAccess]::ReadWrite SilentlyContinue
Write-Host secret,[IO.FileMode]::OpenOrCreate
'@)
    $summary = (Read-CompletionScript $hook).script
    if ($summary -notmatch '\[IO.FileMode\] :: OpenOrCreate , \[IO.FileAccess\] :: ReadWrite , \[IO.FileShare\] :: None' -or
        $summary -notmatch 'Remove-Item -LiteralPath .* -Force -ErrorAction SilentlyContinue' -or
        $summary -notmatch 'catch \[System.IO.IOException\]' -or $summary -notmatch '\[IO.File\] :: Delete' -or
        $summary -match 'private|secret|12345' -or
        ($summary -split 'Write-Output')[-1] -match 'Remove-Item|SilentlyContinue|IOException|FileAccess|ReadWrite|FileMode|OpenOrCreate') {
        throw 'Require fixed I/O operations in code positions only.'
    }
    foreach ($prefix in '.\', '..\', './', '../', '..\..\private\', './private/', 'C:/private/', 'bin/') {
        [IO.File]::WriteAllText($hook, '& ' + $prefix + 'dockerrunnerwatchdog.exe job-completed')
        if ((Read-CompletionScript $hook).script.Trim() -cne '& DockerRunnerWatchdog.exe job-completed') {
            throw 'Keep only the canonical executable and verb for a relative invocation.'
        }
    }
    [IO.File]::WriteAllText($hook, @'
.\DockerRunnerWatchdog.exe post-job
dotnet ../private/DockerRunnerWatchdog.dll job-completed
'@)
    $summary = (Read-CompletionScript $hook).script
    if (($summary -replace '\s+', ' ').Trim() -cne 'DockerRunnerWatchdog.exe post-job dotnet DockerRunnerWatchdog.dll job-completed') {
        throw 'Keep bare and dotnet invocations without revealing their paths.'
    }
    [IO.File]::WriteAllText($hook, @'
$result = .\DockerRunnerWatchdog.exe job-completed
$result = dotnet ../private/DockerRunnerWatchdog.dll job-completed
return .\DockerRunnerWatchdog.exe job-completed
return dotnet "../private/DockerRunnerWatchdog.dll" post-job
if ($ok) {.\DockerRunnerWatchdog.exe}
'@)
    $expected = @'
$local1 = DockerRunnerWatchdog.exe job-completed
$local1 = dotnet DockerRunnerWatchdog.dll job-completed
return DockerRunnerWatchdog.exe job-completed
return dotnet "DockerRunnerWatchdog.dll" post-job
if ( $local2 ) { DockerRunnerWatchdog.exe }
'@
    $summary = (Read-CompletionScript $hook).script
    if (($summary -replace '\s+', ' ').Trim() -cne ($expected -replace '\s+', ' ')) {
        throw 'Keep commands in assignments, returns and compact blocks.'
    }
    [IO.File]::WriteAllText($hook, @'
$path = '.\DockerRunnerWatchdog.exe'
$other = "dotnet"
return '../private/DockerRunnerWatchdog.dll'
Write-Output .\DockerRunnerWatchdog.exe ../private/DockerRunnerWatchdog.dll
Write-Output dotnet ../private/DockerRunnerWatchdog.dll job-completed
& $tool --config ./DockerRunnerWatchdog.exe
& ..\DockerRunnerWatchdog.exe.bak job-completed
& .\DockerRunnerWatchdog.exe$suffix job-completed
'@)
    $summary = (Read-CompletionScript $hook).script
    if ($summary -match 'private|suffix|DockerRunnerWatchdog|dotnet|job-completed' -or $summary -notmatch 'Write-Output') {
        throw 'Do not report a data value or partial filename as an invocation.'
    }
    foreach ($text in '& .\a#b\DockerRunnerWatchdog.exe', '& ../$(exit 1)/DockerRunnerWatchdog.exe', '& ./x--%/DockerRunnerWatchdog.exe') {
        [IO.File]::WriteAllText($hook, $text)
        Assert-DigestOnly $hook
    }
    [IO.File]::WriteAllText($hook, @'
$env:WATCHDOG_PIN = '60000'
$env:PRIVATE = 120000
$env:WORD = exit
Write-Host "Stop" 'exit' 'job-completed' '--timeout' '$LASTEXITCODE' 'Global\DockerRunnerWatchdog.Log'
Write-Output Wait exit Stop job-completed --timeout
& 'C:\private\DockerRunnerWatchdog.exe' job-completed --config Wait --timeout 30000
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
'@)
    $summary = (Read-CompletionScript $hook).script
    if ($summary -match 'WATCHDOG_PIN|private|60000|120000|30000|\b0\b|Stop|\bWait\b|Global') {
        throw 'A data value matched the syntax vocabulary and escaped redaction.'
    }
    $expected = @'
$local1 = '<redacted>'
$local2 = <redacted>
$local3 = <redacted>
Write-Host "<redacted>" '<redacted>' '<redacted>' '<redacted>' '<redacted>' '<redacted>'
Write-Output <redacted> <redacted> <redacted> <redacted> <redacted>
& 'DockerRunnerWatchdog.exe' job-completed --config <redacted> --timeout <redacted>
if ( $LASTEXITCODE -ne <redacted> ) { exit $LASTEXITCODE }
'@
    if (($summary -replace '\s+', ' ').Trim() -cne ($expected -replace '\s+', ' ')) {
        throw 'Keep the invocation, control flow and exit propagation without literal data.'
    }
    [IO.File]::WriteAllText($hook, @'
$env:PASS = "DockerRunnerWatchdog.dll"
$other = 'C:\private\DockerRunnerWatchdog.exe'
"DockerRunnerWatchdog.exe"
Write-Output DockerRunnerWatchdog.exe 'DockerRunnerWatchdog.dll'
Write-Host -FilePath "DockerRunnerWatchdog.exe"
Start-Process -ArgumentList 'DockerRunnerWatchdog.exe'
& $tool job-completed --config 'DockerRunnerWatchdog.dll'
'@)
    $summary = (Read-CompletionScript $hook).script
    if ($summary -match 'DockerRunnerWatchdog|private' -or $summary -notmatch 'job-completed --config') {
        throw 'A binary name outside an invocation escaped redaction.'
    }
    [IO.File]::WriteAllText($hook, @'
Write-Host Private.Stop Private::WaitOne [Stop] $private.ExitCode
Write-Output [System.Threading.Mutex]::new
$private .Stop
$private. ExitCode
'@)
    $summary = (Read-CompletionScript $hook).script
    if ($summary -match 'private|Stop|WaitOne|ExitCode|System|Mutex|new' -or $summary -notmatch 'Write-Host') {
        throw 'A data value looked like a member or type.'
    }
    foreach ($text in @(
        'Write-Output tag=[System.Threading.Mutex]::new'
        'Write-Output tag=Start-Process -FilePath DockerRunnerWatchdog.exe'
        'Write-Host $tag=Start-Process -Wait'
        'Write-Output $x = if ($yes) { $a } else { $b }'
        'Unknown-Cmdlet $item=try { $tmp } catch [IO.IOException] {}'
        'DockerRunnerWatchdog.exe --config=$private.Stop'
        'DockerRunnerWatchdog.exe --tag=[System.Threading.Mutex]::new'
        '& $tool=Start-Process -FilePath DockerRunnerWatchdog.exe'
        '$job.Name=Start-Process'
    )) {
        [IO.File]::WriteAllText($hook, $text)
        Assert-DigestOnly $hook
    }
    [IO.File]::WriteAllText($hook, @'
Write-Host 'tag=Start-Process'
if ($true) { $job=Start-Process -Wait; $lock=[System.Threading.Mutex]::new() }
'@)
    $summary = (Read-CompletionScript $hook).script
    if (($summary -replace '\s+', ' ').Trim() -cne @'
Write-Host '<redacted>' if ( $true ) { $local1 = Start-Process -Wait ; $local2 = [System.Threading.Mutex] :: new ( ) }
'@
    ) { throw 'Keep simple assignments at the start of a statement.' }
    foreach ($text in @(
        ('Write-Output foo,' + "`n" + '$tag=[System.Threading.Mutex]::new')
        ("Write-Output foo, # private`r`n`r`n" + 'exit 1')
        ("Write-Output foo,`n# private`n  " + 'DockerRunnerWatchdog.exe job-completed')
        ("Write-Output foo, <# private #>`n" + '$tag=Start-Process')
        ('$job =' + "`n" + 'exit 0')
        ('$ok = $left -and # private' + "`n" + 'DockerRunnerWatchdog.exe')
        ('$value = $left +' + "`n" + '$tag=Start-Process')
        ('$value = $left -in' + "`n" + 'exit 1')
        ('$value = $left -ceq' + "`n" + 'exit 1')
        ('Write-Output foo, `' + "`n" + 'exit 1')
    )) {
        [IO.File]::WriteAllText($hook, $text)
        Assert-DigestOnly $hook
    }
    [IO.File]::WriteAllText($hook, @'
Write-Host 'private,' # trailing comma,
Write-Output a,b

exit $LASTEXITCODE
'@)
    $summary = (Read-CompletionScript $hook).script
    if (($summary -replace '\s+', ' ').Trim() -cne @'
Write-Host '<redacted>' Write-Output <redacted> , <redacted> exit $LASTEXITCODE
'@
    ) { throw 'Keep completed argument lists and real statement boundaries.' }
    [IO.File]::WriteAllText($hook, @'
$job = Start-Process -FilePath "C:\private\DockerRunnerWatchdog.exe" -Wait -PassThru
$lock = [System.Threading.Mutex]::new()
if ($lock.WaitOne(60000)) { dotnet "DockerRunnerWatchdog.dll" job-completed }
DockerRunnerWatchdog.exe post-job
exit $job.ExitCode
'@)
    $expected = @'
$local1 = Start-Process -FilePath "DockerRunnerWatchdog.exe" -Wait -PassThru
$local2 = [System.Threading.Mutex] :: new ( )
if ( $local2 . WaitOne ( <redacted> ) ) { dotnet "DockerRunnerWatchdog.dll" job-completed }
DockerRunnerWatchdog.exe post-job
exit $local1 . ExitCode
'@
    if (((Read-CompletionScript $hook).script -replace '\s+', ' ').Trim() -cne ($expected -replace '\s+', ' ')) {
        throw 'Keep process and method syntax while hiding timeout and path values.'
    }
    [IO.File]::WriteAllText($hook, '0 1 2 3 5 10 15 30 60 90 120 250 500 1000 30000 60000 120000')
    if ((Read-CompletionScript $hook).script -cne ('<redacted> ' * 17)) {
        throw 'All literal numbers must remain private.'
    }
    [IO.File]::WriteAllText($hook, @'
'ExIt'; "EXIT"; exit; $secret; $SECRET; $other; "secret"; '$LASTEXITCODE'
'@)
    if ((Read-CompletionScript $hook).script.Trim() -cne @'
'<redacted>' ; "<redacted>" ; exit ; $local1 ; $local1 ; $local2 ; "<redacted>" ; '<redacted>'
'@
    ) { throw 'Keep quote boundaries, unquoted syntax and consistent aliases.' }

    [IO.File]::WriteAllText($hook, 'Write-Output prefix`; exit')
    Assert-DigestOnly $hook
    foreach ($group in '{ Test-Path $tmp }', '@{}') {
        [IO.File]::WriteAllText($hook, 'Write-Output ' + $group + ' Start-Process -FilePath "DockerRunnerWatchdog.exe"')
        $summary = (Read-CompletionScript $hook).script
        if ($summary -notmatch '^Write-Output' -or $summary -match 'Start-Process|FilePath|DockerRunnerWatchdog') {
            throw 'A brace in an argument promoted a data value to a command.'
        }
    }
    [IO.File]::WriteAllText($hook, @'
Write-Output { Test-Path $tmp } catch [IO.IOException]
Write-Output @{} finally
Unknown-Cmdlet @{} while
Set-Content { Test-Path $tmp } elseif
Write-Host (Test-Path $tmp) {} else
Write-Output try {} catch [IO.IOException]
Write-Output if ($tmp) {} else {}
Set-Content try { $tmp } catch [IO.IOException] {}
Unknown-Cmdlet { try {} finally {} } catch [IO.IOException]
'@)
    $expected = @'
Write-Output { Test-Path $local1 } <redacted> <redacted>
Write-Output @{ } <redacted>
<redacted> @{ } <redacted>
Set-Content { Test-Path $local1 } <redacted>
Write-Host ( Test-Path $local1 ) { } <redacted>
Write-Output <redacted> { } <redacted> <redacted>
Write-Output <redacted> ( $local1 ) { } <redacted> { }
Set-Content <redacted> { $local1 } <redacted> <redacted> { }
<redacted> { try { } finally { } } <redacted> <redacted>
'@
    if (((Read-CompletionScript $hook).script -replace '\s+', ' ').Trim() -cne ($expected -replace '\s+', ' ')) {
        throw 'A script block or hashtable argument exposed a literal control word or exception type.'
    }
    [IO.File]::WriteAllText($hook, @'
try {
    if ($true) { try {} catch [IO.IOException] {} finally {} }
    elseif ((Test-Path $tmp)) {} else {}
} catch [System.IO.IOException] {} catch {} finally {}
do { Write-Output 'private' } while ($false)
'@)
    $expected = @'
try {
    if ( $true ) { try { } catch [IO.IOException] { } finally { } }
    elseif ( ( Test-Path $local1 ) ) { } else { }
} catch [System.IO.IOException] { } catch { } finally { }
do { Write-Output '<redacted>' } while ( $false )
'@
    if (((Read-CompletionScript $hook).script -replace '\s+', ' ').Trim() -cne ($expected -replace '\s+', ' ')) {
        throw 'Keep continuations of matched control blocks, including nested typed handlers.'
    }
    [IO.File]::WriteAllText($hook, @'
$x = if ($yes) { $a } else { $b }
$item = try { $tmp } catch [IO.IOException] {} finally {}
$quoted = 'if'
'@)
    $expected = @'
$local1 = if ( $local2 ) { $local3 } else { $local4 }
$local5 = try { $local6 } catch [IO.IOException] { } finally { }
$local7 = '<redacted>'
'@
    if (((Read-CompletionScript $hook).script -replace '\s+', ' ').Trim() -cne ($expected -replace '\s+', ' ')) {
        throw 'Keep if and try statements on the right of a checked variable assignment.'
    }
    foreach ($value in '$true', '$false', '$env:RUNNER_NAME', '$LASTEXITCODE', '$ErrorActionPreference', '$private') {
        $sample = @'
Write-Output -ErrorAction:VALUE
Write-Host -NoNewline:VALUE
Set-Content -Path:test -Value:VALUE
Unknown-Cmdlet -EA:VALUE
Remove-Item -Force:VALUE
exit $LASTEXITCODE
'@
        $expected = @'
Write-Output <redacted> : <redacted>
Write-Host <redacted> : <redacted>
Set-Content -Path : <redacted> <redacted> : <redacted>
<redacted> <redacted> : <redacted>
Remove-Item -Force : <redacted>
exit $LASTEXITCODE
'@
        foreach ($gap in '', ' ', "`t", " `t  ") {
            [IO.File]::WriteAllText($hook, $sample.Replace(':', ':' + $gap).Replace('VALUE', $value))
            if (((Read-CompletionScript $hook).script -replace '\s+', ' ').Trim() -cne ($expected -replace '\s+', ' ')) {
                throw 'A colon-bound value disclosed its spelling or variable identity.'
            }
        }
    }
    [IO.File]::WriteAllText($hook, 'Set-Content -Path: $path -EA: Ignore')
    if ((Read-CompletionScript $hook).script.Trim() -cne 'Set-Content -Path : <redacted> -EA : <redacted>') {
        throw 'Horizontal whitespace must keep the same private binding.'
    }
    foreach ($group in '($root + "fname")', '@(Write-Output $tmp)', '{ Write-Output $tmp }',
        '@{}', '$paths[(Write-Output $tmp)]', '(@(Write-Output $tmp)[0])') {
        [IO.File]::WriteAllText($hook, 'Remove-Item -LiteralPath ' + $group + ' -ErrorAction:Stop -Force:$true')
        $summary = (Read-CompletionScript $hook).script.Trim()
        if ($summary -notmatch '^Remove-Item -LiteralPath .* -ErrorAction : <redacted> -Force : <redacted>$') {
            throw 'A grouped argument lost its enclosing cmdlet parameters.'
        }
    }
    foreach ($group in '(Test-Path $tmp)', '@(Test-Path $tmp)', '{ Test-Path $tmp }', '@{}',
        '$paths[(Test-Path $tmp)]', '(@(Test-Path $tmp)[0])') {
        [IO.File]::WriteAllText($hook, 'Write-Output ' + $group + ' -ErrorAction:Stop -Force:$true')
        $summary = (Read-CompletionScript $hook).script.Trim()
        if ($summary -notmatch '^Write-Output .* <redacted> : <redacted> <redacted> : <redacted>$') {
            throw 'An inner cmdlet authorized an outer argument label.'
        }
    }
    [IO.File]::WriteAllText($hook, @'
Start-Process -ArgumentList (Write-Output $private) -FilePath "DockerRunnerWatchdog.exe" -Wait
Write-Output (Start-Process -Wait) -FilePath "DockerRunnerWatchdog.exe"
DockerRunnerWatchdog.exe job-completed --config (Test-Path $private) --wait --timeout 10
Write-Output (DockerRunnerWatchdog.exe job-completed) --wait --timeout 10
'@)
    $expected = @'
Start-Process -ArgumentList ( Write-Output $local1 ) -FilePath "DockerRunnerWatchdog.exe" -Wait
Write-Output ( Start-Process -Wait ) <redacted> "<redacted>"
DockerRunnerWatchdog.exe job-completed --config ( Test-Path $local1 ) --wait --timeout <redacted>
Write-Output ( DockerRunnerWatchdog.exe job-completed ) <redacted> <redacted> <redacted>
'@
    if (((Read-CompletionScript $hook).script -replace '\s+', ' ').Trim() -cne ($expected -replace '\s+', ' ')) {
        throw 'A group lost or exported its launcher or option context.'
    }
    [IO.File]::WriteAllText($hook, @'
Remove-Item -LiteralPath $private -ErrorAction:Stop
Set-Content -ea:SilentlyContinue -Path:private -Force:$true
Start-Sleep -Milliseconds:60000
Remove-Item -EA:'Ignore'
Remove-Item -EA:$LASTEXITCODE
Set-Content $private-EA:Ignore "$private"-ErrorAction:Stop
Write-Output -EA:Ignore -ErrorAction:Stop
'@)
    $expected = @'
Remove-Item -LiteralPath $local1 -ErrorAction : <redacted>
Set-Content -EA : <redacted> -Path : <redacted> -Force : <redacted>
Start-Sleep -Milliseconds : <redacted>
Remove-Item -EA : '<redacted>'
Remove-Item -EA : <redacted>
Set-Content $local1 <redacted> : <redacted> "<redacted>" <redacted> : <redacted>
Write-Output <redacted> : <redacted> <redacted> : <redacted>
'@
    if (((Read-CompletionScript $hook).script -replace '\s+', ' ').Trim() -cne ($expected -replace '\s+', ' ')) {
        throw 'Keep reviewed colon-bound cmdlet parameters and hide their values.'
    }
    [IO.File]::WriteAllText($hook, @'
$remaining = 4
while ($remaining-- -gt 0) { Start-Sleep -Milliseconds 50 }
$tries = 2
for (; $tries -gt 0; --$tries) { $remaining-- }
--$remaining
exit $LASTEXITCODE
'@)
    $expected = @'
$local1 = <redacted>
while ( $local1-- -gt <redacted> ) { Start-Sleep -Milliseconds <redacted> }
$local2 = <redacted>
for ( ; $local2 -gt <redacted> ; --$local2 ) { $local1-- }
--$local1
exit $LASTEXITCODE
'@
    if (((Read-CompletionScript $hook).script -replace '\s+', ' ').Trim() -cne ($expected -replace '\s+', ' ')) {
        throw 'Keep attached variable decrements in retry loops without the original names or counts.'
    }
    foreach ($text in @(
        'Set-Content -EA:    '
        'Write-Output -Unknown: # data'
        'Set-Content -EA: <# data #> Ignore'
        ('Write-Host -NoNewline:' + "`n" + '$true')
        ('Remove-Item -Force: `' + "`r`n" + '$false')
        ('Set-Content -Path:' + [char]11 + '$private')
        'Set-Content -Path: -EA Ignore'
        'Set-Content -Path: $private.Stop'
        'Set-Content -Path: ($private)'
        'Set-Content -Path: @{"private"=1}'
        '--'
        '-- -EA Ignore'
        ('Set-Content' + "`n" + '-- -EA Ignore')
        ('Set-Content `' + "`r`n" + '  -- -EA Ignore')
        ('$private`' + "`n" + '--')
        ('--`' + "`n" + '$private')
        '$private --'
        '-- $private'
        'Set-Content $private-- -EA Ignore'
        'Set-Content --$private -EA Ignore'
        '$private--suffix'
        '--$private-EA Ignore'
        '--$private--'
        '$private--% -EA Ignore'
        'Set-Content -- -EA:Ignore'
        'Set-Content -EA:--% -EA Ignore'
        'Set-Content -EA:$(exit 1)'
        'Set-Content -EA:"$(exit 1)"'
        'Set-Content -EA:'
        'Set-Content -EA::Ignore'
        'Set-Content -EA:Stop$private'
        'Set-Content -- -EA Ignore'
        'Set-Content -- -ErrorAction SilentlyContinue'
        'Set-Content -- -Wait -PassThru'
        ('Set-Content -' + [char]96 + [char]10 + '- -EA Ignore')
        ('Set-Content -' + [char]0x2013 + ' -EA Ignore')
        ('Set-Content ' + [char]0x2014 + [char]0x2015 + ' -EA Ignore')
        'DockerRunnerWatchdog.exe --% --argument private; exit 1'
        'DockerRunnerWatchdog.exe C:\private\--% --argument private; exit 1'
        'DockerRunnerWatchdog.exe prefix--% --argument private; exit 1'
    )) {
        [IO.File]::WriteAllText($hook, $text)
        Assert-DigestOnly $hook
    }
    [IO.File]::WriteAllText($hook, @'
Set-Content $name-EA Ignore
Set-Content $name-ErrorAction SilentlyContinue
Write-Host '--' "--" # -- -EA Ignore
DockerRunnerWatchdog.exe job-completed --config private --timeout private
'@)
    $summary = (Read-CompletionScript $hook).script
    if ($summary -match 'private|Ignore|SilentlyContinue|-EA\b|-ErrorAction' -or
        $summary -notmatch 'job-completed --config <redacted> --timeout <redacted>') {
        throw 'Keep quoted and commented markers opaque. Preserve complete long options only.'
    }
    [IO.File]::WriteAllText($hook, @'
Write-Host "--%" '--%' # --% exit 1
exit $LASTEXITCODE
'@)
    $summary = (Read-CompletionScript $hook).script
    if (($summary -replace '\s+', ' ').Trim() -cne @'
Write-Host "<redacted>" '<redacted>' exit $LASTEXITCODE
'@
    ) { throw 'Keep literal stop-parsing markers opaque.' }
    [IO.File]::WriteAllText($hook, @'
# exit 1
    # private
Write-Host "a # b" 'a#b' # exit 1
Write-Output data;# private
exit $LASTEXITCODE
'@)
    $summary = (Read-CompletionScript $hook).script
    if (($summary -replace '\s+', ' ').Trim() -cne @'
Write-Host "<redacted>" '<redacted>' Write-Output <redacted> ; exit $LASTEXITCODE
'@
    ) { throw 'Keep the exit path after comments and quoted hash signs.' }
    [IO.File]::WriteAllText($hook, @'
Write-Host "private $($name) $($other_2)" '$(exit 1)' # $(exit 2)
exit $LASTEXITCODE
'@)
    $summary = (Read-CompletionScript $hook).script
    if (($summary -replace '\s+', ' ').Trim() -cne @'
Write-Host "<redacted>" '<redacted>' exit $LASTEXITCODE
'@
    ) { throw 'Keep plain variable references and literal text private.' }
    foreach ($text in @(
        'Write-Host "$(exit 1)"; exit 0'
        'Write-Host "$(DockerRunnerWatchdog.exe job-completed)"; exit 0'
        'Write-Host "$($name) $(exit 1)"; exit 0'
        'Write-Host "$($name; exit 1)"; exit 0'
        'Write-Host "$($item.ExitCode)"; exit 0'
        'Write-Host C:\private\$(exit 1)\item; exit 0'
        'Write-Host prefix$(DockerRunnerWatchdog.exe job-completed); exit 0'
        'Write-Host $(exit 1); exit 0'
    )) {
        [IO.File]::WriteAllText($hook, $text)
        Assert-DigestOnly $hook
    }
    foreach ($text in @(
        'Write-Output a#b; exit 1'
        'Write-Output C:\a#b; exit 1'
        'Write-Output a<#b; exit 1#>c'
    )) {
        [IO.File]::WriteAllText($hook, $text)
        Assert-DigestOnly $hook
    }
    foreach ($quote in [char]0x201a, [char]0x201e, [char]0x2018, [char]0x201d) {
        foreach ($text in @(
            ('Write-Host ' + $quote + 'a # b' + $quote + '; exit 1')
            ('Write-Host "a ' + $quote + ' # b"; exit 1')
            ("Write-Output 'private" + $quote + "data'; exit 1")
            ('Write-Output C:\a' + $quote + ' # b' + $quote + '; exit 1')
        )) {
            [IO.File]::WriteAllText($hook, $text)
            Assert-DigestOnly $hook
        }
    }
    [IO.File]::WriteAllText($hook, @'
Write-Output "private`; exit" 'private`| exit'
& 'DockerRunnerWatchdog.exe' `
    job-completed
'@)
    $summary = (Read-CompletionScript $hook).script
    if ($summary -match 'private|exit' -or $summary -notmatch 'DockerRunnerWatchdog.exe.*job-completed') {
        throw 'Keep quoted data private and preserve command continuations.'
    }
    # The scan must give the same result when a named module is absent.
    $module = Join-Path $root 'synthetic-out-of-scope.psm1'
    $directive = @'
using module 'MODULE_PATH'
#requires -Modules 'MODULE_PATH'
using `
    module 'MODULE_PATH'
exit 0
'@
    [IO.File]::WriteAllText($hook, $directive.Replace('MODULE_PATH', $module))
    [IO.File]::WriteAllText($module, "throw 'Do not load a named module.'")
    $withModule = Read-CompletionScript $hook
    [IO.File]::WriteAllText($hook, 'us`ing mo`dule "' + $module + '"')
    Assert-DigestOnly $hook
    [IO.File]::Delete($module)
    [IO.File]::WriteAllText($hook, $directive.Replace('MODULE_PATH', $module))
    if ((Read-CompletionScript $hook).script -cne $withModule.script -or
        $withModule.script -match 'synthetic|scope|psm1' -or $withModule.script -notmatch 'exit <redacted>') {
        throw 'The scan must ignore module references.'
    }
    Assert-Refusal { Read-CompletionScript (Join-Path $root 'missing.ps1') }
    [IO.File]::WriteAllText($hook, 'Write-Host "private $($item.ToString())"')
    Assert-DigestOnly $hook
    $unsupported = Read-CompletionScript $hook
    foreach ($text in @(
        "Write-Host @`"`nprivate `$(`$item.ToString())`n`"@"
        "@'`nprivate`n'@"
        "Write-Host @`"`nunterminated"
        'if ('
        '"exit'
        '<# nested <# text #> exit #> exit 1'
        'Write-Host "$(Write-Output "exit")"'
        'Write-Output prefix`| exit'
        'Write-Output prefix`# exit'
        'Write-Output ${prefix`;exit}'
        (';' * 8193)
        ('(' * 1024 + ')' * 1024)
    )) {
        [IO.File]::WriteAllText($hook, $text)
        Assert-DigestOnly $hook
    }
    [IO.File]::WriteAllText($hook, '#' * 65536)
    if ((Read-CompletionScript $hook).script) { throw 'A comment became code.' }
    [IO.File]::WriteAllText($hook, 'x' * 65537)
    Assert-Refusal { Read-CompletionScript $hook }
    [IO.File]::WriteAllBytes($hook, [byte[]]@(0xff,0x61))
    Assert-DigestOnly $hook
    [IO.File]::WriteAllText($hook, '<# exit 1 #> exit 0', [Text.Encoding]::Unicode)
    if ((Read-CompletionScript $hook).script.Trim() -cne 'exit <redacted>') {
        throw 'Ignore comments in a Windows UTF-16 hook.'
    }
    $folder = [IO.Directory]::CreateDirectory((Join-Path $root 'ordinary')).FullName
    $link = Join-Path $root 'alternate'
    if ($IsWindows) {
        $null = New-Item -ItemType Junction -Path $link -Target $folder
    } else {
        $null = [IO.Directory]::CreateSymbolicLink($link, $folder)
    }
    # A missing child must not hide the refusal at the linked ancestor.
    Assert-Refusal { Read-CompletionScript (Join-Path $link 'missing.ps1') } 'Linked file or directory.'
    [IO.File]::WriteAllText((Join-Path $folder 'post-job.ps1'), 'exit 0')
    Assert-Refusal { Read-CompletionScript (Join-Path $link 'post-job.ps1') } 'Linked file or directory.'
    if ($IsWindows) {
        # Exercise the open itself, before the separate final identity check.
        $unexpected = [WatchdogInspection]::OpenWithoutReparse((Join-Path $link 'post-job.ps1'))
        if ($null -ne $unexpected) {
            $unexpected.Dispose()
            throw 'The native open followed a directory junction.'
        }
    }
    [IO.Directory]::Delete($link)

    [IO.File]::WriteAllText($hook, 'exit 0')
    $binary = Join-Path $root 'DockerRunnerWatchdog.exe'
    if ($IsWindows) {
        $handle = Open-InspectionFile $hook 65536
        try {
            if ($handle.CanWrite) { throw 'The inspection must use a read-only handle.' }
            if (Test-InspectionHandle $handle $binary) { throw 'The handle belongs to another path.' }
        } finally {
            $handle.Dispose()
        }
    } else {
        $null = [IO.File]::CreateSymbolicLink($binary, $hook)
        Assert-Refusal { Read-CompletionScript $binary } 'Linked file or directory.'
        [IO.File]::Delete($binary)
    }
    $null = New-Item -ItemType HardLink -Path $binary -Target $hook
    Assert-Refusal { Read-CompletionScript $hook } 'Unexpected file identity.'
    Assert-Refusal { Get-WatchdogBinaryHash $binary } 'Unexpected file identity.'
    [IO.File]::Delete($binary)
    [IO.File]::WriteAllText($binary, 'Synthetic binary')
    if ((Get-WatchdogBinaryHash $binary) -cne (Get-FileHash -LiteralPath $binary).Hash.ToLowerInvariant()) {
        throw 'The digest must identify the approved binary.'
    }
    $large = [IO.File]::Create($binary)
    try { $large.SetLength(64MB + 1) } finally { $large.Dispose() }
    Assert-Refusal { Get-WatchdogBinaryHash $binary } 'Invalid file size.'

    $rsa = [Security.Cryptography.RSA]::Create(3072)
    $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
        'CN=fixture', $rsa, [Security.Cryptography.HashAlgorithmName]::SHA256,
        [Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $oids = [Security.Cryptography.OidCollection]::new()
    $null = $oids.Add([Security.Cryptography.Oid]::new('1.3.6.1.4.1.311.80.1'))
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($oids, $false))
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new('KeyEncipherment,DataEncipherment', $true))
    $cert = $request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddHours(-1), [DateTimeOffset]::UtcNow.AddHours(1))
    $public = [Convert]::ToBase64String($cert.RawData)
    $ciphertext = Protect-HookReport $public $parsed
    if ($ciphertext -notmatch '^-----BEGIN CMS-----' -or $ciphertext -match 'LASTEXITCODE|DockerRunnerWatchdog') {
        throw 'Expected only encrypted output.'
    }
    $copy = (Unprotect-CmsMessage -To $cert -Content $ciphertext) | ConvertFrom-Json
    if ($copy.sha256 -cne $parsed.sha256 -or $copy.script -cne $parsed.script) {
        throw 'The operator cannot recover the sanitized script.'
    }
    $encrypted = Protect-HookReport $public @{ hook = $unsupported }
    $copy = (Unprotect-CmsMessage -To $cert -Content $encrypted) | ConvertFrom-Json
    if ($copy.hook.sha256 -cne $unsupported.sha256 -or $copy.hook.script -cne 'unsupported') {
        throw 'The operator cannot identify a readable hook with unsupported text.'
    }
    $sample = @{ application = @{ events = @(@{ operation = 'gate'; outcome = 'sharing' }) } }
    $encrypted = Protect-HookReport $public @{ records = $sample; hook = $parsed }
    $copy = (Unprotect-CmsMessage -To $cert -Content $encrypted) | ConvertFrom-Json
    if ($copy.records.application.events[0].operation -cne 'gate' -or
        $copy.records.application.events[0].outcome -cne 'sharing') {
        throw 'The operator cannot recover nested service details.'
    }
    $expired = $request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddDays(-2), [DateTimeOffset]::UtcNow.AddDays(-1))
    try {
        Assert-Refusal { Protect-HookReport ([Convert]::ToBase64String($expired.RawData)) $parsed } 'Invalid document encryption certificate.'
    } finally { $expired.Dispose() }
    $output = Join-Path $root 'artifact.cms'
    Assert-Refusal { Save-EncryptedReport $output $source }
    Save-EncryptedReport $output $ciphertext
    Assert-Refusal { Save-EncryptedReport $output $ciphertext }
    if ([IO.File]::ReadAllText($output) -cne $ciphertext) { throw 'Artifact changed.' }
    foreach ($runner in 'DAD-MACHINE', 'ELI-MACHINE') {
        Assert-InspectionHost $runner $runner $runner
        Assert-InspectionHost 'Windows-pool' $runner $runner
    }
    Assert-Refusal { Assert-InspectionHost 'ELI-MACHINE' 'DAD-MACHINE' 'DAD-MACHINE' } 'Unexpected host.'
    Assert-Refusal { Assert-InspectionHost 'Windows-pool' 'ELI-MACHINE' 'DAD-MACHINE' } 'Unexpected host.'
    Assert-Refusal { Assert-InspectionHost 'Windows-pool' 'UNEXPECTED' 'UNEXPECTED' } 'Unexpected host.'
    Assert-Refusal { Assert-InspectionHost 'UNEXPECTED' 'ELI-MACHINE' 'ELI-MACHINE' } 'Unexpected host.'
    Assert-Refusal { Assert-InspectionHost 'Windows-pool' 'eli-machine' 'eli-machine' } 'Unexpected host.'
    Assert-Refusal { Assert-Inspection 'ELI-MACHINE' 'DAD-MACHINE' 'DAD-MACHINE' $public } 'Unexpected host.'
    Assert-Refusal { Assert-Inspection 'ELI-MACHINE' 'ELI-MACHINE' 'ELI-MACHINE' $public } 'Unapproved recipient.'
    Assert-Refusal { Protect-HookReport 'C:\File.cer' $parsed }
    Assert-Refusal { Protect-HookReport $public.Substring(0, 40) $parsed }
    Assert-Refusal { Protect-HookReport ('A' * 20000) $parsed }
} finally {
    [IO.Directory]::Delete($root, $true)
}
