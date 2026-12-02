param([Parameter(Mandatory=$true)][string]$Configuration)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Native UI proof requires a disposable hosted Windows runner' }
$config = Get-Content -Raw -LiteralPath $Configuration | ConvertFrom-Json
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase,System.Windows.Forms,System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class UpdaterProofWindows {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
'@
[void][UpdaterProofWindows]::SetProcessDPIAware()

function Owned-Process {
  $path = ([string]$config.application).Replace('\','\\').Replace("'","\'")
  $rows = @(Get-CimInstance Win32_Process -Filter "ExecutablePath = '$path'" | Select-Object ProcessId)
  if ($rows.Count -gt 1) { throw 'More than one process owns the fixture application' }
  if ($rows.Count -eq 0) { return $null }
  return Get-Process -Id $rows[0].ProcessId
}
function App-Root($process) {
  $process.Refresh()
  if ($process.MainWindowHandle -eq [IntPtr]::Zero) { return $null }
  return [System.Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
}
function Find-Controls($root,[string]$role,[string]$name) {
  switch ($role) {
    'button' { $type = [System.Windows.Automation.ControlType]::Button }
    'text' { $type = [System.Windows.Automation.ControlType]::Text }
    'field' { $type = [System.Windows.Automation.ControlType]::Edit }
    'password' { $type = [System.Windows.Automation.ControlType]::Edit }
    'select' { $type = [System.Windows.Automation.ControlType]::ComboBox }
    'checkbox' { $type = [System.Windows.Automation.ControlType]::CheckBox }
    default { throw 'Unknown native control role' }
  }
  $byName = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty,$name)
  $byType = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,$type)
  $condition = New-Object System.Windows.Automation.AndCondition($byName,$byType)
  return ,$root.FindAll([System.Windows.Automation.TreeScope]::Descendants,$condition)
}
function Focus-App($process) {
  [void][UpdaterProofWindows]::ShowWindow($process.MainWindowHandle,9)
  $screen=[System.Windows.Forms.Screen]::FromHandle($process.MainWindowHandle).WorkingArea
  if ($screen.Width -lt 1000 -or $screen.Height -lt 700) { throw 'The hosted desktop is too small for an unclipped proof window' }
  [void][UpdaterProofWindows]::SetWindowPos($process.MainWindowHandle,[IntPtr]::Zero,[int]($screen.X+($screen.Width-1000)/2),[int]($screen.Y+($screen.Height-700)/2),1000,700,20)
  if ([UpdaterProofWindows]::GetForegroundWindow() -ne $process.MainWindowHandle -and -not [UpdaterProofWindows]::SetForegroundWindow($process.MainWindowHandle)) { throw 'Could not focus the owned native window' }
}
function Exchange([string]$route,$body=$null) {
  $options = @{Uri=([string]$config.endpoint+$route);Headers=@{Authorization=('Bearer '+[string]$config.token)};TimeoutSec=30;UseBasicParsing=$true}
  if ($null -ne $body) { $options.Method='POST';$options.ContentType='application/json';$options.Body=($body | ConvertTo-Json -Depth 8 -Compress) }
  return Invoke-RestMethod @options
}

$deadline = [DateTime]::UtcNow.AddMinutes(20)
while ([DateTime]::UtcNow -lt $deadline) {
  $command = Exchange '/driver/next'
  $id = [int]$command.id
  $op = [string]$command.op
  if ($op -eq 'finish') {
    $acknowledgement = Exchange '/driver/result' @{id=$id;ok=$true}
    if (-not $acknowledgement.accepted) { throw 'The controller did not accept the completed session' }
    exit 0
  }
  $result = @{id=$id}
  try {
    $app = Owned-Process
    if ($op -eq 'launch') {
      if ($null -ne $app) { throw 'The fixture app is already running' }
      $start = New-Object System.Diagnostics.ProcessStartInfo
      $start.FileName = [string]$config.application
      $start.WorkingDirectory = Split-Path -Parent $start.FileName
      $start.UseShellExecute = $false
      [void][System.Diagnostics.Process]::Start($start)
    } elseif ($op -eq 'state') {
      $result.running = $null -ne $app
      if ($null -ne $app) { $result.pid=[int]$app.Id }
    } elseif ($op -eq 'terminate') {
      if ($null -ne $app) { $app.Kill();$app.WaitForExit(10000) | Out-Null }
    } else {
      if ($null -eq $app) { throw 'The native app is not running' }
      $root = App-Root $app
      if ($op -eq 'query' -and $null -eq $root) { $result.exists=$false }
      elseif ($null -eq $root) { throw 'The native app has no window' }
      elseif ($op -eq 'activate') { Focus-App $app }
      elseif ($op -eq 'press') {
        Focus-App $app
        switch ([string]$command.key) {
          'enter' { [System.Windows.Forms.SendKeys]::SendWait('{ENTER}') }
          'escape' { [System.Windows.Forms.SendKeys]::SendWait('{ESC}') }
          'tab' { [System.Windows.Forms.SendKeys]::SendWait('{TAB}') }
          'quit' { [System.Windows.Forms.SendKeys]::SendWait('^q') }
          default { throw 'Unknown native key' }
        }
      } elseif ($op -eq 'screenshot') {
        $filename=[string]$command.filename
        if ($filename -cnotmatch '^[a-z0-9-]+\.png$') { throw 'Invalid screenshot name' }
        Focus-App $app
        $bounds=$root.Current.BoundingRectangle
        $screen=[System.Windows.Forms.Screen]::FromHandle($app.MainWindowHandle).Bounds
        if ($bounds.Width -lt 1 -or $bounds.Height -lt 1 -or $bounds.X -lt $screen.X -or $bounds.Y -lt $screen.Y -or $bounds.Right -gt $screen.Right -or $bounds.Bottom -gt $screen.Bottom) { throw 'The native screenshot would be clipped' }
        $bitmap=New-Object System.Drawing.Bitmap([int]$bounds.Width,[int]$bounds.Height)
        $graphics=[System.Drawing.Graphics]::FromImage($bitmap)
        try {
          $graphics.CopyFromScreen([int]$bounds.X,[int]$bounds.Y,0,0,$bitmap.Size)
          $bitmap.Save((Join-Path ([string]$config.evidence) $filename),[System.Drawing.Imaging.ImageFormat]::Png)
        } finally { $graphics.Dispose();$bitmap.Dispose() }
        $result.filename=$filename
      } elseif (@('query','click','fill','select') -contains $op) {
        $controls=Find-Controls $root ([string]$command.role) ([string]$command.name)
        $target=if($controls.Count -gt 0){$controls[0]}else{$null}
        if ($op -eq 'query') {
          $result.exists=$null -ne $target
          $result.count=[int]$controls.Count
          if ($null -ne $target) {
            $result.enabled=$target.Current.IsEnabled
            $result.label=$target.Current.Name
            $pattern=$null
            if (-not $target.Current.IsPassword -and $command.role -ne 'password' -and $target.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$pattern)) { $result.value=$pattern.Current.Value }
          }
        } else {
          if ($null -eq $target -or -not $target.Current.IsEnabled) { throw 'The requested native control is unavailable' }
          Focus-App $app
          $target.SetFocus()
          if ($op -eq 'fill') {
            $pattern=$target.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
            $pattern.SetValue([string]$command.text)
          } elseif ($op -eq 'select') {
            if ($command.role -ne 'select') { throw 'Expected a channel selector' }
            [System.Windows.Forms.SendKeys]::SendWait('%{DOWN}')
            switch ([string]$command.text) {
              'Stable' { [System.Windows.Forms.SendKeys]::SendWait('{HOME}{ENTER}') }
              'Beta' { [System.Windows.Forms.SendKeys]::SendWait('{END}{ENTER}') }
              default { throw 'Unknown release channel' }
            }
          } elseif ($command.role -eq 'checkbox') {
            $pattern=$target.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
            $pattern.Toggle()
          } else {
            $pattern=$null
            if ($target.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) { $pattern.Invoke() }
            else {
              $point=$target.GetClickablePoint()
              if (-not [UpdaterProofWindows]::SetCursorPos([int]$point.X,[int]$point.Y)) { throw 'The requested control has no reachable point' }
              [UpdaterProofWindows]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
              [UpdaterProofWindows]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
            }
          }
        }
      } else { throw 'Unknown native command' }
    }
    $result.ok=$true
  } catch {
    $result.ok=$false
    # Provider exceptions can include input values; report the operation, never the password.
    $result.error='Native UI command failed: '+$op
  }
  $acknowledgement=Exchange '/driver/result' $result
  if (-not $acknowledgement.accepted) { throw 'The controller rejected the native result' }
}
throw 'Native proof driver deadline exceeded'
