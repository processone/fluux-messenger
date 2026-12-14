param(
    [Parameter(Mandatory)]
    [string]$BundleDirectory
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-SingleFile {
    param([string]$Directory, [string]$Pattern, [switch]$Recurse)
    $files = @(Get-ChildItem -LiteralPath $Directory -Filter $Pattern -File -Recurse:$Recurse)
    if ($files.Count -ne 1) {
        throw "Expected exactly one '$Pattern' in '$Directory'; found $($files.Count)."
    }
    return $files[0].FullName
}

function Assert-Authenticode {
    param([string]$Path, [string]$Artifact)
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) {
        throw "Authenticode verification failed for ${Artifact}: $($signature.Status) ($($signature.StatusMessage))"
    }
    if ($null -eq $signature.SignerCertificate -or $null -eq $signature.TimeStamperCertificate) {
        throw "Missing Authenticode signer or timestamp for $Artifact."
    }
    Write-Host "Verified Authenticode signature and timestamp: $Artifact"
}

function Expand-Package {
    param([string]$Archive, [string]$Destination, [string]$Type, [string[]]$Members)
    & $sevenZip x -y -bso0 -bsp0 "-t$Type" "-o$Destination" $Archive @Members
    if ($LASTEXITCODE -ne 0) {
        throw "Could not extract '$Archive' (7-Zip exit code $LASTEXITCODE)."
    }
}

$msi = Get-SingleFile (Join-Path $BundleDirectory 'msi') '*.msi'
$nsis = Get-SingleFile (Join-Path $BundleDirectory 'nsis') '*.exe'
foreach ($installer in $msi, $nsis) {
    $signatureFile = Get-Item -LiteralPath "$installer.sig"
    if ($signatureFile.Length -eq 0) {
        throw "The Tauri updater signature is empty: '$installer.sig'."
    }
}
Assert-Authenticode $msi 'MSI installer'
Assert-Authenticode $nsis 'NSIS installer'

$sevenZip = Join-Path $env:ProgramFiles '7-Zip\7z.exe'
$scratch = [System.IO.Directory]::CreateTempSubdirectory('fluux-windows-signatures-').FullName
try {
    # Tauri restores the unsigned loose EXE. WiX embeds the signed application as File Id="Path" in app.cab.
    $msiDirectory = Join-Path $scratch 'msi'
    Expand-Package $msi $msiDirectory 'Compound' @('app.cab')
    Expand-Package (Join-Path $msiDirectory 'app.cab') $msiDirectory 'Cab' @('Path')
    $msiApp = Join-Path $msiDirectory 'fluux.exe'
    Move-Item -LiteralPath (Join-Path $msiDirectory 'Path') -Destination $msiApp
    Assert-Authenticode $msiApp 'MSI application payload'

    $nsisDirectory = Join-Path $scratch 'nsis'
    # Opening the outer PE instead can hide the installer stub from the NSIS extractor.
    Expand-Package $nsis $nsisDirectory 'Nsis'
    Assert-Authenticode (Get-SingleFile $nsisDirectory 'fluux.exe' -Recurse) 'NSIS application payload'
    # NSIS can keep an unsigned uninstaller when the finalizer returns an error.
    Assert-Authenticode (Get-SingleFile $nsisDirectory 'uninstall.exe' -Recurse) 'NSIS uninstaller payload'
} finally {
    Remove-Item -LiteralPath $scratch -Recurse -Force
}
