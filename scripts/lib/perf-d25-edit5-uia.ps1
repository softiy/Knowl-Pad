param([int]$TargetPid, [string]$Edit = '1', [string]$Targets = 'note-0.md')
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System; using System.Runtime.InteropServices;
public class KpEdit5Mouse {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  public static void Click(int x, int y) { SetCursorPos(x, y); System.Threading.Thread.Sleep(80); mouse_event(2,0,0,0,UIntPtr.Zero); System.Threading.Thread.Sleep(70); mouse_event(4,0,0,0,UIntPtr.Zero); }
  public static void Wheel(int x, int y, int delta) { SetCursorPos(x, y); System.Threading.Thread.Sleep(80); mouse_event(0x0800, 0, 0, (uint)delta, UIntPtr.Zero); }
}
'@
$proc = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $proc) { Write-Output 'NO_WINDOW'; exit 1 }
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $proc.Id)
$win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
if (-not $win) { Write-Output 'NO_UIA_WINDOW'; exit 1 }
function Find-Text([string]$name) {
  $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  for ($k = 0; $k -lt $all.Count; $k++) { $e = $all.Item($k); if ($e.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text -and $e.Current.Name -eq $name) { return $e } }
  return $null
}
$names = $Targets.Split(',')
$ready=$false; for ($w=0; $w -lt 30; $w++) { if (Find-Text $names[0]) { $ready=$true; break }; Start-Sleep -Milliseconds 500 }
if (-not $ready) {
  $dirEl = Find-Text 'd0'
  if ($dirEl) { $r = $dirEl.Current.BoundingRectangle; [KpEdit5Mouse]::Click([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2)); Start-Sleep -Milliseconds 1200 }
  for ($w=0; $w -lt 20; $w++) { if (Find-Text $names[0]) { $ready=$true; break }; Start-Sleep -Milliseconds 500 }
}
if (-not $ready) { Write-Output 'WORKSPACE_NOT_READY'; exit 1 }
$wr = $win.Current.BoundingRectangle
$ex = [int]($wr.X + $wr.Width * 0.62); $ey = [int]($wr.Y + $wr.Height * 0.5)
function Tab-Count { $t = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem))); return $t.Count }
for ($i = 0; $i -lt $names.Length; $i++) {
  $name = $names[$i]
  $before = Tab-Count
  $opened = $false
  for ($try=0; $try -lt 4 -and -not $opened; $try++) {
    $el = $null
    for ($w=0; $w -lt 12; $w++) { $el = Find-Text $name; if ($el) { break }; Start-Sleep -Milliseconds 500 }
    if (-not $el) { continue }
    $wr = $win.Current.BoundingRectangle
    for ($s = 0; $s -lt 24; $s++) {
      $r = $el.Current.BoundingRectangle
      if (($r.Y + $r.Height) -gt ($wr.Y + $wr.Height - 90)) {
        [KpEdit5Mouse]::Wheel([int]($wr.X + $wr.Width * 0.1), [int]($wr.Y + $wr.Height * 0.5), -600)
        Start-Sleep -Milliseconds 220
        $el = Find-Text $name
        if (-not $el) { break }
      } elseif ($r.Y -lt ($wr.Y + 60)) {
        [KpEdit5Mouse]::Wheel([int]($wr.X + $wr.Width * 0.1), [int]($wr.Y + $wr.Height * 0.5), 600)
        Start-Sleep -Milliseconds 220
        $el = Find-Text $name
        if (-not $el) { break }
      } else {
        break
      }
    }
    if (-not $el) { continue }
    $r = $el.Current.BoundingRectangle; [KpEdit5Mouse]::Click([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2)); Start-Sleep -Milliseconds 1700
    if ((Tab-Count) -gt $before) { $opened = $true }
  }
  if (-not $opened) { Write-Output ('NOT_OPENED ' + $name); continue }
  if ($Edit -eq '1') {
    [KpEdit5Mouse]::Click($ex, $ey); Start-Sleep -Milliseconds 600
    Set-Clipboard -Value (' edit-marker-' + $i); Start-Sleep -Milliseconds 300
    [System.Windows.Forms.SendKeys]::SendWait('^{END}'); Start-Sleep -Milliseconds 300
    [System.Windows.Forms.SendKeys]::SendWait('^v'); Start-Sleep -Milliseconds 1500
  }
}
Start-Sleep -Seconds 3
$tabs = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem)))
Write-Output ('TABS=' + $tabs.Count)
for ($i = 0; $i -lt $tabs.Count; $i++) { Write-Output ('TAB ' + $tabs.Item($i).Current.Name) }
