# Thinking Desktop - Windows 一键安装
# 1) 安装数据服务登录自启 (优先 Task Scheduler, 权限受限时自动降级为 HKCU\Run + 守护脚本)
# 2) 按模式 (-Mode full|ledger 或 $env:TD_MODE) 编译并启动壁纸宿主 / 纯托盘账本宿主
# 用法:
#   powershell -NoProfile -ExecutionPolicy Bypass -File win\install.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File win\install.ps1 -Mode ledger
param(
  [string]$Mode = ""
)

$ErrorActionPreference = "Stop"
# Windows PowerShell 5.1 中文系统默认输出 GBK; 统一 UTF-8, 避免控制台与重定向乱码
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}
$root = Split-Path $PSScriptRoot -Parent   # 项目根 (install.ps1 在 win/ 下)

if ([string]::IsNullOrWhiteSpace($Mode)) {
  if (-not [string]::IsNullOrWhiteSpace($env:TD_MODE)) {
    $Mode = $env:TD_MODE.Trim().ToLower()
  } else {
    $Mode = "full"
  }
} else {
  $Mode = $Mode.Trim().ToLower()
}
if ($Mode -ne "full" -and $Mode -ne "ledger") {
  throw ("不支持的安装模式: " + $Mode + " (仅支持 full 或 ledger)")
}

# 补齐精简终端或计划任务环境下可能缺失的系统目录变量, 避免 NuGet/dotnet 报 path1 空引用
if ([string]::IsNullOrWhiteSpace($env:ProgramData))     { $env:ProgramData = "C:\ProgramData" }
if ([string]::IsNullOrWhiteSpace($env:ALLUSERSPROFILE)) { $env:ALLUSERSPROFILE = "C:\ProgramData" }
if ([string]::IsNullOrWhiteSpace($env:ProgramFiles))    { $env:ProgramFiles = "C:\Program Files" }
if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
  $userDotnetDir = Join-Path $env:LOCALAPPDATA "Microsoft\dotnet"
  if (Test-Path (Join-Path $userDotnetDir "dotnet.exe")) {
    if ($env:Path -notlike "*$userDotnetDir*") { $env:Path = "$userDotnetDir;$env:Path" }
    if ([string]::IsNullOrWhiteSpace($env:DOTNET_ROOT)) { $env:DOTNET_ROOT = $userDotnetDir }
  }
}

# 仅使用真实 node.exe (排除 .cmd/.bat shim), 且服务端 node:sqlite 要求 Node >= 22.5
$node = $null
$nodeCands = @()
$foundExe = Get-Command node.exe -All -ErrorAction SilentlyContinue
if ($foundExe) { $nodeCands += @($foundExe | ForEach-Object { $_.Source }) }
$nodeCands += @("C:\Program Files\nodejs\node.exe", (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe"))
foreach ($cand in $nodeCands) {
  if (-not $cand -or -not (Test-Path $cand)) { continue }
  try {
    $v = (& $cand -v 2>$null).ToString().Trim()
    $parts = $v.TrimStart("v").Split(".")
    $major = 0; $minor = 0
    [void][int]::TryParse($parts[0], [ref]$major)
    if ($parts.Length -ge 2) { [void][int]::TryParse($parts[1], [ref]$minor) }
    if ($major -gt 22 -or ($major -eq 22 -and $minor -ge 5)) { $node = $cand; break }
  } catch {}
}
if (-not $node) { throw "找不到 Node.js 22.5+ (node.exe): 请先安装 https://nodejs.org/ 后重试." }

# 释放旧进程锁: 停守护进程、托盘/壁纸 exe 与旧 node 服务, 避免 dotnet build 或端口被锁死
Write-Host ("0/3 停止旧守护进程、壁纸/托盘进程与旧服务进程以释放文件/端口占用 (mode=" + $Mode + ")...")
$dataDir = Join-Path $root "data"
$stopSentinel = Join-Path $dataDir "supervisor.stop"
$pidSentinel = Join-Path $dataDir "supervisor.pid"
if (Test-Path $dataDir) {
  try {
    Set-Content -Path $stopSentinel -Value "stop" -Encoding ASCII -Force
    for ($w = 0; $w -lt 10; $w++) {
      if (-not (Test-Path $stopSentinel)) { break }
      Start-Sleep -Milliseconds 200
    }
  } catch {}
}
try {
  $existingTask = Get-ScheduledTask -TaskName "ThinkingDesktopServer" -ErrorAction SilentlyContinue
  if ($existingTask) {
    Stop-ScheduledTask -TaskName "ThinkingDesktopServer" -ErrorAction SilentlyContinue
  }
} catch {}
Get-Process -Name "ThinkingDesktopWallpaper" -ErrorAction SilentlyContinue | ForEach-Object {
  try { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue } catch {}
}
Get-Process -Name "ThinkingDesktopTray" -ErrorAction SilentlyContinue | ForEach-Object {
  try { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue } catch {}
}
$supervisorMarker = (Join-Path $root "win\server-supervisor.ps1").ToLower()
$serverMarker = (Join-Path $root "server\index.mjs").ToLower()
$serverMainMarker = (Join-Path $root "win\server-main.mjs").ToLower()
try {
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'" -ErrorAction SilentlyContinue | Where-Object {
    $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Replace('/', '\').ToLower().Contains($supervisorMarker)
  } | ForEach-Object {
    try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
  }
} catch {}
try {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object {
    $_.CommandLine -and (
      $_.CommandLine.Replace('/', '\').ToLower().Contains($serverMarker) -or
      $_.CommandLine.Replace('/', '\').ToLower().Contains($serverMainMarker)
    )
  } | ForEach-Object {
    try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
  }
} catch {}
Remove-Item -Path $stopSentinel -Force -ErrorAction SilentlyContinue
Remove-Item -Path $pidSentinel -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 600

# ledger 纯托盘账本模式: 同步在 config/ui.json 持久化 wallpaperEnabled=false
if ($Mode -eq "ledger") {
  $cfgDir = Join-Path $root "config"
  New-Item -ItemType Directory -Path $cfgDir -Force | Out-Null
  $uiPath = Join-Path $cfgDir "ui.json"
  $uiObj = @{}
  if (Test-Path $uiPath) {
    try {
      $parsed = Get-Content -Path $uiPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($parsed) {
        foreach ($prop in $parsed.PSObject.Properties) { $uiObj[$prop.Name] = $prop.Value }
      }
    } catch {}
  }
  $uiObj["wallpaperEnabled"] = $false
  $uiJson = $uiObj | ConvertTo-Json -Depth 6
  [System.IO.File]::WriteAllText($uiPath, $uiJson + "`n", (New-Object System.Text.UTF8Encoding($false)))
}

Write-Host "1/3 注册数据服务自启 (优先计划任务, 权限受限时降级为 HKCU\Run 守护自启)..."
$psCmd = Get-Command powershell.exe -ErrorAction SilentlyContinue
$psExe = if ($psCmd -and $psCmd.Source) { $psCmd.Source } else { "powershell.exe" }
$supervisorScript = Join-Path $root "win\server-supervisor.ps1"
$useSupervisor = Test-Path $supervisorScript
$launchExe = if ($useSupervisor) { $psExe } else { $node }
$launchArgs = if ($useSupervisor) {
  "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$supervisorScript`" -Root `"$root`" -NodePath `"$node`""
} else {
  "`"$root\server\index.mjs`""
}

$runKeyPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
$runValueName = "ThinkingDesktopServer"
$runCommand = "`"$launchExe`" $launchArgs"
$autostartMode = "scheduled-task"

try {
  $action = New-ScheduledTaskAction -Execute $launchExe -Argument $launchArgs -WorkingDirectory $root
  $trigger = New-ScheduledTaskTrigger -AtLogOn
  $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
  # 崩溃自愈: 失败后每分钟重启, 最多 999 次
  $settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
  Register-ScheduledTask -TaskName "ThinkingDesktopServer" -Action $action -Trigger $trigger `
    -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName "ThinkingDesktopServer"
  try { Remove-ItemProperty -Path $runKeyPath -Name $runValueName -ErrorAction SilentlyContinue } catch {}
} catch {
  $errMsg = if ($_.Exception) { $_.Exception.Message } else { $_.ToString() }
  if ($errMsg -match "Access is denied|拒绝访问|0x80070005|UnauthorizedAccess") {
    Write-Host "    计划任务权限受限 (Access is denied), 自动降级为 HKCU\Run 用户级自启..." -ForegroundColor Yellow
  } else {
    Write-Host ("    计划任务注册失败 (" + $errMsg + "), 自动降级为 HKCU\Run 用户级自启...") -ForegroundColor Yellow
  }
  $autostartMode = "hkcu-run"
  if (-not (Test-Path $runKeyPath)) {
    New-Item -Path $runKeyPath -Force | Out-Null
  }
  Set-ItemProperty -Path $runKeyPath -Name $runValueName -Value $runCommand
  Start-Process -FilePath $launchExe -ArgumentList $launchArgs -WorkingDirectory $root -WindowStyle Hidden
}
Write-Host ("    自启模式: " + $autostartMode)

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

function Sync-PrebuiltHost {
  param(
    [string]$PrebuiltDir,
    [string]$TargetDir,
    [string]$ExcludeExeName
  )
  New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
  Get-ChildItem -Path $PrebuiltDir -Force | ForEach-Object {
    if ($ExcludeExeName -and ($_.Name -ieq $ExcludeExeName)) { return }
    $dest = Join-Path $TargetDir $_.Name
    if ($_.PSIsContainer) {
      Copy-Item -Path $_.FullName -Destination $dest -Recurse -Force
    } else {
      Copy-Item -Path $_.FullName -Destination $dest -Force
    }
  }
}

$forceBuild = ($env:TD_FORCE_BUILD -eq "1")
$prebuiltDir = Join-Path $PSScriptRoot "prebuilt"
$prebuiltWallExe = Join-Path $prebuiltDir "ThinkingDesktopWallpaper.exe"
$prebuiltTrayExe = Join-Path $prebuiltDir "ThinkingDesktopTray.exe"
$wallTargetDir = Join-Path $PSScriptRoot "ThinkingDesktopWallpaper\bin\Release\net8.0-windows"
$trayTargetDir = Join-Path $PSScriptRoot "ThinkingDesktopWallpaper\bin\tray\Release\net8.0-windows"

$trayCsproj = Join-Path $PSScriptRoot "ThinkingDesktopWallpaper\ThinkingDesktopTray.csproj"
$trayExe = Join-Path $trayTargetDir "ThinkingDesktopTray.exe"
$trayLauncher = Join-Path $PSScriptRoot "start-tray-hidden.ps1"

if ($Mode -ne "ledger") {
  if (-not $forceBuild -and (Test-ValidPrebuiltExe -ExePath $prebuiltWallExe)) {
    Write-Host "2/3 检测到预编译壁纸宿主 (ThinkingDesktopWallpaper.exe), 跳过 dotnet build..."
    Sync-PrebuiltHost -PrebuiltDir $prebuiltDir -TargetDir $wallTargetDir -ExcludeExeName "ThinkingDesktopTray.exe"
  } else {
    Write-Host "2/3 编译壁纸宿主..."
    dotnet build "$PSScriptRoot\ThinkingDesktopWallpaper\ThinkingDesktopWallpaper.csproj" -c Release
    if ($LASTEXITCODE -ne 0) { throw "壁纸宿主编译失败 (dotnet build 退出码 $LASTEXITCODE)" }
  }
}

if (-not $forceBuild -and (Test-ValidPrebuiltExe -ExePath $prebuiltTrayExe)) {
  Write-Host "2/3 检测到预编译纯托盘宿主 (ThinkingDesktopTray.exe), 跳过 dotnet build..."
  Sync-PrebuiltHost -PrebuiltDir $prebuiltDir -TargetDir $trayTargetDir -ExcludeExeName "ThinkingDesktopWallpaper.exe"
} elseif (Test-Path $trayCsproj) {
  Write-Host "2/3 编译纯托盘宿主 (ThinkingDesktopTray.exe)..."
  dotnet build "$trayCsproj" -c Release
  if ($LASTEXITCODE -ne 0) { throw "纯托盘宿主编译失败 (dotnet build 退出码 $LASTEXITCODE)" }
}

if (-not (Test-Path $runKeyPath)) {
  New-Item -Path $runKeyPath -Force | Out-Null
}
if (Test-Path $trayLauncher) {
  $trayRunCmd = "`"$psExe`" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$trayLauncher`" -Root `"$root`""
  Set-ItemProperty -Path $runKeyPath -Name "ThinkingDesktopTray" -Value $trayRunCmd
} elseif (Test-Path $trayExe) {
  Set-ItemProperty -Path $runKeyPath -Name "ThinkingDesktopTray" -Value ("`"$trayExe`" --tray")
}

if ($Mode -eq "ledger") {
  Write-Host "3/3 纯托盘账本模式 (-Mode ledger): 跳过壁纸编译与自启, 启动纯托盘宿主..."
  try { Remove-ItemProperty -Path $runKeyPath -Name "ThinkingDesktopWallpaper" -ErrorAction SilentlyContinue } catch {}
  if (Test-Path $trayLauncher) {
    & powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File $trayLauncher -Root $root -NoBuild
  } elseif (Test-Path $trayExe) {
    Start-Process $trayExe -ArgumentList "--tray" -WorkingDirectory $root
  }
  Write-Host "完成 (ledger 纯托盘账本模式). 双击系统托盘图标可随时打开控制台; 配置页: http://127.0.0.1:7799/config"
  exit 0
}

Write-Host "3/3 启动壁纸与托盘..."
$wallExe = Join-Path $PSScriptRoot "ThinkingDesktopWallpaper\bin\Release\net8.0-windows\ThinkingDesktopWallpaper.exe"
if (-not (Test-Path $wallExe)) { throw "编译产物不存在: $wallExe" }
Set-ItemProperty -Path $runKeyPath -Name "ThinkingDesktopWallpaper" -Value "`"$wallExe`""
Start-Process $wallExe -WorkingDirectory $root
Write-Host "完成. 原生控制台可通过托盘右键 [打开控制台] 或运行 ThinkingDesktopWallpaper.exe --console 打开; 配置页: http://127.0.0.1:7799/config"
