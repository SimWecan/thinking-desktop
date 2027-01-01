# Thinking Desktop - Windows online installer (per-user, no admin required)
#
# For one-line install: download package -> install to %LOCALAPPDATA%\Thinking Desktop -> register logon autostart
# -> deploy and start wallpaper host; does not auto-bind or read local AI clients by default -> open native console.
# Runs install/upgrade in place by default (backs up and restores config/ and data/ to keep bindings and history).
# Set $env:TD_SKIP_INSTALL="1" to skip download/install and only run configuration when service is already running; TD_FORCE=1 also supported.
#
# Usage (PowerShell):
#   irm <download-page>/install-online.ps1 | iex
#   # Pure tray ledger mode (no wallpaper):
#   $env:TD_MODE="ledger"; irm <download-page>/install-online.ps1 | iex
#   # Or run locally:
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-online.ps1 -Mode ledger
#
# Optional env vars: TD_RELEASE_BASE / TD_INSTALL_DIR / TD_MODE=full|ledger / TD_NO_OPEN=1 / TD_SKIP_PREREQ=1

param(
  [string]$Mode = ""
)

$ErrorActionPreference = "Stop"
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

$Base = if ($env:TD_RELEASE_BASE) { $env:TD_RELEASE_BASE } else { "https://software.terrafin.top/downloads" }
$InstallDir = if ($env:TD_INSTALL_DIR) { $env:TD_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "Thinking Desktop" }
$OpenConsole = ($env:TD_NO_OPEN -ne "1")
$SkipPrereq = ($env:TD_SKIP_PREREQ -eq "1")
$SkipInstall = ($env:TD_SKIP_INSTALL -eq "1")
$Force = ($env:TD_FORCE -eq "1")
$EnableClients = ($env:TD_ENABLE_CLIENTS -eq "1") # data capture consent must be explicit
$InstallMode = if (-not [string]::IsNullOrWhiteSpace($Mode)) {
  $Mode.Trim().ToLower()
} elseif (-not [string]::IsNullOrWhiteSpace($env:TD_MODE)) {
  $env:TD_MODE.Trim().ToLower()
} else {
  "full"
}
$Tmp = Join-Path $env:TEMP ("td-install-" + [guid]::NewGuid().ToString("N"))

function Say($m)  { Write-Host $m }
function Step($m) { Write-Host $m -ForegroundColor Cyan }
function Warn($m) { Write-Host $m -ForegroundColor Yellow }
function Die($m)  { Write-Host ("ERROR: " + $m) -ForegroundColor Red; exit 1 }

if ($InstallMode -ne "full" -and $InstallMode -ne "ledger") {
  Die ("Unsupported Mode parameter: " + $InstallMode + " (only full or ledger)")
}

function Ensure-WindowsEnv {
  # Ensure system directory env vars exist in minimal shells / containers / Git Bash to avoid NuGet/dotnet path errors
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

function RefreshPath {
  $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $parts = @()
  if ($machinePath) { $parts += $machinePath }
  if ($userPath) { $parts += $userPath }
  if ($parts.Count -gt 0) { $env:Path = ($parts -join ";") }
  Ensure-WindowsEnv
}

function Resolve-ServiceUrl {
  $port = 7799
  $runtimeFile = Join-Path $InstallDir "data\runtime.json"
  if (Test-Path $runtimeFile) {
    try {
      $rt = Get-Content -Path $runtimeFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($rt -and $rt.activePort) {
        $p = 0
        if ([int]::TryParse($rt.activePort.ToString(), [ref]$p) -and $p -ge 1 -and $p -le 65535) {
          $port = $p
        }
      }
    } catch {}
  }
  return ("http://127.0.0.1:" + $port)
}

function Invoke-LocalHttp {
  param(
    [Parameter(Mandatory = $true)][string]$Uri,
    [string]$Method = "GET",
    [string]$Body = $null,
    [string]$ContentType = $null,
    [int]$TimeoutSec = 5,
    [System.Net.CookieContainer]$Cookies = $null
  )
  $req = [System.Net.HttpWebRequest]::Create($Uri)
  $req.Method = $Method
  $req.Timeout = $TimeoutSec * 1000
  $req.ReadWriteTimeout = $TimeoutSec * 1000
  # Disable system and env proxies to connect directly to 127.0.0.1 (works on Windows PowerShell 5.1 and PowerShell 7)
  $req.Proxy = New-Object System.Net.WebProxy
  if ($Cookies) { $req.CookieContainer = $Cookies }
  if ($ContentType) { $req.ContentType = $ContentType }
  if ($null -ne $Body) {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($Body)
    $req.ContentLength = $bytes.Length
    $stream = $req.GetRequestStream()
    try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
  }
  $resp = $req.GetResponse()
  try {
    $code = [int]$resp.StatusCode
    $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
    try { $text = $reader.ReadToEnd() } finally { $reader.Dispose() }
    return [PSCustomObject]@{ StatusCode = $code; Content = $text }
  } finally {
    $resp.Close()
  }
}

$script:Service = Resolve-ServiceUrl

function ServiceUp {
  $candidates = @((Resolve-ServiceUrl))
  if ($candidates[0] -ne "http://127.0.0.1:7799") {
    $candidates += "http://127.0.0.1:7799"
  }
  foreach ($baseUrl in $candidates) {
    try {
      $r = Invoke-LocalHttp -Uri ($baseUrl + "/health") -TimeoutSec 2
      if ($r.StatusCode -eq 200) {
        $script:Service = $baseUrl
        return $true
      }
    } catch {}
  }
  return $false
}

function Test-Dotnet8Sdk {
  Ensure-WindowsEnv
  $dotnetCands = @()
  $cmdExe = Get-Command dotnet.exe -ErrorAction SilentlyContinue
  if ($cmdExe) { $dotnetCands += $cmdExe.Source }
  $cmd = Get-Command dotnet -ErrorAction SilentlyContinue
  if ($cmd -and ($dotnetCands -notcontains $cmd.Source)) { $dotnetCands += $cmd.Source }
  if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $localDotnet = Join-Path $env:LOCALAPPDATA "Microsoft\dotnet\dotnet.exe"
    if ((Test-Path $localDotnet) -and ($dotnetCands -notcontains $localDotnet)) { $dotnetCands += $localDotnet }
  }
  foreach ($bin in $dotnetCands) {
    if (-not $bin -or -not (Test-Path $bin)) { continue }
    try {
      $sdks = & $bin --list-sdks 2>$null
      if ($sdks | Select-String -Pattern "^8\." -Quiet) { return $true }
    } catch {}
  }
  return $false
}

function Install-Dotnet8UserLevel {
  Ensure-WindowsEnv
  $userDotnetDir = Join-Path $env:LOCALAPPDATA "Microsoft\dotnet"
  $dotnetScript = Join-Path $Tmp "dotnet-install.ps1"
  $dotnetScriptUrl = "https://dot.net/v1/dotnet-install.ps1"
  Say ("    Downloading official Microsoft dotnet-install script: " + $dotnetScriptUrl)
  try {
    Invoke-WebRequest -Uri $dotnetScriptUrl -OutFile $dotnetScript -UseBasicParsing -TimeoutSec 60
  } catch {
    Die ("Failed to download dotnet-install.ps1: " + $_.Exception.Message)
  }

  $isArm64 = ($env:PROCESSOR_ARCHITECTURE -match "ARM64") -or ($env:PROCESSOR_ARCHITEW6432 -match "ARM64")
  if ($isArm64) {
    & powershell -NoProfile -ExecutionPolicy Bypass -File $dotnetScript -Channel 8.0 -Architecture arm64 -InstallDir $userDotnetDir -NoPath
  } else {
    & powershell -NoProfile -ExecutionPolicy Bypass -File $dotnetScript -Channel 8.0 -Architecture x64 -InstallDir $userDotnetDir -NoPath
  }
  if ($LASTEXITCODE -ne 0) {
    Die ("dotnet-install.ps1 failed to install .NET 8 SDK (exit code " + $LASTEXITCODE + ")")
  }

  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if ([string]::IsNullOrWhiteSpace($userPath)) {
    [Environment]::SetEnvironmentVariable("Path", $userDotnetDir, "User")
  } elseif ($userPath -notlike "*$userDotnetDir*") {
    [Environment]::SetEnvironmentVariable("Path", ($userDotnetDir + ";" + $userPath), "User")
  }
  [Environment]::SetEnvironmentVariable("DOTNET_ROOT", $userDotnetDir, "User")
  $env:DOTNET_ROOT = $userDotnetDir
  if ($env:Path -notlike "*$userDotnetDir*") { $env:Path = "$userDotnetDir;$env:Path" }
  Ensure-WindowsEnv
}

function Test-ValidPrebuiltExe {
  param([string]$ExePath)
  if ([string]::IsNullOrWhiteSpace($ExePath) -or -not (Test-Path $ExePath)) { return $false }
  try {
    $fi = Get-Item $ExePath -ErrorAction Stop
    if ($fi.Length -lt 4096) { return $false }
    $fs = [System.IO.File]::OpenRead($ExePath)
    try {
      $hdr = New-Object byte[] 2
      if ($fs.Read($hdr, 0, 2) -ne 2) { return $false }
      return ($hdr[0] -eq 0x4D -and $hdr[1] -eq 0x5A)
    } finally {
      $fs.Dispose()
    }
  } catch {
    return $false
  }
}

function Test-PrebuiltHostsReady {
  param([string]$TargetDir, [string]$ModeName)
  if ($env:TD_FORCE_BUILD -eq "1") { return $false }
  $prebuiltDir = Join-Path $TargetDir "win\prebuilt"
  $trayReady = Test-ValidPrebuiltExe -ExePath (Join-Path $prebuiltDir "ThinkingDesktopTray.exe")
  if ($ModeName -eq "ledger") { return $trayReady }
  $wallReady = Test-ValidPrebuiltExe -ExePath (Join-Path $prebuiltDir "ThinkingDesktopWallpaper.exe")
  return ($wallReady -and $trayReady)
}

function Ensure-Dotnet8Sdk {
  $sdkOk = Test-Dotnet8Sdk
  if ($sdkOk) { return }
  if ($SkipPrereq) { Die ".NET 8 SDK required for wallpaper host: https://dotnet.microsoft.com/download" }
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Warn ".NET 8 SDK not found; trying winget install (needed to compile wallpaper host)..."
    try {
      winget install --id Microsoft.DotNet.SDK.8 -e --silent --accept-package-agreements --accept-source-agreements
    } catch {
      Warn "winget failed to install .NET 8 SDK; falling back to official dotnet-install.ps1 per-user install..."
    }
    RefreshPath
    $sdkOk = Test-Dotnet8Sdk
  } else {
    Warn "winget not found; automatically falling back to official dotnet-install.ps1 per-user .NET 8 SDK install..."
  }
  if (-not $sdkOk) {
    Install-Dotnet8UserLevel
    $sdkOk = Test-Dotnet8Sdk
  }
  if (-not $sdkOk) {
    Die ".NET 8 SDK still not detected after install; please install manually: https://dotnet.microsoft.com/download"
  }
}

Ensure-WindowsEnv
New-Item -ItemType Directory -Path $Tmp -Force | Out-Null
try {
  # ---------- 1. Already running: configure directly ----------
  $already = ServiceUp
  if ($already -and $SkipInstall -and -not $Force) {
    Say "Thinking Desktop service is already running and TD_SKIP_INSTALL=1; skipping download/install and continuing to configuration."
  } else {
    if ($already) { Say "Existing installation detected; running in-place upgrade (preserving config and history)..." }
    # ---------- 2. Prerequisite: Node.js 22.5+ (.NET 8 SDK only needed when package has no prebuilt hosts) ----------
    Step "1/5 Checking Node.js runtime..."
    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $node) { $node = Get-Command node -ErrorAction SilentlyContinue }
    $nodeOk = $false
    if ($node) {
      $v = (& $node.Source -v).Trim()
      $parts = $v.TrimStart("v").Split(".")
      $major = 0; $minor = 0
      [void][int]::TryParse($parts[0], [ref]$major)
      if ($parts.Length -ge 2) { [void][int]::TryParse($parts[1], [ref]$minor) }
      $nodeOk = ($major -gt 22 -or ($major -eq 22 -and $minor -ge 5))
    }
    if (-not $nodeOk) {
      if ($SkipPrereq) { Die "Node.js 22.5+ required: https://nodejs.org/" }
      Warn "Node.js 22.5+ not found; trying winget install of Node.js LTS (Ctrl-C to cancel)..."
      if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { Die "winget not available; please install Node.js 22.5+ manually first: https://nodejs.org/" }
      winget install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements
      RefreshPath
      $node = Get-Command node.exe -ErrorAction SilentlyContinue
      if (-not $node) { $node = Get-Command node -ErrorAction SilentlyContinue }
      if (-not $node) { Die "node still not found after install; please open a new terminal and run this script again." }
    }
    Say ("    node " + (& $node.Source -v))

    # ---------- 3. Download + verify + extract ----------
    Step "2/5 Downloading package..."
    $zip = Join-Path $Tmp "td.zip"
    $url = "$Base/Thinking-Desktop-win.zip"
    Say ("    " + $url)
    try { Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing -TimeoutSec 120 }
    catch { Die "Download failed. If your download host differs, set TD_RELEASE_BASE to the actual download directory." }

    $skipVerify = ($env:TD_SKIP_VERIFY -eq "1")
    $shaText = ""
    if (-not $skipVerify) {
      try { $shaText = (Invoke-WebRequest -Uri "$Base/Thinking-Desktop-win.zip.sha256" -UseBasicParsing -TimeoutSec 10).Content.Trim() } catch { $shaText = "" }
    }
    if ($skipVerify) {
      Warn "    Skipping sha256 verification as requested by TD_SKIP_VERIFY=1."
    } elseif ($shaText) {
      $expect = ($shaText -split "\s+")[0].ToLower()
      $actual = (Get-FileHash -Path $zip -Algorithm SHA256).Hash.ToLower()
      if ($actual -ne $expect) { Die "Package checksum mismatch (sha256). Aborted." }
      Say "    sha256 verification passed."
    } else {
      Die "Cannot fetch checksum file Thinking-Desktop-win.zip.sha256; aborted (set TD_SKIP_VERIFY=1 explicitly to bypass)"
    }

    Step ("3/5 Installing to " + $InstallDir + "...")
    # Stop wallpaper/tray, supervisor and old service processes before extraction to release file locks
    Get-Process -Name "ThinkingDesktopWallpaper" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Get-Process -Name "ThinkingDesktopTray" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    $installDataDir = Join-Path $InstallDir "data"
    $installStopFile = Join-Path $installDataDir "supervisor.stop"
    $installPidFile = Join-Path $installDataDir "supervisor.pid"
    if (Test-Path $installDataDir) {
      try {
        Set-Content -Path $installStopFile -Value "stop" -Encoding ASCII -Force
        for ($w = 0; $w -lt 10; $w++) {
          if (-not (Test-Path $installStopFile)) { break }
          Start-Sleep -Milliseconds 200
        }
      } catch {}
    }
    try {
      if (Get-ScheduledTask -TaskName "ThinkingDesktopServer" -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName "ThinkingDesktopServer" -ErrorAction SilentlyContinue
      }
    } catch {}
    $supMarker = (Join-Path $InstallDir "win\server-supervisor.ps1").ToLower()
    $srvMarker = (Join-Path $InstallDir "server\index.mjs").ToLower()
    $srvMainMarker = (Join-Path $InstallDir "win\server-main.mjs").ToLower()
    try {
      Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'" -ErrorAction SilentlyContinue | Where-Object {
        $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Replace('/', '\').ToLower().Contains($supMarker)
      } | ForEach-Object {
        try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
      }
    } catch {}
    try {
      Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object {
        $_.CommandLine -and (
          $_.CommandLine.Replace('/', '\').ToLower().Contains($srvMarker) -or
          $_.CommandLine.Replace('/', '\').ToLower().Contains($srvMainMarker)
        )
      } | ForEach-Object {
        try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
      }
    } catch {}
    Remove-Item -Path $installStopFile -Force -ErrorAction SilentlyContinue
    Remove-Item -Path $installPidFile -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    # Preserve user config and data on upgrade: back up first, restore after extraction
    $hasCfg = Test-Path (Join-Path $InstallDir "config")
    $hasData = Test-Path (Join-Path $InstallDir "data")
    if ($hasCfg)  { Copy-Item (Join-Path $InstallDir "config") (Join-Path $Tmp "config") -Recurse -Force }
    if ($hasData) { Copy-Item (Join-Path $InstallDir "data")  (Join-Path $Tmp "data")  -Recurse -Force }
    Expand-Archive -Path $zip -DestinationPath $InstallDir -Force
    if ($hasCfg)  { Remove-Item (Join-Path $InstallDir "config") -Recurse -Force -ErrorAction SilentlyContinue
                    Copy-Item (Join-Path $Tmp "config") (Join-Path $InstallDir "config") -Recurse -Force }
    if ($hasData) { Remove-Item (Join-Path $InstallDir "data") -Recurse -Force -ErrorAction SilentlyContinue
                    Copy-Item (Join-Path $Tmp "data") (Join-Path $InstallDir "data") -Recurse -Force }
    Remove-Item -Path $installStopFile -Force -ErrorAction SilentlyContinue
    Remove-Item -Path $installPidFile -Force -ErrorAction SilentlyContinue
    @("logs", "data", "config") | ForEach-Object { New-Item -ItemType Directory -Path (Join-Path $InstallDir $_) -Force | Out-Null }
    if (-not (Test-Path (Join-Path $InstallDir "server\index.mjs"))) { Die "Invalid package layout: missing server\index.mjs" }

    # ---------- 4. Register autostart + deploy prebuilt hosts or compile from source ----------
    Step ("4/5 Registering logon autostart and deploying hosts (mode=" + $InstallMode + ")...")
    Ensure-WindowsEnv
    if (Test-PrebuiltHostsReady -TargetDir $InstallDir -ModeName $InstallMode) {
      Say "    Valid prebuilt hosts detected (win\prebuilt); skipping .NET 8 SDK install and dotnet build."
    } else {
      Ensure-Dotnet8Sdk
    }
    $installer = Join-Path $InstallDir "win\install.ps1"
    if (-not (Test-Path $installer)) { Die "Package is missing win\install.ps1" }
    & powershell -NoProfile -ExecutionPolicy Bypass -File $installer -Mode $InstallMode
    if ($LASTEXITCODE -ne 0) { Die ("win\install.ps1 failed (exit code " + $LASTEXITCODE + ")") }

    # ---------- 5. Wait for service readiness ----------
    Step "5/5 Waiting for service readiness..."
    $ok = $false
    for ($i = 0; $i -lt 40; $i++) {
      if (ServiceUp) { $ok = $true; break }
      Start-Sleep -Milliseconds 500
    }
    if (-not $ok) { Die ("Service startup timed out. Check logs: " + (Join-Path $InstallDir "logs\server.log") + " / " + (Join-Path $InstallDir "logs\supervisor.log")) }
    Say ("    Service is ready: " + $script:Service)
  }

  # ---------- 6. Detect local AI desktop clients -> bind ----------
  Step "Detecting local AI desktop clients..."
  $cookies = New-Object System.Net.CookieContainer
  Invoke-LocalHttp -Uri ($script:Service + "/console") -Cookies $cookies | Out-Null
  $agentsResp = Invoke-LocalHttp -Uri ($script:Service + "/agents") -Cookies $cookies
  $agents = $agentsResp.Content | ConvertFrom-Json
  $detected = @()
  foreach ($a in $agents.agents) {
    if (-not $a.installed) { continue }
    $detected += $a
    try {
      if ($EnableClients) {
        $body = @{ source = $a.source; enabled = $true } | ConvertTo-Json -Compress
        Invoke-LocalHttp -Uri ($script:Service + "/agents") -Method "POST" -Body $body -ContentType "application/json" -Cookies $cookies | Out-Null
      }
    } catch { Warn ("    Failed to bind " + $a.name + ": " + $_.Exception.Message) }
    $tag = if ($a.connected) { "connected." } else { "installed (no active channel yet)" }
    Write-Host ("  * " + $a.name.PadRight(18) + " " + $tag)
  }
  if ($detected.Count -eq 0) {
    Warn "  No installed AI desktop clients detected. Install DSH / Kimi / Gemini / ChatGPT / Claude and re-run this script."
  }
  if (-not $EnableClients) { Warn "No clients bound by default; set TD_ENABLE_CLIENTS=1 and re-run to grant data capture consent." }
  # Preserve current wallpaper view on upgrade; only switch fresh installs to combined view
  if (-not $already) {
    try {
      Invoke-LocalHttp -Uri ($script:Service + "/view") -Method "POST" -Body '{"agent":"all"}' -ContentType "application/json" -Cookies $cookies | Out-Null
    } catch {}
  }

  # ---------- 7. Open console ----------
  if ($OpenConsole) {
    $wallConsole = Join-Path $InstallDir "win\ThinkingDesktopWallpaper\bin\Release\net8.0-windows\ThinkingDesktopWallpaper.exe"
    $trayConsole = Join-Path $InstallDir "win\ThinkingDesktopWallpaper\bin\tray\Release\net8.0-windows\ThinkingDesktopTray.exe"
    $nativeConsole = if ($InstallMode -eq "ledger") {
      if (Test-Path $trayConsole) { $trayConsole } else { $wallConsole }
    } else {
      if (Test-Path $wallConsole) { $wallConsole } else { $trayConsole }
    }
    if (Test-Path $nativeConsole) {
      Start-Process $nativeConsole -ArgumentList "--console" -WorkingDirectory $InstallDir | Out-Null
    } else {
      Start-Process ($script:Service + "/console") | Out-Null
    }
  }

  Write-Host ""
  Write-Host "Thinking Desktop is installed and running." -ForegroundColor White
  Write-Host ("  Mode         " + $InstallMode)
  Write-Host ("  Install dir  " + $InstallDir)
  Write-Host ("  Service      " + $script:Service)
  Write-Host ("  Console      " + $script:Service + "/console")
  Write-Host ("  Detected     " + $detected.Count + " AI desktop client(s) (unbound by default)")
  Write-Host ""
  Write-Host "Tip: Windows host requires WebView2 Runtime (bundled with Win11); install WebView2 if wallpaper does not appear."
}
finally {
  Remove-Item -Path $Tmp -Recurse -Force -ErrorAction SilentlyContinue
}
