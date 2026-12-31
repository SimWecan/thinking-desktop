# Thinking Desktop - Windows Server Supervisor (Pure ASCII)
# Single-instance crash-healing supervisor for Thinking Desktop Node server.
# - Named Mutex: Local\ThinkingDesktopServerSupervisor
# - Direct .NET ProcessStartInfo holding the real node.exe child PID (no wrapper shell)
# - Exponential crash backoff self-healing restart
# - Graceful shutdown via data\supervisor.stop sentinel file

param(
  [string]$Root = "",
  [string]$NodePath = "",
  [int]$MaxBackoffSec = 30
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($Root)) {
  $Root = Split-Path $PSScriptRoot -Parent
}
if ($MaxBackoffSec -lt 1) {
  $MaxBackoffSec = 30
}

$DataDir = Join-Path $Root "data"
$LogsDir = Join-Path $Root "logs"
$StopFile = Join-Path $DataDir "supervisor.stop"
$PidFile = Join-Path $DataDir "supervisor.pid"
$SupLogFile = Join-Path $LogsDir "supervisor.log"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
New-Item -ItemType Directory -Path $LogsDir -Force | Out-Null

function Write-SupLog {
  param([string]$Message)
  try {
    if (Test-Path $SupLogFile) {
      $fi = Get-Item $SupLogFile -ErrorAction SilentlyContinue
      if ($fi -and $fi.Length -ge 5242880) {
        $bak = $SupLogFile + ".1"
        if (Test-Path $bak) { Remove-Item $bak -Force -ErrorAction SilentlyContinue }
        Move-Item -Path $SupLogFile -Destination $bak -Force -ErrorAction SilentlyContinue
      }
    }
    $ts = [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
    $line = "[" + $ts + "] [supervisor pid=" + $PID + "] " + $Message + "`r`n"
    [System.IO.File]::AppendAllText($SupLogFile, $line, $Utf8NoBom)
  } catch {}
}

function Write-PidState {
  param([int]$ChildPid)
  try {
    $json = '{"supervisorPid":' + $PID + ',"childPid":' + $ChildPid + ',"updatedAt":' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + '}'
    [System.IO.File]::WriteAllText($PidFile, $json + "`r`n", $Utf8NoBom)
  } catch {}
}

function Ensure-SystemEnv {
  if ([string]::IsNullOrWhiteSpace($env:ProgramData))     { $env:ProgramData = "C:\ProgramData" }
  if ([string]::IsNullOrWhiteSpace($env:ALLUSERSPROFILE)) { $env:ALLUSERSPROFILE = "C:\ProgramData" }
  if ([string]::IsNullOrWhiteSpace($env:ProgramFiles))    { $env:ProgramFiles = "C:\Program Files" }
}

function Resolve-NodeExe {
  param([string]$Preferred)
  $cands = @()
  if (-not [string]::IsNullOrWhiteSpace($Preferred)) { $cands += $Preferred }
  $found = Get-Command node.exe -All -ErrorAction SilentlyContinue
  if ($found) {
    foreach ($item in $found) {
      if ($item -and $item.Source) { $cands += $item.Source }
    }
  }
  $cands += "C:\Program Files\nodejs\node.exe"
  if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $cands += (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe")
  }
  foreach ($cand in $cands) {
    if ([string]::IsNullOrWhiteSpace($cand) -or -not (Test-Path $cand)) { continue }
    try {
      $v = (& $cand -v 2>$null).ToString().Trim()
      $parts = $v.TrimStart("v").Split(".")
      $major = 0
      $minor = 0
      [void][int]::TryParse($parts[0], [ref]$major)
      if ($parts.Length -ge 2) { [void][int]::TryParse($parts[1], [ref]$minor) }
      if ($major -gt 22 -or ($major -eq 22 -and $minor -ge 5)) {
        return $cand
      }
    } catch {}
  }
  return $null
}

function Resolve-EntryScript {
  $winMain = Join-Path $Root "win\server-main.mjs"
  if (Test-Path $winMain) { return $winMain }
  $fallback = Join-Path $Root "server\index.mjs"
  if (Test-Path $fallback) { return $fallback }
  return $null
}

function Stop-ChildProcess {
  param([System.Diagnostics.Process]$Proc)
  if ($null -eq $Proc) { return }
  try {
    if (-not $Proc.HasExited) {
      $Proc.Kill()
      [void]$Proc.WaitForExit(3000)
    }
  } catch {}
}

function Wait-BackoffOrStop {
  param([int]$Seconds)
  $steps = $Seconds * 2
  for ($i = 0; $i -lt $steps; $i++) {
    if (Test-Path $StopFile) {
      Remove-Item -Path $StopFile -Force -ErrorAction SilentlyContinue
      Write-SupLog "Stop sentinel detected during backoff; exiting gracefully."
      return $true
    }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\ThinkingDesktopServerSupervisor", [ref]$createdNew)
if (-not $createdNew) {
  Write-SupLog "Mutex Local\ThinkingDesktopServerSupervisor already held; exiting duplicate instance."
  $mutex.Dispose()
  exit 0
}

try {
  Ensure-SystemEnv
  Write-SupLog ("Supervisor started. Root=" + $Root)
  Write-PidState -ChildPid 0

  $consecutiveCrashes = 0
  while ($true) {
    if (Test-Path $StopFile) {
      Remove-Item -Path $StopFile -Force -ErrorAction SilentlyContinue
      Write-SupLog "Stop sentinel detected before launch; exiting gracefully."
      break
    }

    $nodeExe = Resolve-NodeExe -Preferred $NodePath
    if (-not $nodeExe) {
      Write-SupLog "ERROR: Node.js 22.5+ (node.exe) not found; retrying after backoff."
      $consecutiveCrashes++
      $delaySec = [Math]::Min($MaxBackoffSec, [int][Math]::Pow(2, [Math]::Min(5, [Math]::Max(0, $consecutiveCrashes - 1))))
      if (Wait-BackoffOrStop -Seconds $delaySec) { break }
      continue
    }

    $entryScript = Resolve-EntryScript
    if (-not $entryScript) {
      Write-SupLog "ERROR: Server entry script not found; exiting."
      break
    }

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $nodeExe
    $psi.Arguments = '"' + $entryScript + '"'
    $psi.WorkingDirectory = $Root
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    $psi.RedirectStandardOutput = $false
    $psi.RedirectStandardError = $false
    $psi.EnvironmentVariables["TD_SUPERVISED"] = "1"
    $psi.EnvironmentVariables["ProgramData"] = $env:ProgramData
    $psi.EnvironmentVariables["ALLUSERSPROFILE"] = $env:ALLUSERSPROFILE
    $psi.EnvironmentVariables["ProgramFiles"] = $env:ProgramFiles

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    $startedAt = [DateTime]::UtcNow
    $stopRequested = $false

    try {
      if (-not $proc.Start()) {
        throw "Process.Start() returned false."
      }
      $childPid = $proc.Id
      Write-PidState -ChildPid $childPid
      Write-SupLog ("Started child node.exe PID=" + $childPid + " Entry=" + $entryScript)

      while (-not $proc.WaitForExit(500)) {
        if (Test-Path $StopFile) {
          Write-SupLog ("Stop sentinel detected; terminating child PID=" + $childPid)
          Stop-ChildProcess -Proc $proc
          Remove-Item -Path $StopFile -Force -ErrorAction SilentlyContinue
          $stopRequested = $true
          break
        }
      }

      if ($stopRequested) {
        Write-SupLog "Graceful stop completed."
        break
      }

      $exitCode = $proc.ExitCode
      $uptimeSec = [Math]::Round(([DateTime]::UtcNow - $startedAt).TotalSeconds, 2)
      Write-PidState -ChildPid 0

      if (Test-Path $StopFile) {
        Remove-Item -Path $StopFile -Force -ErrorAction SilentlyContinue
        Write-SupLog ("Child PID=" + $childPid + " exited (code=" + $exitCode + ") with stop sentinel present; exiting.")
        break
      }

      if ($uptimeSec -ge 60) {
        $consecutiveCrashes = 1
      } else {
        $consecutiveCrashes++
      }
      $delaySec = [Math]::Min($MaxBackoffSec, [int][Math]::Pow(2, [Math]::Min(5, [Math]::Max(0, $consecutiveCrashes - 1))))
      Write-SupLog ("Child PID=" + $childPid + " exited unexpectedly (code=" + $exitCode + ", uptime=" + $uptimeSec + "s); restarting in " + $delaySec + "s (crash #" + $consecutiveCrashes + ").")

      if (Wait-BackoffOrStop -Seconds $delaySec) { break }
    } catch {
      Write-SupLog ("Launch/monitor error: " + $_.Exception.Message)
      Stop-ChildProcess -Proc $proc
      Write-PidState -ChildPid 0
      $consecutiveCrashes++
      $delaySec = [Math]::Min($MaxBackoffSec, [int][Math]::Pow(2, [Math]::Min(5, [Math]::Max(0, $consecutiveCrashes - 1))))
      if (Wait-BackoffOrStop -Seconds $delaySec) { break }
    } finally {
      try { $proc.Dispose() } catch {}
    }
  }
} finally {
  Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue
  Write-SupLog "Supervisor exiting."
  try { $mutex.ReleaseMutex() } catch {}
  try { $mutex.Dispose() } catch {}
}
