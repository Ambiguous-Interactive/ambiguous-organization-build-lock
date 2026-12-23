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
'ExIt'; "EXIT"; exit; $secret; $SECRET; $other; "secret"; '$LASTEXITCODE'
'@)
    if ((Read-CompletionScript $hook).script.Trim() -cne @'
'exit' ; "exit" ; exit ; $local1 ; $local1 ; $local2 ; "<redacted>" ; '$LASTEXITCODE'
'@
    ) { throw 'Keep quotes, canonical constants and consistent aliases.' }

    # The scan must give the same result when a named module is absent.
    $module = Join-Path $root 'synthetic-out-of-scope.psm1'
    $directive = @'
using module 'MODULE_PATH'
#requires -Modules 'MODULE_PATH'
us`ing mo`dule 'MODULE_PATH'
using `
    module 'MODULE_PATH'
exit 0
'@
    [IO.File]::WriteAllText($hook, $directive.Replace('MODULE_PATH', $module))
    [IO.File]::WriteAllText($module, "throw 'Do not load a named module.'")
    $withModule = Read-CompletionScript $hook
    [IO.File]::Delete($module)
    if ((Read-CompletionScript $hook).script -cne $withModule.script -or
        $withModule.script -match 'synthetic|scope|psm1' -or $withModule.script -notmatch 'exit 0') {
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
    if ((Read-CompletionScript $hook).script.Trim() -cne 'exit 0') {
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
    [IO.Directory]::Delete($link)

    [IO.File]::WriteAllText($hook, 'exit 0')
    $binary = Join-Path $root 'DockerRunnerWatchdog.exe'
    if ($IsWindows) {
        $handle = [IO.File]::OpenRead($hook)
        try {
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
    $output = Join-Path $root 'artifact.cms'
    Assert-Refusal { Save-EncryptedReport $output $source }
    Save-EncryptedReport $output $ciphertext
    Assert-Refusal { Save-EncryptedReport $output $ciphertext }
    if ([IO.File]::ReadAllText($output) -cne $ciphertext) { throw 'Artifact changed.' }
    if ((Get-AccountClass 'unrelated-credential') -cne 'custom' -or
        (Get-AccountClass 'S-1-5-18') -cne 'system') { throw 'Unexpected account data.' }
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
