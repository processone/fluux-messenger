param(
  [Parameter(Mandatory=$true)][ValidateSet('authority','owned-windows')][string]$Action,
  [ValidatePattern('^[0-9A-F]{40}$')][string]$Thumbprint,
  [ValidateRange(1,2147483647)][int]$OwnerPid,
  [ValidateRange(1,2147483647)][int]$ParentPid,
  [ValidateRange(0,9007199254740991)][long]$StartMs=0
)
# Read-only helper for windows-pre-services.mjs: one JSON line of counts and states, never window text,
# pictures, input or certificate changes.
$ErrorActionPreference='Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'The pre-services helper requires a disposable hosted Windows runner' }
function Write-Report($Value) { [Console]::Out.WriteLine(($Value | ConvertTo-Json -Compress)) }

if ($Action -eq 'authority') {
  if (-not $Thumbprint) { throw 'A thumbprint is required' }
  $store=New-Object System.Security.Cryptography.X509Certificates.X509Store('Root','CurrentUser')
  # Read-only access never raises the confirmation that adding or removing a root does.
  $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]'ReadOnly, OpenExistingOnly')
  try { $count=$store.Certificates.Find([System.Security.Cryptography.X509Certificates.X509FindType]::FindByThumbprint,$Thumbprint,$false).Count }
  finally { $store.Close() }
  Write-Report ([ordered]@{thumbprint=$Thumbprint;count=[int]$count})
  exit 0
}

if (-not $OwnerPid -or -not $ParentPid) { throw 'Owner and parent process identifiers are required' }
$elsewhere=[ordered]@{owner='absent';startMs=$null;dialogs=0;others=0}
$process=Get-CimInstance Win32_Process -Filter "ProcessId = $OwnerPid"
if ($null -eq $process) { Write-Report $elsewhere; exit 0 }
$created=[DateTimeOffset]::new($process.CreationDate).ToUnixTimeMilliseconds()
# The owned child is a powershell.exe started directly by the probe's Node process; once its start time is
# known, a reused identifier no longer matches.
if ($OwnerPid -eq $PID -or $process.ParentProcessId -ne $ParentPid -or $process.Name -ine 'powershell.exe' -or ($StartMs -ne 0 -and $created -ne $StartMs)) {
  $elsewhere.owner='foreign'
  Write-Report $elsewhere
  exit 0
}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
// Reads window ownership, visibility and class only: no messages are sent and no window text is read.
public static class ProbeOwnedWindows {
  delegate bool WindowCallback(IntPtr window, IntPtr parameter);
  [DllImport("user32.dll")] static extern bool EnumThreadWindows(uint thread, WindowCallback callback, IntPtr parameter);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int capacity);
  public static int[] Count(int process, int[] threads) {
    int dialogs = 0, others = 0;
    foreach (int thread in threads) {
      EnumThreadWindows((uint)thread, delegate(IntPtr window, IntPtr parameter) {
        uint owner;
        GetWindowThreadProcessId(window, out owner);
        // A thread identifier reused by another process after the snapshot must not contribute windows.
        if (owner == (uint)process && IsWindowVisible(window)) {
          StringBuilder name = new StringBuilder(256);
          // #32770 is the system dialog class that message boxes use; any other visible window is counted separately.
          if (GetClassName(window, name, name.Capacity) > 0 && name.ToString() == "#32770") dialogs++; else others++;
        }
        return true;
      }, IntPtr.Zero);
    }
    return new int[] { dialogs, others };
  }
}
'@
$threads=@(Get-Process -Id $OwnerPid -ErrorAction SilentlyContinue | ForEach-Object { $_.Threads } | ForEach-Object { [int]$_.Id })
# An empty thread list can be a failed lookup of a live process, so only a missing process record is reported absent.
if ($threads.Count -eq 0) { $elsewhere.owner='unknown'; Write-Report $elsewhere; exit 0 }
$counts=[ProbeOwnedWindows]::Count($OwnerPid,[int[]]$threads)
# The counts belong to the verified child only if the same process still holds the identifier afterwards.
$after=Get-CimInstance Win32_Process -Filter "ProcessId = $OwnerPid"
if ($null -eq $after -or [DateTimeOffset]::new($after.CreationDate).ToUnixTimeMilliseconds() -ne $created) { Write-Report $elsewhere; exit 0 }
Write-Report ([ordered]@{owner='owned';startMs=$created;dialogs=$counts[0];others=$counts[1]})
exit 0
