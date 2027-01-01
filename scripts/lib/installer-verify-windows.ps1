param([Parameter(Mandatory=$true)][string]$Mode, [Parameter(Mandatory=$true)][string]$RequestPath, [Parameter(Mandatory=$true)][string]$ResultPath)
$ErrorActionPreference = 'Stop'
$req = [System.IO.File]::ReadAllText($RequestPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
function Write-Out($value) {
  $json = $value | ConvertTo-Json -Depth 8 -Compress
  [System.IO.File]::WriteAllText($ResultPath, $json, (New-Object System.Text.UTF8Encoding($false)))
}
function Get-AppProcesses {
  $out = @()
  foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name LIKE 'knowl%'" -ErrorAction SilentlyContinue)) {
    $gp = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
    $h = [long]0; $title = ''; $resp = $null
    if ($gp) { $h = [long]$gp.MainWindowHandle; $title = [string]$gp.MainWindowTitle; $resp = [bool]$gp.Responding }
    $out += [pscustomobject]@{ id = [int]$p.ProcessId; name = [string]$p.Name; executablePath = [string]$p.ExecutablePath; commandLine = [string]$p.CommandLine; mainWindowHandle = $h; mainWindowTitle = $title; responding = $resp }
  }
  return $out
}
if ($Mode -eq 'icons') {
  Add-Type -AssemblyName System.Drawing
  $items = @()
  foreach ($it in @($req.items)) {
    $r = [ordered]@{ id = [string]$it.id; path = [string]$it.path; ok = $false }
    try {
      if (-not (Test-Path -LiteralPath $it.path -PathType Leaf)) { throw 'file not found' }
      $icon = [System.Drawing.Icon]::ExtractAssociatedIcon([string]$it.path)
      if ($null -eq $icon) { throw 'ExtractAssociatedIcon returned null' }
      $bmp = $icon.ToBitmap(); $w = $bmp.Width; $h = $bmp.Height
      $data = $bmp.LockBits((New-Object System.Drawing.Rectangle 0,0,$w,$h), [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
      $stride = $data.Stride; $bytes = New-Object byte[] ($stride * $h)
      [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $bytes, 0, $bytes.Length); $bmp.UnlockBits($data)
      $sha = [System.Security.Cryptography.SHA256]::Create()
      $hash = -join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })
      if ($it.pngPath) { $bmp.Save([string]$it.pngPath, [System.Drawing.Imaging.ImageFormat]::Png); $r.pngPath = [string]$it.pngPath }
      $r.ok = $true; $r.width = [int]$w; $r.height = [int]$h; $r.stride = [int]$stride; $r.pixelFormat = 'Format32bppArgb'; $r.pixelSha256 = $hash
      $bmp.Dispose(); $icon.Dispose()
    } catch { $r.error = $_.Exception.Message }
    $items += [pscustomobject]$r
  }
  Write-Out ([pscustomobject]@{ items = @($items) }); exit 0
}
if ($Mode -eq 'processes') { Write-Out ([pscustomobject]@{ processes = @(Get-AppProcesses) }); exit 0 }
if ($Mode -ne 'snapshot') { throw ('unknown mode: ' + $Mode) }
$dirs = @()
foreach ($d in @($req.installDirs)) {
  $exists = Test-Path -LiteralPath $d -PathType Container
  $entries = @()
  if ($exists) {
    foreach ($e in @(Get-ChildItem -LiteralPath $d -Force -ErrorAction SilentlyContinue)) {
      $isDir = [bool]$e.PSIsContainer; $bytes = $null
      if (-not $isDir) { $bytes = [long]$e.Length }
      $entries += [pscustomobject]@{ name = [string]$e.Name; path = [string]$e.FullName; isDirectory = $isDir; bytes = $bytes }
    }
  }
  $dirs += [pscustomobject]@{ path = [string]$d; exists = [bool]$exists; entries = @($entries) }
}
$ws = New-Object -ComObject WScript.Shell
$lnks = @()
foreach ($d in @($req.shortcutDirs)) {
  if (Test-Path -LiteralPath $d -PathType Container) {
    foreach ($f in @(Get-ChildItem -LiteralPath $d -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.Name -like '*Knowl*' })) {
      try {
        $s = $ws.CreateShortcut($f.FullName)
        $lnks += [pscustomobject]@{ path = [string]$f.FullName; name = [string]$f.Name; targetPath = [string]$s.TargetPath; arguments = [string]$s.Arguments; workingDirectory = [string]$s.WorkingDirectory; iconLocation = [string]$s.IconLocation; description = [string]$s.Description }
      } catch { $lnks += [pscustomobject]@{ path = [string]$f.FullName; name = [string]$f.Name; error = $_.Exception.Message } }
    }
  }
}
$reg = @()
foreach ($r in @($req.registryRoots)) {
  foreach ($item in @(Get-ItemProperty -Path $r -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '*Knowl*' -or $_.PSChildName -like '*com.knowlpad.desktop*' })) {
    $hive = '?'
    if ($item.PSPath -like '*HKEY_CURRENT_USER*') { $hive = 'HKCU' } elseif ($item.PSPath -like '*HKEY_LOCAL_MACHINE*') { $hive = 'HKLM' }
    $reg += [pscustomobject]@{ hive = $hive; key = [string]$item.PSChildName; displayName = [string]$item.DisplayName; displayVersion = [string]$item.DisplayVersion; publisher = [string]$item.Publisher; installLocation = [string]$item.InstallLocation; uninstallString = [string]$item.UninstallString; quietUninstallString = [string]$item.QuietUninstallString; displayIcon = [string]$item.DisplayIcon; windowsInstaller = $item.WindowsInstaller }
  }
}
Write-Out ([pscustomobject]@{ installDirs = @($dirs); shortcuts = @($lnks); registry = @($reg); processes = @(Get-AppProcesses) })
