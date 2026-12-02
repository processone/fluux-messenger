param([Parameter(Mandatory=$true)][string]$Configuration)
$ErrorActionPreference='Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Foreground probes require a disposable hosted Windows account' }
$config=Get-Content -Raw -LiteralPath $Configuration | ConvertFrom-Json
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ForeignProofWindow {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern IntPtr SetWindowLongPtr(IntPtr window,int index,IntPtr value);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window,uint flags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window,out uint process);
}
'@
$parent=[IntPtr]([long]$config.window)
$owner=[uint32]0
[void][ForeignProofWindow]::GetWindowThreadProcessId($parent,[ref]$owner)
if($owner -ne [uint32]$config.pid -or (Get-Process -Id $owner).MainModule.FileName -ine [string]$config.application) { throw 'The target is not the exact fixture' }
$form=New-Object System.Windows.Forms.Form
$form.Text='Foreign updater proof window'
$form.Width=420
$form.Height=180
$form.StartPosition='CenterScreen'
$form.Add_Shown({
  [void][ForeignProofWindow]::SetWindowLongPtr($form.Handle,-8,$parent)
  [void][ForeignProofWindow]::SetForegroundWindow($form.Handle)
  $current=[uint32]0
  [void][ForeignProofWindow]::GetWindowThreadProcessId($form.Handle,[ref]$current)
  if ([ForeignProofWindow]::GetForegroundWindow() -ne $form.Handle -or [ForeignProofWindow]::GetAncestor($form.Handle,3) -ne $parent -or $current -eq $owner -or $current -ne $PID) { throw 'The foreign foreground window was not established' }
  [Console]::WriteLine((@{ready=$true;window=$form.Handle.ToInt64();pid=$PID;ownerWindow=$parent.ToInt64();ownerPid=$owner}|ConvertTo-Json -Compress))
})
$timer=New-Object System.Windows.Forms.Timer
$timer.Interval=15000
$timer.Add_Tick({$form.Close()})
$timer.Start()
try{[System.Windows.Forms.Application]::Run($form)}finally{$timer.Dispose();$form.Dispose()}
