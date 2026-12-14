param([Parameter(Mandatory=$true)][string]$Configuration,[switch]$CleanupOnly,[switch]$VerifyStopped)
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
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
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
    'menuitem' { $type = [System.Windows.Automation.ControlType]::MenuItem }
    'text' { $type = [System.Windows.Automation.ControlType]::Text }
    'progress' { $type = [System.Windows.Automation.ControlType]::Text }
    'field' { $type = [System.Windows.Automation.ControlType]::Edit }
    'password' { $type = [System.Windows.Automation.ControlType]::Edit }
    'select' { $type = [System.Windows.Automation.ControlType]::ComboBox }
    'checkbox' { $type = [System.Windows.Automation.ControlType]::CheckBox }
    default { throw 'Unknown native control role' }
  }
  $nameProperty=[System.Windows.Automation.AutomationElement]::NameProperty
  if ($role -eq 'checkbox') { $nameProperty=[System.Windows.Automation.AutomationElement]::AutomationIdProperty }
  $byName = New-Object System.Windows.Automation.PropertyCondition($nameProperty,$name)
  $byType = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,$type)
  $condition = New-Object System.Windows.Automation.AndCondition($byName,$byType)
  if ($role -eq 'progress') {
    $progressControls=@($root.FindAll([System.Windows.Automation.TreeScope]::Descendants,$byType) | Where-Object { -not $_.Current.IsOffscreen -and $_.Current.Name -match '^([0-9]{1,2}|100)%$' })
    if (@($progressControls | ForEach-Object { $_.Current.Name } | Select-Object -Unique).Count -gt 1) { throw 'Conflicting visible updater progress' }
    return ,$progressControls
  }
  if (@('field','password') -contains $role) {
    $protected = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::IsPasswordProperty,($role -eq 'password'))
    $condition = New-Object System.Windows.Automation.AndCondition($condition,$protected)
  }
  return ,$root.FindAll([System.Windows.Automation.TreeScope]::Descendants,$condition)
}
function Assert-Foreground($process) {
  $process.Refresh()
  $window=$process.MainWindowHandle
  $owner=[uint32]0
  if ($window -eq [IntPtr]::Zero -or $process.MainModule.FileName -ine [string]$config.application) { throw 'The live window is not the fixture application' }
  [void][UpdaterProofWindows]::GetWindowThreadProcessId($window,[ref]$owner)
  $foreground=[UpdaterProofWindows]::GetForegroundWindow()
  if ($owner -ne $process.Id) { throw 'The live window is not owned by the fixture process' }
  $foregroundOwner=[uint32]0
  if ($foreground -eq [IntPtr]::Zero) { throw 'No foreground window is available' }
  [void][UpdaterProofWindows]::GetWindowThreadProcessId($foreground,[ref]$foregroundOwner)
  if ($foreground -ne $window) {
    $failure=New-Object System.InvalidOperationException('The exact fixture window is not the foreground window')
    $failure.Data['foregroundRejection']=@{fixturePid=[int]$process.Id;fixtureWindow=$window.ToInt64();foregroundPid=[int]$foregroundOwner;foregroundWindow=$foreground.ToInt64()}
    throw $failure
  }
}
function Send-OwnedKeys($process,[string]$keys,[switch]$ClosesWindow) {
  Assert-Foreground $process
  [System.Windows.Forms.SendKeys]::SendWait($keys)
  if (-not $ClosesWindow) { Assert-Foreground $process }
}
function Focus-App($process) {
  [void][UpdaterProofWindows]::ShowWindow($process.MainWindowHandle,9)
  $screen=[System.Windows.Forms.Screen]::FromHandle($process.MainWindowHandle).WorkingArea
  if ($screen.Width -lt 1000 -or $screen.Height -lt 700) { throw 'The hosted desktop is too small for an unclipped proof window' }
  [void][UpdaterProofWindows]::SetWindowPos($process.MainWindowHandle,[IntPtr]::Zero,[int]($screen.X+($screen.Width-1000)/2),[int]($screen.Y+($screen.Height-700)/2),1000,700,20)
  if ([UpdaterProofWindows]::GetForegroundWindow() -ne $process.MainWindowHandle -and -not [UpdaterProofWindows]::SetForegroundWindow($process.MainWindowHandle)) { throw 'Could not focus the owned native window' }
  Assert-Foreground $process
}
function Exchange([string]$route,$body=$null) {
  $options = @{Uri=([string]$config.endpoint+$route);Headers=@{Authorization=('Bearer '+[string]$config.token)};TimeoutSec=30;UseBasicParsing=$true}
  if ($null -ne $body) { $options.Method='POST';$options.ContentType='application/json';$options.Body=($body | ConvertTo-Json -Depth 8 -Compress) }
  return Invoke-RestMethod @options
}

if ($VerifyStopped) {
  if ($null -ne (Owned-Process)) { throw 'The owned fixture is still running' }
  exit 0
}

if ($CleanupOnly) {
  $owned=Owned-Process
  if ($null -ne $owned) {
    $owned.Kill()
    if (-not $owned.WaitForExit(10000)) { throw 'The owned fixture did not stop' }
  }
  exit 0
}

$deadline = [DateTime]::UtcNow.AddMinutes(20)
while ([DateTime]::UtcNow -lt $deadline) {
  $command = Exchange '/driver/next'
  $id = [int]$command.id
  $op = [string]$command.op
  if ($op -eq 'idle') { continue }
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
      if ($null -ne $app) { $result.pid=[int]$app.Id;$result.window=$app.MainWindowHandle.ToInt64() }
    } elseif ($op -eq 'terminate') {
      if ($null -ne $app) { $app.Kill();$app.WaitForExit(10000) | Out-Null }
    } else {
      if ($null -eq $app) { throw 'The native app is not running' }
      $root = App-Root $app
      if ($op -eq 'query' -and $null -eq $root) { $result.exists=$false }
      elseif ($null -eq $root) { throw 'The native app has no window' }
      elseif ($op -eq 'activate') { Focus-App $app }
      elseif ($op -eq 'assert-foreground') {
        try { Assert-Foreground $app;$result.rejected=$false }
        catch {
          $inspection=$_.Exception.Data['foregroundRejection']
          if ($null -eq $inspection) { throw }
          $result.rejected=$true
          foreach($key in $inspection.Keys) { $result[$key]=$inspection[$key] }
        }
      }
      elseif ($op -eq 'renderer-owner') {
        $port=[int]$command.port
        if ($port -lt 1024 -or $port -gt 65535) { throw 'Invalid fixture renderer port' }
        $bindings=@(Get-NetTCPConnection -LocalPort $port -State Listen)
        if ($bindings.Count -ne 1 -or $bindings[0].LocalAddress -ne '127.0.0.1') { throw 'The renderer is not exclusively bound to loopback' }
        $rendererPid=[uint32]$bindings[0].OwningProcess
        $visited=New-Object 'System.Collections.Generic.HashSet[uint32]'
        while ($rendererPid -ne [uint32]$app.Id) {
          if ($rendererPid -eq 0 -or -not $visited.Add($rendererPid)) { throw 'The renderer is not an owned fixture descendant' }
          $process=Get-CimInstance Win32_Process -Filter "ProcessId = $rendererPid"
          if ($null -eq $process -or $process.Name -ine 'msedgewebview2.exe') { throw 'The renderer is not an owned fixture descendant' }
          $rendererPid=[uint32]$process.ParentProcessId
        }
        $result.port=$port
      }
      elseif ($op -eq 'press') {
        Focus-App $app
        switch ([string]$command.key) {
          'enter' { Send-OwnedKeys $app '{ENTER}' }
          'escape' { Send-OwnedKeys $app '{ESC}' }
          'tab' { Send-OwnedKeys $app '{TAB}' }
          'quit' { Send-OwnedKeys $app '^q' -ClosesWindow }
          default { throw 'Unknown native key' }
        }
      } elseif (@('screenshot','capture') -contains $op) {
        $filename=[string]$command.filename
        if ($filename -cnotmatch '^[a-z0-9-]+\.png$') { throw 'Invalid screenshot name' }
        Focus-App $app
        $bounds=$root.Current.BoundingRectangle
        $screen=[System.Windows.Forms.Screen]::FromHandle($app.MainWindowHandle).Bounds
        if ($bounds.Width -lt 1 -or $bounds.Height -lt 1 -or $bounds.X -lt $screen.X -or $bounds.Y -lt $screen.Y -or $bounds.Right -gt $screen.Right -or $bounds.Bottom -gt $screen.Bottom) { throw 'The native screenshot would be clipped' }
        $bitmap=New-Object System.Drawing.Bitmap([int]$bounds.Width,[int]$bounds.Height)
        $graphics=[System.Drawing.Graphics]::FromImage($bitmap)
        try {
          Assert-Foreground $app
          # PrintWindow renders only the owned HWND, never pixels from overlapping foreign windows.
          $window=$app.MainWindowHandle
          $dc=$graphics.GetHdc()
          try { if (-not [UpdaterProofWindows]::PrintWindow($window,$dc,2)) { throw 'Owned window capture failed' } } finally { $graphics.ReleaseHdc($dc) }
          $app.Refresh()
          if ($app.MainWindowHandle -ne $window) { throw 'Fixture window changed during capture' }
          Assert-Foreground $app
          $destination=if($op -eq 'capture'){[string]$config.captures}else{[string]$config.evidence}
          $bitmap.Save((Join-Path $destination $filename),[System.Drawing.Imaging.ImageFormat]::Png)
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
            if ($command.role -eq 'checkbox') {
              $toggle=$target.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
              $result.checked=$toggle.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On
            }
            if (-not $target.Current.IsPassword -and $command.role -ne 'password' -and $target.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$pattern)) { $result.value=$pattern.Current.Value }
            elseif ($command.role -eq 'select' -and $target.TryGetCurrentPattern([System.Windows.Automation.SelectionPattern]::Pattern,[ref]$pattern)) {
              $selected=$pattern.GetCurrentSelection()
              if ($selected.Count -eq 1) { $result.value=$selected[0].Current.Name }
            }
          }
        } else {
          if ($null -eq $target -or -not $target.Current.IsEnabled) { throw 'The requested native control is unavailable' }
          Focus-App $app
          $target.SetFocus()
          if ($op -eq 'fill') {
            if (@('field','password') -notcontains [string]$command.role -or $target.Current.IsPassword -ne ($command.role -eq 'password')) { throw 'The edit control protection does not match the requested input' }
            Assert-Foreground $app
            $pattern=$target.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
            $pattern.SetValue([string]$command.text)
          } elseif ($op -eq 'select') {
            if ($command.role -ne 'select') { throw 'Expected a channel selector' }
            Send-OwnedKeys $app '%{DOWN}'
            switch ([string]$command.text) {
              'Stable' { Send-OwnedKeys $app '{HOME}{ENTER}' }
              'Beta' { Send-OwnedKeys $app '{END}{ENTER}' }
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
              Assert-Foreground $app
              if (-not [UpdaterProofWindows]::SetCursorPos([int]$point.X,[int]$point.Y)) { throw 'The requested control has no reachable point' }
              Assert-Foreground $app
              [UpdaterProofWindows]::mouse_event(6,0,0,0,[UIntPtr]::Zero)
              Assert-Foreground $app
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
