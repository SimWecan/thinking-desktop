# Thinking Desktop - Windows 一键安装
# 1) 安装数据服务登录自启 (Task Scheduler)
# 2) 编译并启动壁纸+托盘宿主 (需要 .NET 8 SDK 与 WebView2 Runtime)
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File win\install.ps1
$ErrorActionPreference = "Stop"
# Windows PowerShell 5.1 中文系统默认输出 GBK; 统一 UTF-8, 避免控制台与重定向乱码
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}
$root = Split-Path $PSScriptRoot -Parent   # 项目根 (install.ps1 在 win/ 下)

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

# 释放旧进程锁: 正在运行的壁纸 exe 会锁死 dotnet build 输出; 旧 node 会占用端口
Write-Host "0/3 停止旧壁纸进程与本安装的服务进程以释放文件/端口占用..."
$existingTask = Get-ScheduledTask -TaskName "ThinkingDesktopServer" -ErrorAction SilentlyContinue
if ($existingTask) {
  Stop-ScheduledTask -TaskName "ThinkingDesktopServer" -ErrorAction SilentlyContinue
}
Get-Process -Name "ThinkingDesktopWallpaper" -ErrorAction SilentlyContinue | ForEach-Object {
  try { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue } catch {}
}
$serverMarker = (Join-Path $root "server\index.mjs").ToLower()
try {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object {
    $_.CommandLine -and $_.CommandLine.Replace('/', '\').ToLower().Contains($serverMarker)
  } | ForEach-Object {
    try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
  }
} catch {}
Start-Sleep -Milliseconds 600

Write-Host "1/3 注册数据服务自启 (登录时启动 127.0.0.1:7799)..."
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$root\server\index.mjs`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
# 崩溃自愈: 失败后每分钟重启, 最多 999 次
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName "ThinkingDesktopServer" -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName "ThinkingDesktopServer"

Write-Host "2/3 编译壁纸宿主..."
dotnet build "$PSScriptRoot\ThinkingDesktopWallpaper\ThinkingDesktopWallpaper.csproj" -c Release
if ($LASTEXITCODE -ne 0) { throw "壁纸宿主编译失败 (dotnet build 退出码 $LASTEXITCODE)" }

Write-Host "3/3 启动壁纸与托盘..."
$wallExe = Join-Path $PSScriptRoot "ThinkingDesktopWallpaper\bin\Release\net8.0-windows\ThinkingDesktopWallpaper.exe"
if (-not (Test-Path $wallExe)) { throw "编译产物不存在: $wallExe" }
Start-Process $wallExe -WorkingDirectory $root
Write-Host "完成. 原生控制台可通过托盘右键 [打开控制台] 或运行 ThinkingDesktopWallpaper.exe --console 打开; 配置页: http://127.0.0.1:7799/config"
