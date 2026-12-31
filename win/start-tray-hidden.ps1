# Thinking Desktop - Windows Pure Tray Hidden Launcher (Pure ASCII)
# Launches standalone ThinkingDesktopTray.exe in --tray mode with no console window.
# Keeps tray process name isolated from ThinkingDesktopWallpaper.exe so /wallpaper
# toggles and taskkill never misidentify or terminate the system tray host.

param(
  [string]$Root = "",
  [switch]$NoBuild
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($Root)) {
  $Root = Split-Path $PSScriptRoot -Parent
}

function Ensure-BuildEnv {
  if ([string]::IsNullOrWhiteSpace($env:ProgramData))     { $env:ProgramData = "C:\ProgramData" }
  if ([string]::IsNullOrWhiteSpace($env:ALLUSERSPROFILE)) { $env:ALLUSERSPROFILE = "C:\ProgramData" }
  if ([string]::IsNullOrWhiteSpace($env:ProgramFiles))    { $env:ProgramFiles = "C:\Program Files" }
  if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $userDotnet = Join-Path $env:LOCALAPPDATA "Microsoft\dotnet"
    if (Test-Path (Join-Path $userDotnet "dotnet.exe")) {
      if ($env:Path -notlike "*$userDotnet*") { $env:Path = "$userDotnet;$env:Path" }
      if ([string]::IsNullOrWhiteSpace($env:DOTNET_ROOT)) { $env:DOTNET_ROOT = $userDotnet }
    }
  }
}

$existing = Get-Process -Name "ThinkingDesktopTray" -ErrorAction SilentlyContinue
if ($existing) {
  exit 0
}

$trayProjectDir = Join-Path $Root "win\ThinkingDesktopWallpaper"
$trayCsproj = Join-Path $trayProjectDir "ThinkingDesktopTray.csproj"
$trayCandidates = @(
  (Join-Path $trayProjectDir "bin\tray\Release\net8.0-windows\ThinkingDesktopTray.exe"),
  (Join-Path $Root "win\ThinkingDesktopTray.exe")
)

$trayExe = $null
foreach ($cand in $trayCandidates) {
  if (Test-Path $cand) {
    $trayExe = $cand
    break
  }
}

if (-not $trayExe -and -not $NoBuild) {
  Ensure-BuildEnv
  $dotnetCmd = Get-Command dotnet.exe -ErrorAction SilentlyContinue
  if (-not $dotnetCmd) { $dotnetCmd = Get-Command dotnet -ErrorAction SilentlyContinue }
  if ($dotnetCmd -and (Test-Path $trayCsproj)) {
    & $dotnetCmd.Source build $trayCsproj -c Release | Out-Null
    if ($LASTEXITCODE -ne 0) {
      throw ("ThinkingDesktopTray build failed with exit code " + $LASTEXITCODE)
    }
    if (Test-Path $trayCandidates[0]) {
      $trayExe = $trayCandidates[0]
    }
  }
}

if (-not $trayExe -and -not $NoBuild) {
  throw ("ThinkingDesktopTray.exe not found under " + $Root)
}

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $trayExe
$psi.Arguments = "--tray"
$psi.WorkingDirectory = $Root
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
[void][System.Diagnostics.Process]::Start($psi)
