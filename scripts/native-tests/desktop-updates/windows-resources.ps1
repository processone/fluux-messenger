param([Parameter(Mandatory=$true)][string]$Configuration,[Parameter(Mandatory=$true)][ValidateSet('claim','reset','trust','untrust','uninstall','inspect')][string]$Action)
$ErrorActionPreference='Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Resources require a disposable hosted Windows account' }
$config=Get-Content -Raw -LiteralPath $Configuration | ConvertFrom-Json
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class ProofCredentials {
  [StructLayout(LayoutKind.Sequential)] struct Credential {
    public uint Flags,Type; public IntPtr Target,Comment; public long Written;
    public uint BlobSize; public IntPtr Blob; public uint Persist,Count;
    public IntPtr Attributes,Alias,User;
  }
  [DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CredEnumerate(string filter,uint flags,out uint count,out IntPtr rows);
  [DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CredDelete(string target,uint type,uint flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr pointer);
  [DllImport("msi.dll",CharSet=CharSet.Unicode)] public static extern int MsiQueryProductState(string product);
  public static string[] Names() {
    uint count; IntPtr rows;
    if (!CredEnumerate(null,0,out count,out rows)) {
      if (Marshal.GetLastWin32Error()==1168) return new string[0];
      throw new InvalidOperationException("Credential enumeration failed");
    }
    var result=new List<string>();
    try {
      for(int i=0;i<count;i++) {
        var item=Marshal.PtrToStructure<Credential>(Marshal.ReadIntPtr(rows,i*IntPtr.Size));
        var target=Marshal.PtrToStringUni(item.Target);
        if(item.Type==1 && (target=="com.processone.fluux" || target.EndsWith(".com.processone.fluux",StringComparison.Ordinal))) result.Add(target);
      }
    } finally { CredFree(rows); }
    return result.ToArray();
  }
  public static void Remove(string target) { if(!CredDelete(target,1,0)) throw new InvalidOperationException("Owned credential cleanup failed"); }
}
'@
function Assert-Stopped {
  $path=([string]$config.application).Replace('\','\\').Replace("'","\'")
  if (@(Get-CimInstance Win32_Process -Filter "ExecutablePath = '$path'").Count -ne 0) { throw 'Stop the fixture before changing its resources' }
}
if ($Action -eq 'claim') {
  Assert-Stopped
  if (Test-Path -LiteralPath $config.marker) { throw 'Credential ownership was already claimed' }
  if (@([ProofCredentials]::Names()).Count -ne 0) { throw 'Existing application credentials prevent qualification' }
  [System.IO.File]::WriteAllText([string]$config.marker,[string]$config.owner)
} elseif ($Action -eq 'reset') {
  Assert-Stopped
  if ((Get-Item -LiteralPath $config.marker).Attributes -band [System.IO.FileAttributes]::ReparsePoint -or [System.IO.File]::ReadAllText([string]$config.marker) -cne [string]$config.owner) { throw 'Credential ownership changed' }
  foreach($name in [ProofCredentials]::Names()) { [ProofCredentials]::Remove($name) }
  if (@([ProofCredentials]::Names()).Count -ne 0) { throw 'Owned credential cleanup was incomplete' }
} elseif ($Action -eq 'inspect') {
  $installer=New-Object -ComObject WindowsInstaller.Installer
  $identities=@()
  foreach($package in $config.packages) {
    if($package.family -eq 'msi') {
      $database=$installer.OpenDatabase([string]$package.file,0)
      $view=$database.OpenView('SELECT `Value` FROM `Property` WHERE `Property` = ''ProductVersion''')
      $view.Execute();$row=$view.Fetch()
      if ($null -eq $row) { throw 'MSI version is missing' }
      $actual=[string]$row.StringData(1)
      $view.Close()
    } else {
      $info=[System.Diagnostics.FileVersionInfo]::GetVersionInfo([string]$package.file)
      $actual=([string]$info.ProductVersion -split '\.')[0..2] -join '.'
    }
    if ($actual -cne [string]$package.expected) { throw 'Native installer version does not match the candidate identity' }
    $identities+=@{version=$package.version;family=$package.family;packageVersion=$actual}
  }
  [System.IO.File]::WriteAllText([string]$config.identities,($identities|ConvertTo-Json -Depth 4))
} elseif ($Action -eq 'uninstall') {
  Assert-Stopped
  if ([System.IO.File]::ReadAllText([string]$config.marker) -cne [string]$config.owner) { throw 'Installation ownership changed' }
  $installer=New-Object -ComObject WindowsInstaller.Installer
  foreach($package in $config.msis) {
    $database=$installer.OpenDatabase([string]$package,0)
    $view=$database.OpenView('SELECT `Value` FROM `Property` WHERE `Property` = ''ProductCode''')
    $view.Execute()
    $row=$view.Fetch()
    if ($null -eq $row) { throw 'Candidate product identity is missing' }
    $code=$row.StringData(1)
    $view.Close()
    if ($code -cnotmatch '^\{[0-9A-Fa-f-]{36}\}$') { throw 'Invalid candidate product identity' }
    if ([ProofCredentials]::MsiQueryProductState($code) -eq 5) {
      $process=Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/x',$code,'/qn','/norestart') -Wait -PassThru
      if ($process.ExitCode -ne 0) { throw 'Owned MSI uninstall failed' }
    }
  }
  $uninstaller=Join-Path (Split-Path -Parent ([string]$config.application)) 'uninstall.exe'
  if (Test-Path -LiteralPath $uninstaller) {
    $process=Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw 'Owned NSIS uninstall failed' }
  }
} else {
  $certificate=New-Object System.Security.Cryptography.X509Certificates.X509Certificate2([string]$config.authority)
  $store=New-Object System.Security.Cryptography.X509Certificates.X509Store('Root','CurrentUser')
  $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
  try {
    $existing=$store.Certificates.Find([System.Security.Cryptography.X509Certificates.X509FindType]::FindByThumbprint,$certificate.Thumbprint,$false)
    if($Action -eq 'trust') {
      if($existing.Count -ne 0) { throw 'The disposable authority already exists' }
      $store.Add($certificate)
      if($store.Certificates.Find([System.Security.Cryptography.X509Certificates.X509FindType]::FindByThumbprint,$certificate.Thumbprint,$false).Count -ne 1) { throw 'Authority installation failed' }
    } else {
      if($existing.Count -ne 1) { throw 'Authority ownership changed' }
      $store.Remove($certificate)
      if($store.Certificates.Find([System.Security.Cryptography.X509Certificates.X509FindType]::FindByThumbprint,$certificate.Thumbprint,$false).Count -ne 0) { throw 'Authority removal failed' }
    }
  } finally { $store.Close();$certificate.Dispose() }
}
