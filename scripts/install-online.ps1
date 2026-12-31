# Thinking Desktop - Windows 在线安装 (用户级, 无需管理员)
#
# 给「一句话安装」用: 下载源码包 -> 装到 %LOCALAPPDATA%\Thinking Desktop -> 注册登录自启
# -> 编译并启动壁纸宿主; 不会自动绑定或读取本机 AI 客户端 -> 打开原生控制台.
# 默认每次都执行安装/覆盖升级 (自动备份并还原 config/ 与 data/, 保留绑定与历史).
# 如服务已在运行且本次只想进入配置, 可设 $env:TD_SKIP_INSTALL="1"; TD_FORCE=1 兼容保留.
#
# 用法 (PowerShell):
#   irm <下载页>/install-online.ps1 | iex
#   # 纯托盘账本模式 (不装壁纸):
#   $env:TD_MODE="ledger"; irm <下载页>/install-online.ps1 | iex
#   # 或本地:
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-online.ps1 -Mode ledger
#
# 可选环境变量: TD_RELEASE_BASE / TD_INSTALL_DIR / TD_MODE=full|ledger / TD_NO_OPEN=1 / TD_SKIP_PREREQ=1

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
$EnableClients = ($env:TD_ENABLE_CLIENTS -eq "1") # 采集许可必须显式给出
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
function Die($m)  { Write-Host ("错误: " + $m) -ForegroundColor Red; exit 1 }

if ($InstallMode -ne "full" -and $InstallMode -ne "ledger") {
  Die ("不支持的 Mode 参数: " + $InstallMode + " (仅支持 full 或 ledger)")
}

function Ensure-WindowsEnv {
  # 补齐精简 shell / 容器 / Git Bash 环境下可能缺失的系统目录变量, 避免 NuGet/dotnet 报错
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
  # 禁用系统与环境变量代理, 直连 127.0.0.1 (兼容 Windows PowerShell 5.1 与 PowerShell 7)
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
  Say ("    下载微软官方安装脚本: " + $dotnetScriptUrl)
  try {
    Invoke-WebRequest -Uri $dotnetScriptUrl -OutFile $dotnetScript -UseBasicParsing -TimeoutSec 60
  } catch {
    Die ("下载 dotnet-install.ps1 失败: " + $_.Exception.Message)
  }

  $isArm64 = ($env:PROCESSOR_ARCHITECTURE -match "ARM64") -or ($env:PROCESSOR_ARCHITEW6432 -match "ARM64")
  if ($isArm64) {
    & powershell -NoProfile -ExecutionPolicy Bypass -File $dotnetScript -Channel 8.0 -Architecture arm64 -InstallDir $userDotnetDir -NoPath
  } else {
    & powershell -NoProfile -ExecutionPolicy Bypass -File $dotnetScript -Channel 8.0 -Architecture x64 -InstallDir $userDotnetDir -NoPath
  }
  if ($LASTEXITCODE -ne 0) {
    Die ("dotnet-install.ps1 安装 .NET 8 SDK 失败 (退出码 " + $LASTEXITCODE + ")")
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
  if ($SkipPrereq) { Die "壁纸宿主需要 .NET 8 SDK: https://dotnet.microsoft.com/download" }
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Warn "未找到 .NET 8 SDK, 尝试用 winget 安装 (壁纸宿主编译需要)..."
    try {
      winget install --id Microsoft.DotNet.SDK.8 -e --silent --accept-package-agreements --accept-source-agreements
    } catch {
      Warn "winget 安装 .NET 8 SDK 失败, 将自动回退到微软官方 dotnet-install.ps1 用户级安装..."
    }
    RefreshPath
    $sdkOk = Test-Dotnet8Sdk
  } else {
    Warn "未检测到 winget, 自动回退到微软官方 dotnet-install.ps1 用户级安装 .NET 8 SDK..."
  }
  if (-not $sdkOk) {
    Install-Dotnet8UserLevel
    $sdkOk = Test-Dotnet8Sdk
  }
  if (-not $sdkOk) {
    Die "安装后仍未检测到 .NET 8 SDK, 请手动安装: https://dotnet.microsoft.com/download"
  }
}

Ensure-WindowsEnv
New-Item -ItemType Directory -Path $Tmp -Force | Out-Null
try {
  # ---------- 1. 已在运行: 直接配置 ----------
  $already = ServiceUp
  if ($already -and $SkipInstall -and -not $Force) {
    Say "检测到 Thinking Desktop 服务已在运行且 TD_SKIP_INSTALL=1, 跳过下载与安装, 直接进入配置."
  } else {
    if ($already) { Say "检测到已有安装, 执行覆盖升级 (保留配置与历史数据)..." }
    # ---------- 2. 前置: Node.js 22.5+ (若安装包不含预编译宿主, 会在解压后按需安装 .NET 8 SDK) ----------
    Step "1/5 检查 Node.js 运行环境..."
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
      if ($SkipPrereq) { Die "需要 Node.js 22.5+: https://nodejs.org/" }
      Warn "未找到 Node.js 22.5+, 尝试用 winget 安装 Node.js LTS (Ctrl-C 可取消)..."
      if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { Die "没有 winget; 请先安装 Node.js 22.5+: https://nodejs.org/" }
      winget install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements
      RefreshPath
      $node = Get-Command node.exe -ErrorAction SilentlyContinue
      if (-not $node) { $node = Get-Command node -ErrorAction SilentlyContinue }
      if (-not $node) { Die "Node.js 安装后仍找不到 node, 请重开一个终端再运行本脚本." }
    }
    Say ("    node " + (& $node.Source -v))

    # ---------- 3. 下载 + 校验 + 解压 ----------
    Step "2/5 下载安装包..."
    $zip = Join-Path $Tmp "td.zip"
    $url = "$Base/Thinking-Desktop-win.zip"
    Say ("    " + $url)
    try { Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing -TimeoutSec 120 }
    catch { Die "下载失败. 若下载页不是 GitHub Release, 请设置 TD_RELEASE_BASE 指向实际下载目录." }

    $skipVerify = ($env:TD_SKIP_VERIFY -eq "1")
    $shaText = ""
    if (-not $skipVerify) {
      try { $shaText = (Invoke-WebRequest -Uri "$Base/Thinking-Desktop-win.zip.sha256" -UseBasicParsing -TimeoutSec 10).Content.Trim() } catch { $shaText = "" }
    }
    if ($skipVerify) {
      Warn "    已按 TD_SKIP_VERIFY=1 跳过 sha256 校验."
    } elseif ($shaText) {
      $expect = ($shaText -split "\s+")[0].ToLower()
      $actual = (Get-FileHash -Path $zip -Algorithm SHA256).Hash.ToLower()
      if ($actual -ne $expect) { Die "安装包校验失败 (sha256 不匹配), 已中止." }
      Say "    sha256 校验通过."
    } else {
      Die "无法获取校验文件 Thinking-Desktop-win.zip.sha256, 已中止安装 (如确需跳过校验, 请显式设置 TD_SKIP_VERIFY=1)"
    }

    Step ("3/5 安装到 " + $InstallDir + "...")
    # 解压前先停壁纸/托盘、守护进程与旧服务进程, 彻底释放 Windows 文件占用锁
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
    # 升级时保留用户配置与数据: 先备份, 解压后覆盖回去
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
    if (-not (Test-Path (Join-Path $InstallDir "server\index.mjs"))) { Die "安装包结构异常: 缺少 server\index.mjs" }

    # ---------- 4. 注册自启 + 按需免 SDK 部署预编译宿主或源码编译 ----------
    Step ("4/5 注册登录自启并部署宿主 (mode=" + $InstallMode + ")...")
    Ensure-WindowsEnv
    if (Test-PrebuiltHostsReady -TargetDir $InstallDir -ModeName $InstallMode) {
      Say "    检测到有效预编译宿主 (win\prebuilt), 跳过 .NET 8 SDK 安装与 dotnet build."
    } else {
      Ensure-Dotnet8Sdk
    }
    $installer = Join-Path $InstallDir "win\install.ps1"
    if (-not (Test-Path $installer)) { Die "安装包缺少 win\install.ps1" }
    & powershell -NoProfile -ExecutionPolicy Bypass -File $installer -Mode $InstallMode
    if ($LASTEXITCODE -ne 0) { Die ("win\install.ps1 执行失败 (退出码 " + $LASTEXITCODE + ")") }

    # ---------- 5. 等服务就绪 ----------
    Step "5/5 等待服务就绪..."
    $ok = $false
    for ($i = 0; $i -lt 40; $i++) {
      if (ServiceUp) { $ok = $true; break }
      Start-Sleep -Milliseconds 500
    }
    if (-not $ok) { Die ("服务启动超时. 查看日志: " + (Join-Path $InstallDir "logs\server.log") + " / " + (Join-Path $InstallDir "logs\supervisor.log")) }
    Say ("    服务已就绪: " + $script:Service)
  }

  # ---------- 6. 检索本机 AI 客户端 -> 一键绑定 ----------
  Step "检索本机 AI 客户端..."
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
    } catch { Warn ("    绑定 " + $a.name + " 失败: " + $_.Exception.Message) }
    $tag = if ($a.connected) { "已接线." } else { "已安装 (暂无检测通道)" }
    Write-Host ("  * " + $a.name.PadRight(18) + " " + $tag)
  }
  if ($detected.Count -eq 0) {
    Warn "  未检索到已安装的 AI 桌面端. 装好 DSH / Kimi / Gemini / ChatGPT / Claude 后重新运行本脚本."
  }
  if (-not $EnableClients) { Warn "默认未绑定任何客户端; 如需授权采集, 请设置 TD_ENABLE_CLIENTS=1 后重新运行." }
  # 覆盖升级时保留用户当前壁纸形态; 仅全新安装默认切到综合形态
  if (-not $already) {
    try {
      Invoke-LocalHttp -Uri ($script:Service + "/view") -Method "POST" -Body '{"agent":"all"}' -ContentType "application/json" -Cookies $cookies | Out-Null
    } catch {}
  }

  # ---------- 7. 打开控制台 ----------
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
  Write-Host "Thinking Desktop 已安装并启动." -ForegroundColor White
  Write-Host ("  模式       " + $InstallMode)
  Write-Host ("  安装目录   " + $InstallDir)
  Write-Host ("  服务       " + $script:Service)
  Write-Host ("  控制台     " + $script:Service + "/console")
  Write-Host ("  检测到     " + $detected.Count + " 个 AI 桌面端 (默认未绑定)")
  Write-Host ""
  Write-Host "提示: Windows 宿主需要 WebView2 Runtime (Win11 自带); 若壁纸没出现, 请安装 WebView2."
}
finally {
  Remove-Item -Path $Tmp -Recurse -Force -ErrorAction SilentlyContinue
}
