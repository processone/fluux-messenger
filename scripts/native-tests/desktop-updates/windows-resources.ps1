param([Parameter(Mandatory=$true)][string]$Configuration,[Parameter(Mandatory=$true)][ValidateSet('claim','reset','trust','untrust','uninstall','inspect')][string]$Action,[Parameter(Mandatory=$true)][string]$Diagnostic)
$ErrorActionPreference='Stop'
try {
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Resources require a disposable hosted Windows account' }
$config=Get-Content -Raw -LiteralPath $Configuration | ConvertFrom-Json
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
// This type marks script-owned public messages; native exception text remains private.
public sealed class ProofResourceFailure : Exception {
  public string ProductCode { get; private set; }
  public int? ProductState { get; private set; }
  public ProofResourceFailure(string message) : base(message) {}
  public ProofResourceFailure(string message, string productCode, int productState) : base(message) {
    ProductCode=productCode; ProductState=productState;
  }
}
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
      throw new ProofResourceFailure("Credential enumeration failed (Windows error " + Marshal.GetLastWin32Error() + ")");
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
  public static void Remove(string target) { if(!CredDelete(target,1,0)) throw new ProofResourceFailure("Owned credential cleanup failed (Windows error " + Marshal.GetLastWin32Error() + ")"); }
}
'@
function Assert-Stopped {
  $path=([string]$config.application).Replace('\','\\').Replace("'","\'")
  if (@(Get-CimInstance Win32_Process -Filter "ExecutablePath = '$path'").Count -ne 0) { throw [ProofResourceFailure]::new('Stop the fixture before changing its resources') }
}
function Assert-UnregisteredCandidate([string]$ProductCode,[int]$State) {
  if ($State -ne -1) { throw [ProofResourceFailure]::new('Existing candidate MSI registration prevents qualification',$ProductCode,$State) }
}
function Candidate-Products {
  $installer=New-Object -ComObject WindowsInstaller.Installer
  foreach($package in $config.msis) {
    $database=$installer.OpenDatabase([string]$package,0)
    $view=$database.OpenView('SELECT `Value` FROM `Property` WHERE `Property` = ''ProductCode''')
    $null=$view.Execute();$row=$view.Fetch()
    if ($null -eq $row) { throw [ProofResourceFailure]::new('Candidate product identity is missing') }
    $code=[string]$row.StringData(1);$null=$view.Close()
    if ($code -cnotmatch '^\{[0-9A-Fa-f-]{36}\}$') { throw [ProofResourceFailure]::new('Invalid candidate product identity') }
    $view=$database.OpenView('SELECT `FileName`, `Component_` FROM `File`')
    $null=$view.Execute();$components=@()
    while ($null -ne ($row=$view.Fetch())) {
      if (([string]$row.StringData(1) -split '\|')[-1] -ieq 'fluux.exe') { $components+=([string]$row.StringData(2)) }
    }
    $null=$view.Close()
    if ($components.Count -ne 1) { throw [ProofResourceFailure]::new('Candidate executable component is not unique') }
    $component=$components[0].Replace("'","''")
    $view=$database.OpenView("SELECT ``ComponentId`` FROM ``Component`` WHERE ``Component`` = '$component'")
    $null=$view.Execute();$row=$view.Fetch()
    if ($null -eq $row) { throw [ProofResourceFailure]::new('Candidate executable component identity is missing') }
    $guid=[string]$row.StringData(1);$null=$view.Close()
    @{code=$code;component=$guid}
  }
}
function Related-Products {
  $installer=New-Object -ComObject WindowsInstaller.Installer
  @($installer.RelatedProducts('{AC0DBC5C-7B6C-557F-A2AA-5BA7152AC415}'))
}
function Installer-Registrations {
  foreach($hive in @([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryHive]::LocalMachine)) {
    foreach($view in @([Microsoft.Win32.RegistryView]::Registry32,[Microsoft.Win32.RegistryView]::Registry64)) {
      $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey($hive,$view)
      $uninstall=$base.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Uninstall')
      try {
        if ($null -ne $uninstall) {
          foreach($name in $uninstall.GetSubKeyNames()) {
            $key=$uninstall.OpenSubKey($name)
            try {
              if ($key.GetValue('DisplayName') -ieq 'Fluux Messenger' -or $name -ieq 'Fluux Messenger') {
                @{code=$name;msi=($key.GetValue('WindowsInstaller') -eq 1);location=[string]$key.GetValue('InstallLocation');command=[string]$key.GetValue('UninstallString')}
              }
            } finally { $key.Dispose() }
          }
        }
      } finally { if ($null -ne $uninstall) { $uninstall.Dispose() };$base.Dispose() }
    }
  }
}
function Assert-InstallationOwner {
  $marker=Get-Item -LiteralPath $config.marker
  if ($marker.Attributes -band [System.IO.FileAttributes]::ReparsePoint -or [System.IO.File]::ReadAllText([string]$config.marker) -cne [string]$config.owner) { throw [ProofResourceFailure]::new('Installation ownership changed') }
  $directory=Get-Item -LiteralPath (Split-Path -Parent ([string]$config.application))
  if ($directory.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw [ProofResourceFailure]::new('Installation directory ownership changed') }
}
if ($Action -eq 'claim') {
  Assert-Stopped
  if (Test-Path -LiteralPath $config.marker) { throw [ProofResourceFailure]::new('Credential ownership was already claimed') }
  if (@([ProofCredentials]::Names()).Count -ne 0) { throw [ProofResourceFailure]::new('Existing application credentials prevent qualification') }
  if (@(Related-Products).Count -ne 0 -or @(Installer-Registrations).Count -ne 0) { throw [ProofResourceFailure]::new('Existing MSI or NSIS registration prevents qualification') }
  foreach($product in Candidate-Products) {
    $state=[ProofCredentials]::MsiQueryProductState($product.code)
    Assert-UnregisteredCandidate ([string]$product.code) $state
  }
  if (@(Get-ChildItem -LiteralPath (Split-Path -Parent ([string]$config.application)) -Force).Count -ne 0) { throw [ProofResourceFailure]::new('The fixture installation directory must start empty') }
  [System.IO.File]::WriteAllText([string]$config.marker,[string]$config.owner)
} elseif ($Action -eq 'reset') {
  Assert-Stopped
  if ((Get-Item -LiteralPath $config.marker).Attributes -band [System.IO.FileAttributes]::ReparsePoint -or [System.IO.File]::ReadAllText([string]$config.marker) -cne [string]$config.owner) { throw [ProofResourceFailure]::new('Credential ownership changed') }
  foreach($name in [ProofCredentials]::Names()) { [ProofCredentials]::Remove($name) }
  if (@([ProofCredentials]::Names()).Count -ne 0) { throw [ProofResourceFailure]::new('Owned credential cleanup was incomplete') }
} elseif ($Action -eq 'inspect') {
  $installer=New-Object -ComObject WindowsInstaller.Installer
  $identities=@()
  foreach($package in $config.packages) {
    if($package.family -eq 'msi') {
      $database=$installer.OpenDatabase([string]$package.file,0)
      $view=$database.OpenView('SELECT `Value` FROM `Property` WHERE `Property` = ''ProductVersion''')
      $view.Execute();$row=$view.Fetch()
      if ($null -eq $row) { throw [ProofResourceFailure]::new('MSI version is missing') }
      $actual=[string]$row.StringData(1)
      $view.Close()
    } else {
      $info=[System.Diagnostics.FileVersionInfo]::GetVersionInfo([string]$package.file)
      $actual=([string]$info.ProductVersion -split '\.')[0..2] -join '.'
    }
    if ($actual -cne [string]$package.expected) { throw [ProofResourceFailure]::new('Native installer version does not match the candidate identity') }
    $identities+=@{version=$package.version;family=$package.family;packageVersion=$actual}
  }
  [System.IO.File]::WriteAllText([string]$config.identities,($identities|ConvertTo-Json -Depth 4))
} elseif ($Action -eq 'uninstall') {
  Assert-Stopped
  Assert-InstallationOwner
  $installer=New-Object -ComObject WindowsInstaller.Installer
  $products=@(Candidate-Products)
  $registrations=@(Installer-Registrations)
  $related=@(Related-Products)
  $codes=@($products | ForEach-Object { $_.code })
  foreach($code in $related) { if ($codes -notcontains $code) { throw [ProofResourceFailure]::new('An unowned related MSI prevents cleanup') } }
  $installed=@()
  foreach($product in $products) {
    $state=[ProofCredentials]::MsiQueryProductState($product.code)
    if ($state -eq -1) { continue }
    if ($state -ne 5 -or $installer.ComponentPath($product.code,$product.component) -ine [string]$config.application) { throw [ProofResourceFailure]::new('The registered MSI is not installed at the exact fixture executable') }
    $installed+=$product.code
  }
  $uninstaller=Join-Path (Split-Path -Parent ([string]$config.application)) 'uninstall.exe'
  $nsis=$false
  foreach($registration in $registrations) {
    if ($registration.msi) {
      if ($installed -notcontains $registration.code) { throw [ProofResourceFailure]::new('An unowned MSI registration prevents cleanup') }
    } else {
      if ($registration.location.TrimEnd([char]0,[char]92) -ine (Split-Path -Parent ([string]$config.application)) -or $registration.command.Trim('"') -ine $uninstaller) { throw [ProofResourceFailure]::new('The NSIS registration is not the fixture installation') }
      $nsis=$true
    }
  }
  if ($nsis) {
    $file=Get-Item -LiteralPath $uninstaller
    if ($file.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw [ProofResourceFailure]::new('NSIS uninstaller ownership changed') }
  }
  foreach($code in $installed) {
    $process=Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/x',$code,'/qn','/norestart') -Wait -PassThru
    if ($process.ExitCode -ne 0 -or [ProofCredentials]::MsiQueryProductState($code) -ne -1) { throw [ProofResourceFailure]::new('Owned MSI uninstall failed') }
  }
  if ($nsis) {
    $process=Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw [ProofResourceFailure]::new('Owned NSIS uninstall failed') }
  }
  if (@(Related-Products).Count -ne 0 -or @(Installer-Registrations).Count -ne 0) { throw [ProofResourceFailure]::new('Owned installer registration cleanup was incomplete') }
} else {
  $certificate=New-Object System.Security.Cryptography.X509Certificates.X509Certificate2([string]$config.authority)
  $store=New-Object System.Security.Cryptography.X509Certificates.X509Store('Root','CurrentUser')
  $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
  try {
    $existing=$store.Certificates.Find([System.Security.Cryptography.X509Certificates.X509FindType]::FindByThumbprint,$certificate.Thumbprint,$false)
    if($Action -eq 'trust') {
      if($existing.Count -ne 0) { throw [ProofResourceFailure]::new('The disposable authority already exists') }
      $store.Add($certificate)
      if($store.Certificates.Find([System.Security.Cryptography.X509Certificates.X509FindType]::FindByThumbprint,$certificate.Thumbprint,$false).Count -ne 1) { throw [ProofResourceFailure]::new('Authority installation failed') }
    } else {
      if($existing.Count -ne 1) { throw [ProofResourceFailure]::new('Authority ownership changed') }
      $store.Remove($certificate)
      if($store.Certificates.Find([System.Security.Cryptography.X509Certificates.X509FindType]::FindByThumbprint,$certificate.Thumbprint,$false).Count -ne 0) { throw [ProofResourceFailure]::new('Authority removal failed') }
    }
  } finally { $store.Close();$certificate.Dispose() }
}
} catch {
  $original=$_
  $exceptions=New-Object 'System.Collections.Generic.Queue[System.Exception]'
  $exceptions.Enqueue($original.Exception)
  $errors=@()
  while ($exceptions.Count -gt 0) {
    $exception=$exceptions.Dequeue()
    $item=@{type=$exception.GetType().FullName;hresult=$exception.HResult}
    if ($item.type -eq 'ProofResourceFailure') {
      $item.message=$exception.Message
      if ($null -ne $exception.ProductState) { $item.msi=@{productCode=$exception.ProductCode;productState=$exception.ProductState} }
    }
    $errors+=$item
    if ($exception -is [System.AggregateException]) {
      foreach($inner in $exception.InnerExceptions) { $exceptions.Enqueue($inner) }
    } elseif ($null -ne $exception.InnerException) { $exceptions.Enqueue($exception.InnerException) }
  }
  try {
    [System.IO.File]::WriteAllText($Diagnostic,(@{action=$Action;errors=@($errors)}|ConvertTo-Json -Depth 6),(New-Object System.Text.UTF8Encoding($false)))
  } catch {
    throw [System.AggregateException]::new('Resource failure diagnostic could not be written',[System.Exception[]]@($original.Exception,$_.Exception))
  }
  # The caller redirects stderr to private staging, outside the selected artifact folder.
  [Console]::Error.WriteLine($original.Exception.ToString())
  throw $original
}
