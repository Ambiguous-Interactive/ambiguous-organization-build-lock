#Requires -Version 7.4
# One protected, manual inspection. Never invoke or import the installed hook.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'read-watchdog-schedule.ps1')
. (Join-Path $PSScriptRoot 'read-watchdog-records.ps1')

function Assert-RegularPath([string]$Path) {
    $parent = [IO.Path]::GetDirectoryName($Path)
    if ($parent) { Assert-RegularPath $parent }
    if ([IO.File]::GetAttributes($Path) -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Linked file or directory.'
    }
}

function Initialize-InspectionType {
    if (!('WatchdogInspection' -as [type])) {
        # Compile only this fixed helper. Never compile hook text.
        Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class WatchdogInspection {
    [StructLayout(LayoutKind.Sequential)]
    private struct UnicodeString {
        public ushort Length, MaximumLength;
        public IntPtr Buffer;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ObjectAttributes {
        public uint Length;
        public IntPtr RootDirectory, ObjectName;
        public uint Attributes;
        public IntPtr SecurityDescriptor, SecurityQualityOfService;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct IoStatusBlock {
        public IntPtr Status, Information;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct FileInfo {
        public FileAttributes Attributes;
        public FILETIME Created, Accessed, Written;
        public uint VolumeSerial, SizeHigh, SizeLow, NumberOfLinks, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, FileShare share,
        IntPtr security, FileMode mode, uint flags, IntPtr template);
    [DllImport("ntdll.dll", ExactSpelling = true)]
    private static extern uint NtOpenFile(out SafeFileHandle file, uint access, ref ObjectAttributes attributes,
        out IoStatusBlock status, FileShare share, uint options);
    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfo info);
    [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, uint size, uint flags);

    public static bool Check(SafeFileHandle file, string expected, bool root) {
        if (file.IsInvalid || !GetFileInformationByHandle(file, out var info) ||
            (info.Attributes & FileAttributes.ReparsePoint) != 0 ||
            info.Attributes.HasFlag(FileAttributes.Directory) != root ||
            (!root && info.NumberOfLinks != 1)) return false;
        string full = @"\\?\" + expected;
        var name = new StringBuilder(full.Length + 1);
        return GetFinalPathNameByHandleW(file, name, (uint)name.Capacity, 0) == full.Length &&
            string.Equals(name.ToString(), full, StringComparison.OrdinalIgnoreCase);
    }

    public static SafeFileHandle OpenWithoutReparse(string path, bool liveLog = false) {
        const uint FILE_TRAVERSE = 0x20, FILE_READ_ATTRIBUTES = 0x80, FILE_READ_DATA = 1, SYNCHRONIZE = 0x100000;
        const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000, FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
        const uint OBJ_CASE_INSENSITIVE = 0x40, OBJ_DONT_REPARSE = 0x1000;
        const uint FILE_SYNCHRONOUS_IO_NONALERT = 0x20, FILE_NON_DIRECTORY_FILE = 0x40;
        const uint STATUS_REPARSE_POINT_ENCOUNTERED = 0xC000050B;

        // Resolve only the drive here. Open all remaining components in
        // one operation that rejects reparses during name resolution.
        string drive = Path.GetPathRoot(path);
        if (drive.Length != 3 || drive[1] != ':' || path.Length == 3 || path.IndexOf(':', 2) >= 0)
            throw new IOException("Invalid local path.");
        using var root = CreateFileW(drive, FILE_TRAVERSE | FILE_READ_ATTRIBUTES,
            FileShare.ReadWrite | FileShare.Delete, IntPtr.Zero, FileMode.Open,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
        if (!Check(root, drive, true)) throw new IOException("Unexpected drive root.");

        string relative = path.Substring(drive.Length);
        var name = new UnicodeString {
            Length = checked((ushort)(relative.Length * 2)),
            MaximumLength = checked((ushort)(relative.Length * 2 + 2))
        };
        var attributes = new ObjectAttributes {
            Length = (uint)Marshal.SizeOf<ObjectAttributes>(),
            RootDirectory = root.DangerousGetHandle(),
            Attributes = OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE
        };
        try {
            name.Buffer = Marshal.StringToHGlobalUni(relative);
            attributes.ObjectName = Marshal.AllocHGlobal(Marshal.SizeOf<UnicodeString>());
            Marshal.StructureToPtr(name, attributes.ObjectName, false);
            uint status = NtOpenFile(out var file, FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                ref attributes, out _, liveLog ? FileShare.ReadWrite | FileShare.Delete : FileShare.Read,
                FILE_SYNCHRONOUS_IO_NONALERT | FILE_NON_DIRECTORY_FILE);
            if (status == 0 && !file.IsInvalid) return file;
            file?.Dispose();
            if (status == STATUS_REPARSE_POINT_ENCOUNTERED) return null;
            throw new IOException("Cannot open inspection file.");
        } finally {
            Marshal.FreeHGlobal(attributes.ObjectName);
            Marshal.FreeHGlobal(name.Buffer);
        }
    }
}
'@
    }
}

function Test-InspectionHandle([IO.FileStream]$File, [string]$Path) {
    if ($IsWindows) { return [WatchdogInspection]::Check($File.SafeFileHandle, $Path, $false) }
    return !(Get-Item -LiteralPath $Path -Force).LinkType
}

function Open-InspectionFile([string]$Path, [long]$Limit, [switch]$LiveLog) {
    if (![IO.Path]::IsPathFullyQualified($Path) -or [IO.Path]::GetFullPath($Path) -cne $Path) {
        throw 'Invalid path.'
    }
    if ($IsWindows) {
        Initialize-InspectionType
        $handle = [WatchdogInspection]::OpenWithoutReparse($Path, $LiveLog.IsPresent)
        if ($null -eq $handle) { throw 'Linked file or directory.' }
        try {
            $file = [IO.FileStream]::new($handle, [IO.FileAccess]::Read)
        } catch {
            $handle.Dispose()
            throw
        }
    } else {
        # Only synthetic fixtures run outside Windows.
        Assert-RegularPath $Path
        $file = if ($LiveLog) { [IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite, Delete') } else { [IO.File]::OpenRead($Path) }
    }
    try {
        if (!(Test-InspectionHandle $file $Path)) { throw 'Unexpected file identity.' }
        if ($file.Length -lt 1 -or $file.Length -gt $Limit) { throw 'Invalid file size.' }
        return $file
    } catch {
        $file.Dispose()
        throw
    }
}

function Get-WatchdogBinaryHash([string]$Path) {
    $file = Open-InspectionFile $Path 64MB
    try {
        return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($file)).ToLowerInvariant()
    } finally {
        $file.Dispose()
    }
}

function Read-CompletionScript([string]$Path) {
    $file = Open-InspectionFile $Path 65536
    try {
        $bytes = [byte[]]::new($file.Length)
        $file.ReadExactly($bytes, 0, $bytes.Length)
    } finally {
        $file.Dispose()
    }
    # A completed read identifies the hook even if we cannot summarize it.
    $result = @{
        sha256 = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
        script = 'unsupported'
    }
    try {
        $result.script = Get-RedactedScript $bytes
    } catch {
        # Never include partial text, the original bytes or a scanner error.
    }
    return $result
}

function Get-CanonicalWords([string]$Words) {
    $dictionary = @{}
    foreach ($word in $Words -split '\s+') { $dictionary[$word] = $word }
    return $dictionary
}

function Get-RedactedScript([byte[]]$Bytes) {
    $encoding = [Text.UTF8Encoding]::new($false, $true)
    if ($bytes.Length -gt 1 -and $bytes[0] -eq 255 -and $bytes[1] -eq 254) {
        $encoding = [Text.UnicodeEncoding]::new($false, $true, $true)
    }
    $source = $encoding.GetString($bytes).TrimStart([char]0xfeff)
    # Check before scanning. A string or path token could absorb these
    # delimiters. U+201A and U+201E fall outside the Pi and Pf classes.
    if ($source -match '[\p{Pi}\p{Pf}\u201a\u201e\x00]') { throw 'Unsupported hook text.' }
    # The PowerShell parser can open files for "using module". Scan text
    # only. This summary does not validate or evaluate PowerShell syntax.
    $pattern = @'
(?ix)
  (?<skip> [\t\f\v ]+ | \x60 \r?\n )
| (?<comment> \#[^\r\n]* | <\# [\s\S]*? \#> )
| (?<newline> \r\n? | \n )
| (?<quoted> '(?: '' | [^'] )*' | "(?: "" | \x60[\s\S] | [^"\x60] )*" )
| (?<unsupported> <\# | @["'] | ["'] )
| (?<prefix> -- )? (?<variable> \$(?: \{ [^}\r\n]+ \} | [\w?:]+ ) ) (?<postfix> -- )?
| (?<type> \[ [a-z][\w.]* \] )
| (?: [a-z]: | \.{1,2} | \w+ ) [\\/] [^\s"'()\[\]{},;\x60|&$]+
| (?: --? )? [\w][\w-]* (?: \.(?:exe|dll|ps1) )?
| @[({] | \$\( | \|\| | && | :: | \+= | \+\+ | --
| .
'@
    $scan = [regex]::new($pattern, [Text.RegularExpressions.RegexOptions]::NonBacktracking, [TimeSpan]::FromSeconds(1))

    # Match unquoted syntax in context. Never allow numeric values. A PIN
    # can look like a timeout. Emit dictionary constants, never token text.
    $syntax = Get-CanonicalWords @'
( ) [ ] { } @{} @{ @( & | || && . , ; : :: = ! + - / * += ++ -eq -ne -gt -ge -lt -le -not -and -or -in -match
$LASTEXITCODE $true $false $null $args $PSScriptRoot $ErrorActionPreference $env:RUNNER_NAME $env:GITHUB_JOB $env:GITHUB_RUN_ID
'@
    $parameters = Get-CanonicalWords @'
-FilePath -ArgumentList -Wait -PassThru -NoNewWindow -Seconds -Milliseconds -ErrorAction -Path -LiteralPath -Force -EA
'@
    $options = Get-CanonicalWords @'
--config --state-root --timeout --timeout-seconds
--job-completed --post-job --runner-root --runner-name --runner-directory --data-root --install-root --root --hook --mode
--runner --runner-id --job --gate --wait --wait-seconds --retry --retry-count --log --log-path --config-path --service
'@
    $statements = Get-CanonicalWords @'
if elseif else switch try catch finally throw break continue return exit while do for foreach function param begin process end
Write-Host Write-Output Write-Warning Write-Error
'@
    $launchers = Get-CanonicalWords 'DockerRunnerWatchdog dotnet pwsh.exe powershell.exe'
    $cmdlets = Get-CanonicalWords 'Start-Process Start-Sleep Join-Path Test-Path New-Object Out-Null Get-Process Remove-Item Set-Content New-Item Clear-Content'
    $types = Get-CanonicalWords @'
[System.Threading.Mutex] [Threading.Mutex] [Mutex] [System.Threading.Semaphore] [Threading.Semaphore]
[System.Threading.SemaphoreSlim] [Threading.SemaphoreSlim] [System.Threading.AbandonedMutexException] [Threading.AbandonedMutexException]
[System.TimeSpan] [TimeSpan] [System.Diagnostics.Stopwatch] [Diagnostics.Stopwatch] [System.DateTime] [DateTime]
[System.IO.File] [IO.File] [System.IO.FileMode] [IO.FileMode] [System.IO.FileShare] [IO.FileShare] [System.IO.FileAccess] [IO.FileAccess]
[System.IO.IOException] [IO.IOException] [System.UnauthorizedAccessException] [UnauthorizedAccessException]
'@
    $members = Get-CanonicalWords @'
WaitOne WaitAny Wait Release ReleaseMutex Dispose CreateMutex new OpenExisting TryOpenExisting FromSeconds FromMinutes FromMilliseconds
StartNew Stop ElapsedMilliseconds ExitCode ToString Open CreateNew ReadWrite None OpenOrCreate Delete WriteAllText
'@
    $verbs = Get-CanonicalWords @'
post-job post-job.ps1 job-completed runner-completed complete completion complete-job job-complete hook completed pre-job post-job-hook
'@
    $binaries = Get-CanonicalWords 'DockerRunnerWatchdog.exe DockerRunnerWatchdog.dll'
    # A newline after a comma or incomplete expression need not start
    # a statement. Keep this state across whitespace and comments.
    $continuations = Get-CanonicalWords @'
, = += + - * / % ! . :: ? : -not -and -or -xor -band -bor -bxor -bnot -shl -shr -as -is -isnot -join -f
-eq -ne -gt -ge -lt -le -in -notin -contains -notcontains -like -notlike -match -notmatch -replace -split
'@
    $fileArguments = Get-CanonicalWords @'
[IO.FileMode] [System.IO.FileMode] [IO.FileAccess] [System.IO.FileAccess] [IO.FileShare] [System.IO.FileShare]
'@
    $actions = Get-CanonicalWords 'Stop Continue SilentlyContinue Ignore'
    $aliases = @{}
    $pairs = @{ '(' = ')'; '@(' = ')'; '[' = ']'; '{' = '}'; '@{' = '}' }
    # Carry a control header through only its own matching group.
    $afterGroup = @{
        'if (' = 'condition'; 'elseif (' = 'condition'; 'condition {' = 'afterIf'
        'try {' = 'afterTry'; 'catch {' = 'afterTry'; 'typedCatch {' = 'afterTry'
        'do {' = 'afterDo'
    }
    $control = ''
    $expected = [Collections.Generic.Stack[hashtable]]::new()
    $script = [Text.StringBuilder]::new()
    $count = 0
    $previous = ''
    $continued = $false
    $assignmentTarget = $false
    $expectVerb = $false
    $flags = $null
    $process = $false
    $receiver = ''
    $expectMember = $false
    $lastEnd = -1
    foreach ($token in $scan.Matches($source)) {
        # An escaped separator can turn an argument into apparent syntax.
        if (!$token.Groups['quoted'].Success -and $token.Value.Contains([char]96) -and
            $token.Value -notmatch '\A\x60\r?\n\z') { throw 'Unsupported hook text.' }
        if ($token.Groups['skip'].Success) {
            if ($previous -eq ':' -and $token.Value -match '[^ \t]') { throw 'Unsupported hook text.' }
            if ($continued -and $token.Value.Contains([char]10)) { throw 'Unsupported hook text.' }
            continue
        }
        if ($token.Groups['comment'].Success) {
            if ($previous -eq ':') { throw 'Unsupported hook text.' }
            # A hash inside a bare argument does not start a comment.
            if ($token.Index -gt 0 -and $source[$token.Index - 1] -notmatch '[ \t\r\n;]') {
                throw 'Unsupported hook text.'
            }
            if ($token.Value.StartsWith('<#') -and $token.Value.IndexOf('<#', 2, [StringComparison]::Ordinal) -ge 0) {
                throw 'Unsupported hook text.'
            }
            continue
        }
        # A bare -- ends parameter binding. Later flags can be path or
        # content values. Reject ambiguous dashes but keep --long-options.
        if (!$token.Groups['quoted'].Success -and ($token.Value -eq '--' -or $token.Value -match '[\u2013-\u2015]')) {
            throw 'Unsupported hook text.'
        }
        # A stop-parsing marker can turn the rest of the line into data.
        # Include the two preceding characters if the scanner split it.
        if (!$token.Groups['quoted'].Success -and $token.Value.Contains('%')) {
            $start = [Math]::Max(0, $token.Index - 2)
            $length = $token.Index + $token.Length - $start
            if ($source.IndexOf('--%', $start, $length, [StringComparison]::Ordinal) -ge 0) {
                throw 'Unsupported hook text.'
            }
        }
        # Bare paths must leave the dollar sign for the scanner. Never
        # summarize a command embedded in an unquoted argument.
        if (!$token.Groups['quoted'].Success -and ($token.Value.Contains('#') -or $token.Value.Contains('$('))) {
            throw 'Unsupported hook text.'
        }
        if (++$count -gt 8192 -or $token.Groups['unsupported'].Success) { throw 'Unsupported hook text.' }
        if ($token.Groups['newline'].Success) {
            if ($continued) { throw 'Unsupported hook text.' }
            $null = $script.Append([char]10)
            $previous = ''
            $assignmentTarget = $false
            $expectVerb = $false
            continue
        }
        $value = $token.Value
        $quote = ''
        if ($token.Groups['quoted'].Success) {
            $quote = if ($value[0] -eq "'") { "'" } else { '"' }
            $value = $value.Substring(1, $value.Length - 2)
            # Only a single plain variable may appear inside an expandable
            # string's subexpression. Other forms can execute hidden code.
            if ($quote -eq '"' -and ($value -creplace '\$\(\$[A-Za-z_][A-Za-z_0-9]*\)', '').Contains('$(')) {
                throw 'Unsupported hook text.'
            }
        } elseif ($value -in '=', '+=' -and !$assignmentTarget) {
            # A bare argument such as tag=value cannot start an expression.
            throw 'Unsupported hook text.'
        }
        # Also recognize case-sensitive and case-insensitive comparisons.
        $continued = !$quote -and ($continuations.ContainsKey($value) -or
            ($value -match '\A-[ci]([a-z]+)\z' -and $continuations.ContainsKey('-' + $Matches[1])))
        $assignmentTarget = $previous -in '', ';', '{' -and $token.Groups['variable'].Success -and
            $value -match '\A\$(?:env:)?[a-z_][a-z_0-9]*\z'
        # A script block or hashtable argument cannot start a handler.
        $continuation = !$quote -and (
            ($control -eq 'afterTry' -and $value -in 'catch', 'finally') -or
            ($control -eq 'afterIf' -and $value -in 'elseif', 'else') -or
            ($control -eq 'afterDo' -and $value -eq 'while'))
        $statementStart = $continuation -or $previous -in '', ';', '|', '||', '&&', '{', '(', '@(', '&' -or
            (!$quote -and $previous -eq '=' -and $value -in 'if', 'try')
        # A checked assignment or return can also start a command. A
        # quoted path in either position is still a data value.
        $commandStart = $statementStart -or $previous -in '=', '+=', 'return'
        if ($commandStart) {
            $flags = $null
            $process = $false
        }
        # Nested commands have their own parameters. Restore the outer
        # command only when the matching group ends.
        $nextControl = ''
        if (!$quote -and $pairs.ContainsKey($value)) {
            if ($expected.Count -ge 128) { throw 'Too much nesting.' }
            $expected.Push(@{
                Close = $pairs[$value]
                Flags = $flags
                Process = $process
                FileOpen = $value -eq '(' -and $previous -eq 'Open'
                Control = $afterGroup["$control $value"]
            })
            $flags = $null
            $process = $false
        } elseif (!$quote -and $value -in ')', ']', '}') {
            if (!$expected.Count -or $expected.Peek().Close -ne $value) { throw 'Unbalanced hook text.' }
            $outer = $expected.Pop()
            $flags = $outer.Flags
            $process = $outer.Process
            $nextControl = $outer.Control
        } elseif ($control -eq 'catch' -and $token.Groups['type'].Success) {
            $nextControl = 'typedCatch'
        }
        $filePosition = ($commandStart -and !$quote) -or $previous -in '&', 'dotnet' -or
            ($process -and $previous -eq '-FilePath')
        $expressionStart = $commandStart -or $previous -in 'exit', 'throw', 'catch'
        $adjacent = $token.Index -eq $lastEnd
        $lastEnd = $token.Index + $token.Length
        # A suffix on a variable or string can look like a flag.
        $argumentStart = $token.Index -gt 0 -and $source[$token.Index - 1] -match '[ \t]'
        $argumentEnd = $lastEnd -eq $source.Length -or $source[$lastEnd] -match '[ \t\r\n;|&)}]'
        # A decrement must touch one plain variable in expression position.
        $prefix = $token.Groups['prefix'].Success
        $postfix = $token.Groups['postfix'].Success
        if ($prefix -or $postfix) {
            $value = $token.Groups['variable'].Value
            if (($prefix -and $postfix) -or $value -cnotmatch '\A\$[A-Za-z_][A-Za-z_0-9]*\z' -or
                $previous -notin '', ';', '{', '(', '@(', '=', '+=', 'return' -or !$argumentEnd) {
                throw 'Unsupported hook text.'
            }
        }
        # A colon-bound value is private even for an unknown parameter
        # or command. Require one complete value before the next argument.
        if ($previous -eq ':') {
            if (!$argumentEnd -or (!$quote -and $value[0] -notmatch '[a-z0-9_$]')) { throw 'Unsupported hook text.' }
            $label = '<redacted>'
        } elseif (!$quote -and $value.StartsWith('-') -and !$argumentEnd -and $source[$lastEnd] -eq ':') {
            if ($lastEnd + 1 -ge $source.Length -or $source[$lastEnd + 1] -eq ':') {
                throw 'Unsupported hook text.'
            }
            $label = if ($argumentStart -and $flags -and $flags.ContainsKey($value) -and $parameters.ContainsKey($value)) {
                $parameters[$value]
            } else { '<redacted>' }
        } elseif ($filePosition -and $argumentEnd -and
            $value -match '(?:\A|[\\/])(DockerRunnerWatchdog\.(?:exe|dll))\z') {
            $label = $binaries[$Matches[1]]
        } elseif ($quote) {
            # All other quoted text is data, even when it matches syntax.
            $label = '<redacted>'
        } elseif ($syntax.ContainsKey($value)) {
            $label = $syntax[$value]
        } elseif ($token.Groups['variable'].Success) {
            if (!$aliases.ContainsKey($value)) { $aliases[$value] = '$local' + ($aliases.Count + 1) }
            $label = $aliases[$value]
        } elseif ($expectVerb -and $verbs.ContainsKey($value)) {
            $label = $verbs[$value]
        } elseif ($flags -and $argumentStart -and $argumentEnd -and $flags.ContainsKey($value)) {
            $label = $flags[$value]
        } elseif ($flags -and $argumentStart -and $argumentEnd -and $previous -in '-ErrorAction', '-EA' -and $actions.ContainsKey($value)) {
            $label = $actions[$value]
        } elseif ($expected.Count -and $expected.Peek().FileOpen -and $previous -eq ',' -and $fileArguments.ContainsKey($value)) {
            $label = $fileArguments[$value]
        } elseif ($expressionStart -and $token.Groups['type'].Success -and $types.ContainsKey($value)) {
            $label = $types[$value]
        } elseif ($adjacent -and $expectMember -and $members.ContainsKey($value)) {
            $label = $members[$value]
        } elseif ($statementStart -and $statements.ContainsKey($value) -and
            ($continuation -or $value -notin 'catch', 'finally', 'else', 'elseif')) {
            $label = $statements[$value]
            if ($label -in 'try', 'catch', 'if', 'elseif', 'do' -and $previous -notin '&', '|', '||', '&&') {
                $nextControl = $label
            }
        } elseif ($commandStart -and $launchers.ContainsKey($value)) {
            $label = $launchers[$value]
        } elseif ($commandStart -and $cmdlets.ContainsKey($value)) {
            $label = $cmdlets[$value]
            $process = $label -eq 'Start-Process'
            $flags = $parameters
        } else {
            $label = '<redacted>'
        }
        $expectVerb = (($commandStart -or $previous -eq 'dotnet') -and $binaries.ContainsKey($label)) -or
            $label -eq 'DockerRunnerWatchdog' -or
            ($previous -eq '&' -and $token.Groups['variable'].Success)
        if ($expectVerb) { $flags = $options }
        # Only adjacent variable.member and [Type]::member forms qualify.
        $expectMember = $adjacent -and $receiver -and $label -eq $receiver
        $receiver = ''
        if ($expressionStart -and $token.Groups['variable'].Success) { $receiver = '.' }
        if ($types.ContainsKey($label)) { $receiver = '::' }
        if ($prefix) { $label = '--' + $label }
        if ($postfix) { $label += '--' }
        $control = $nextControl
        $previous = $label
        $null = $script.Append($quote).Append($label).Append($quote).Append(' ')
    }
    if ($previous -eq ':' -or $expected.Count) { throw 'Unbalanced hook text.' }
    return $script.ToString()
}

function Protect-HookReport([string]$Recipient, [hashtable]$Report) {
    if (!$Recipient -or $Recipient.Length -gt 8192) { throw 'Invalid recipient size.' }
    $der = [Convert]::FromBase64String($Recipient)
    if ([Security.Cryptography.X509Certificates.X509Certificate2]::GetCertContentType($der) -ne 'Cert') {
        throw 'Expected a public certificate.'
    }
    $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($der)
    $rsa = $null
    try {
        $rsa = $cert.PublicKey.GetRSAPublicKey()
        if ($cert.HasPrivateKey -or [Convert]::ToBase64String($cert.RawData) -cne $Recipient -or
            $cert.NotBefore -gt [DateTime]::Now -or $cert.NotAfter -le [DateTime]::Now -or
            !$rsa -or $rsa.get_KeySize() -lt 3072 -or
            '1.3.6.1.4.1.311.80.1' -notin $cert.Extensions['2.5.29.37'].EnhancedKeyUsages.Value) {
            throw 'Invalid document encryption certificate.'
        }
        $json = ConvertTo-Json -InputObject $Report -Depth 6 -Compress -WarningAction Stop
        return Protect-CmsMessage -To $cert -Content $json
    } finally {
        if ($rsa) { $rsa.Dispose() }
        $cert.Dispose()
    }
}

function Assert-InspectionHost([string]$Target, [string]$Runner, [string]$Machine) {
    if ((!$Runner.Equals('DAD-MACHINE') -and !$Runner.Equals('ELI-MACHINE')) -or
        !$Machine.Equals($Runner) -or (!$Target.Equals($Runner) -and !$Target.Equals('Windows-pool'))) {
        throw 'Unexpected host.'
    }
}

function Assert-Inspection([string]$Target, [string]$Runner, [string]$Machine, [string]$Recipient) {
    Assert-InspectionHost $Target $Runner $Machine
    # The public certificate expires in three days. Changing the recipient
    # requires another protected review, even for a user with dispatch access.
    if (!$Recipient -or $Recipient.Length -gt 8192) { throw 'Missing or oversized public certificate.' }
    $digest = [Security.Cryptography.SHA256]::HashData([Convert]::FromBase64String($Recipient))
    if ([Convert]::ToHexString($digest) -ne '443508d134a7d01eb6e38573adf20a4259e47d501da65400f2e49b44e0340fff') {
        throw 'Unapproved recipient.'
    }
    $null = Protect-HookReport $Recipient @{ check = 'recipient' }
}

function Get-WatchdogReport {
    $report = @{
        machine = $env:RUNNER_NAME
        hook = 'unavailable'
        fingerprints = @()
        records = Get-WatchdogRecords
    }
    try {
        $report.hook = Read-CompletionScript 'C:\ProgramData\DockerRunnerWatchdog\hooks\post-job.ps1'
    } catch {
        # Local exceptions can include private data.
    }
    # Never follow service arguments, settings or paths from a record.
    $known = @{
        startup = 'hooks\pre-job.ps1'
        service = 'service.ps1'
        watchdog = 'DockerRunnerWatchdog.ps1'
        maintenance = 'maintenance.ps1'
        cleanup = 'cleanup.ps1'
        'service-script' = 'scripts\service.ps1'
        'maintenance-script' = 'scripts\maintenance.ps1'
    }
    if ('DAD-MACHINE'.Equals($report.machine)) {
        $known['maintenance-invoke'] = 'maintenance\Invoke-UnityHelpersMaintenance.ps1'
        $known['maintenance-module'] = 'maintenance\RunnerMaintenance.psm1'
        $known['maintenance-platform'] = 'maintenance\Ensure-UnityPlatformModules.ps1'
    }
    $root = 'C:\ProgramData\DockerRunnerWatchdog'
    foreach ($id in $known.Keys) {
        try {
            $hash = Get-WatchdogBinaryHash "$root\$($known[$id])"
            $report.fingerprints += @{ id = $id; sha256 = $hash }
        } catch { }
    }
    foreach ($location in 'data', 'program') {
        $directory = if ($location -eq 'data') { $root } else { 'C:\Program Files\DockerRunnerWatchdog' }
        foreach ($child in '', 'bin\', 'app\') {
            foreach ($suffix in 'exe', 'dll') {
                $path = "$directory\$child" + "DockerRunnerWatchdog.$suffix"
                try {
                    $hash = Get-WatchdogBinaryHash $path
                    $subfolder = if ($child) { $child.TrimEnd('\') } else { 'root' }
                    $id = "$location-$subfolder-$suffix"
                    $report.fingerprints += @{ id = $id; sha256 = $hash }
                } catch { }
            }
        }
    }
    return $report
}

function Save-EncryptedReport([string]$Path, [string]$Ciphertext) {
    if ($Ciphertext -cnotmatch '\A-----BEGIN CMS-----[\r\n]+[A-Za-z0-9+/=\r\n]+-----END CMS-----[\r\n]*\z') {
        throw 'Expected CMS ciphertext.'
    }
    $file = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        $bytes = [Text.Encoding]::ASCII.GetBytes($Ciphertext)
        $file.Write($bytes, 0, $bytes.Length)
    } finally {
        $file.Dispose()
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    try {
        if (!$IsWindows -or $env:GITHUB_RUN_ID -notmatch '\A[1-9][0-9]*\z' -or
            $env:GITHUB_RUN_ATTEMPT -notmatch '\A[1-9][0-9]*\z') { throw 'Invalid context.' }
        $recipient = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'watchdog-recipient.b64')).Trim()
        Assert-Inspection $env:TARGET $env:RUNNER_NAME ([Environment]::MachineName) $recipient
        $payload = Protect-HookReport $recipient (Get-WatchdogReport)
        $name = "watchdog-$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT.cms"
        Save-EncryptedReport ([IO.Path]::Combine($env:RUNNER_TEMP, $name)) $payload
    } catch {
        [Console]::Error.WriteLine('Watchdog inspection failed. Check the target, permissions and approved certificate.')
        exit 1
    }
}
