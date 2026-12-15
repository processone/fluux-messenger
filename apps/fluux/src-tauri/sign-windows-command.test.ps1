Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Release regression: a quoted marker reached Resolve-Path instead of the artifact.
$overlay = Join-Path $PSScriptRoot 'tauri.release-signing.conf.json'
$command = (Get-Content -LiteralPath $overlay -Raw | ConvertFrom-Json).bundle.windows.signCommand
if ($command -is [string]) {
    # Tauri 2.13 splits legacy strings on spaces, without shell quote removal.
    $program, $arguments = $command.Split(' ')
} else {
    $program = $command.cmd
    $arguments = $command.args
}

$scratch = Join-Path ([System.IO.Path]::GetTempPath()) ("Fluux signing " + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $scratch | Out-Null
try {
    $artifact = Join-Path $scratch 'Fluux Messenger.exe'
    Copy-Item -LiteralPath (Join-Path $env:SystemRoot 'System32\where.exe') -Destination $artifact
    $log = Join-Path $scratch 'windows-signing.log'
    $start = [System.Diagnostics.ProcessStartInfo]::new((Get-Command $program -CommandType Application).Source)
    $start.WorkingDirectory = $PSScriptRoot
    $start.Environment.Clear()
    $start.Environment['SystemRoot'] = $env:SystemRoot
    $start.Environment['TEMP'] = $scratch
    $start.Environment['TMP'] = $scratch
    $start.Environment['WINDOWS_SIGNING_LOG'] = $log
    $start.Environment['WINDOWS_CODE_SIGNING_REQUIRED'] = 'true'
    foreach ($argument in $arguments) {
        $start.ArgumentList.Add($(if ($argument -ceq '%1') { $artifact } else { $argument }))
    }

    $child = [System.Diagnostics.Process]::Start($start)
    try {
        $child.WaitForExit()
        $diagnostic = Get-Content -LiteralPath $log -Raw
        if ($child.ExitCode -ne 1 -or $diagnostic -notmatch 'environment variables are missing:') {
            throw "Expected the required signing hook to resolve the artifact and reject missing credentials (exit $($child.ExitCode))."
        }
    } finally {
        $child.Dispose()
    }
} finally {
    Remove-Item -LiteralPath $scratch -Recurse -Force
}
