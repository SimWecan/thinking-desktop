/**
 * TD-WIN4 回归测试：
 * - win/ThinkingDesktopWallpaper/Program.cs：--tray 纯托盘模式（不建 WallForm/TrayForm、双击/右键开控制台、点 × 隐藏回托盘、复用 EndpointMonitor）
 * - win/ThinkingDesktopWallpaper/ThinkingDesktopTray.csproj：独立编译产出 ThinkingDesktopTray.exe，隔离 bin\tray / obj\tray 且被打包白名单正确处理
 * - win/start-tray-hidden.ps1：纯 ASCII + CRLF、.NET ProcessStartInfo 无窗启动、无 cmd/vbs
 * - 进程名隔离：ThinkingDesktopTray.exe 不会被 /wallpaper 误判为壁纸或被 taskkill 误杀
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { buildWindowsRestartPlan, isWallpaperRunningInList } from "../server/platform/index.mjs";
import { includeInWindowsPackage } from "../scripts/build-win.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const readUtf8 = (rel) => readFileSync(join(ROOT, rel), "utf8");

function assertBalancedBraces(src, label) {
  let open = 0;
  for (const ch of src) {
    if (ch === "{") open++;
    else if (ch === "}") open--;
    assert.ok(open >= 0, `${label}: 出现未配对的 }`);
  }
  assert.equal(open, 0, `${label}: 大括号 {} 未配平（差额 ${open}）`);
}

test("Program.cs：合入 --tray 纯托盘模式，独立互斥体、不建壁纸/悬浮窗、点 × 隐藏回托盘、复用 EndpointMonitor", () => {
  const prog = readUtf8("win/ThinkingDesktopWallpaper/Program.cs");
  assertBalancedBraces(prog, "Program.cs");

  assert.ok(prog.includes('args.Contains("--tray", StringComparer.OrdinalIgnoreCase)'), "必须支持 --tray 命令行标志");
  assert.ok(prog.includes('"ThinkingDesktopTray"'), "独立 ThinkingDesktopTray.exe 直接启动时也自动进入纯托盘模式");
  assert.ok(prog.includes('@"Local\\ThinkingDesktopTray"'), "纯托盘模式须使用独立单实例互斥体 Local\\ThinkingDesktopTray");
  assert.ok(prog.includes('@"Local\\ThinkingDesktopWallpaper"'), "壁纸模式保留独立互斥体 Local\\ThinkingDesktopWallpaper");
  assert.ok(prog.includes('@"Local\\ThinkingDesktopConsole"'), "控制台模式保留独立互斥体 Local\\ThinkingDesktopConsole");

  const startIdx = prog.indexOf("private static void RunTrayOnly(EndpointMonitor endpoints)");
  assert.ok(startIdx > 0, "必须实现 RunTrayOnly 纯托盘入口");
  const endIdx = prog.indexOf("class WallForm : Form", startIdx);
  const trayMethod = prog.slice(startIdx, endIdx);
  const trayCodeOnly = trayMethod.replace(/\/\/.*$/gm, "");

  assert.ok(!trayCodeOnly.includes("WallForm"), "纯托盘模式不得实例化 WallForm 壁纸窗");
  assert.ok(!trayCodeOnly.includes("BuildWalls"), "纯托盘模式不得调用 BuildWalls");
  assert.ok(!trayCodeOnly.includes("TrayForm"), "纯托盘模式不得实例化 TrayForm 桌面悬浮窗");
  assert.ok(trayCodeOnly.includes("new NotifyIcon"), "纯托盘模式创建系统通知区 NotifyIcon");
  assert.ok(trayCodeOnly.includes("notifyIcon.DoubleClick"), "支持双击托盘打开控制台");
  assert.ok(trayCodeOnly.includes('"打开控制台"') && trayCodeOnly.includes('"退出"'), "支持右键菜单打开控制台与退出");
  assert.ok(trayCodeOnly.includes("new ConsoleForm(endpoints)"), "控制台复用 EndpointMonitor 自动重连");
  assert.ok(trayCodeOnly.includes("CloseReason.UserClosing") && trayCodeOnly.includes("e.Cancel = true") && trayCodeOnly.includes("console.Hide()"),
    "点 × 关闭控制台窗口时须取消关闭并隐藏回托盘");
  assert.ok(trayCodeOnly.includes("endpoints.Start()") && trayCodeOnly.includes("Application.Run()"),
    "启动 EndpointMonitor 并运行消息循环");
});

test("ThinkingDesktopTray.csproj：独立编译 ThinkingDesktopTray.exe，隔离 bin\\tray 与 obj\\tray 且适配打包白名单", () => {
  const csprojPath = join(ROOT, "win/ThinkingDesktopWallpaper/ThinkingDesktopTray.csproj");
  assert.ok(existsSync(csprojPath), "必须存在 win/ThinkingDesktopWallpaper/ThinkingDesktopTray.csproj");
  const xml = readFileSync(csprojPath, "utf8");

  assert.ok(xml.includes("<AssemblyName>ThinkingDesktopTray</AssemblyName>"), "独立编译产物名必须为 ThinkingDesktopTray");
  assert.ok(xml.includes("<RootNamespace>ThinkingDesktopWallpaper</RootNamespace>"), "复用同目录命名空间");
  assert.ok(xml.includes("<BaseIntermediateOutputPath>obj\\tray\\</BaseIntermediateOutputPath>"),
    "独立 obj\\tray\\ 中间目录避免与 ThinkingDesktopWallpaper.csproj 冲突");
  assert.ok(xml.includes("<BaseOutputPath>bin\\tray\\</BaseOutputPath>"),
    "独立 bin\\tray\\ 输出目录避免与壁纸 exe 互相锁文件");
  assert.ok(xml.includes("<ApplicationIcon>app.ico</ApplicationIcon>"), "复用品牌图标");
  assert.ok(xml.includes("<ApplicationManifest>app.manifest</ApplicationManifest>"), "复用 PerMonitorV2 清单");
  assert.ok(xml.includes('Include="Microsoft.Web.WebView2"'), "引用 WebView2");

  // 打包白名单校验：项目文件被收录，编译产物目录自动排除
  assert.equal(includeInWindowsPackage("win/ThinkingDesktopWallpaper/ThinkingDesktopTray.csproj"), true);
  assert.equal(includeInWindowsPackage("win/ThinkingDesktopWallpaper/bin/tray/Release/net8.0-windows/ThinkingDesktopTray.exe"), false);
  assert.equal(includeInWindowsPackage("win/ThinkingDesktopWallpaper/obj/tray/project.assets.json"), false);

  // 防 CS0579 回归：同目录双项目必须在 props 早期隔离 obj 并在两个 csproj 排除 obj/bin 通配编译
  assert.ok(xml.includes("obj\\**"), "Tray csproj 须排除 obj\\** 避免吃进 Wallpaper 的中间 AssemblyInfo.cs");
  const wallXml = readFileSync(join(ROOT, "win/ThinkingDesktopWallpaper/ThinkingDesktopWallpaper.csproj"), "utf8");
  assert.ok(wallXml.includes("obj\\**"), "Wallpaper csproj 须排除 obj\\** 避免反向吃进 Tray 的中间 AssemblyInfo.cs");
  const propsPath = join(ROOT, "win/ThinkingDesktopWallpaper/Directory.Build.props");
  assert.ok(existsSync(propsPath), "须提供 Directory.Build.props 在 Microsoft.Common.props 前隔离 obj\\tray");
  const propsXml = readFileSync(propsPath, "utf8");
  assert.ok(propsXml.includes("MSBuildProjectExtensionsPath") && propsXml.includes("ThinkingDesktopTray"), "Directory.Build.props 须隔离 Tray 的 NuGet/MSBuild 扩展目录");
  assert.equal(includeInWindowsPackage("win/ThinkingDesktopWallpaper/Directory.Build.props"), true, "Directory.Build.props 须随 Windows 包分发供源码回退编译");
});

test("win/start-tray-hidden.ps1：纯 ASCII + CRLF、无窗 ProcessStartInfo 启动 --tray、无 cmd/vbs", () => {
  const psPath = join(ROOT, "win/start-tray-hidden.ps1");
  assert.ok(existsSync(psPath), "必须存在 win/start-tray-hidden.ps1");
  const buf = readFileSync(psPath);
  assert.ok(buf.length > 100, "脚本非空");

  assert.notDeepEqual(Array.from(buf.subarray(0, 3)), [0xef, 0xbb, 0xbf], "纯 ASCII 启动脚本不得含 UTF-8 BOM");
  for (let i = 0; i < buf.length; i++) {
    assert.ok(buf[i] <= 0x7f, `win/start-tray-hidden.ps1 字节偏移 ${i} 出现非 ASCII 字节 0x${buf[i].toString(16)}`);
    if (buf[i] === 0x0a) assert.equal(buf[i - 1], 0x0d, "win/start-tray-hidden.ps1 不得含裸 LF（必须 CRLF）");
  }

  const src = buf.toString("ascii");
  assertBalancedBraces(src, "win/start-tray-hidden.ps1");
  assert.ok(src.includes("ThinkingDesktopTray.csproj"), "缺少可执行文件时支持编译 ThinkingDesktopTray.csproj");
  assert.ok(src.includes("ThinkingDesktopTray.exe"), "启动独立产物 ThinkingDesktopTray.exe");
  assert.ok(src.includes('$psi.Arguments = "--tray"'), "传入 --tray 标志启动纯托盘模式");
  assert.ok(src.includes("System.Diagnostics.ProcessStartInfo"), "使用 .NET ProcessStartInfo 无窗启动");
  assert.ok(src.includes("$psi.CreateNoWindow = $true") && src.includes("$psi.UseShellExecute = $false"), "无控制台弹窗");
  assert.doesNotMatch(src, /cmd\s*\/c|cmd\.exe|\.vbs|wscript|cscript/i, "不得使用 cmd /c 或 .vbs");
  assert.equal(includeInWindowsPackage("win/start-tray-hidden.ps1"), true);
});

test("进程名隔离：ThinkingDesktopTray.exe 不会被 /wallpaper 误判为壁纸，也不会被壁纸 taskkill 误杀", () => {
  assert.equal(
    isWallpaperRunningInList([{ pid: 1001, cpu: 0, comm: "C:\\App\\win\\ThinkingDesktopTray.exe" }], "win32"),
    false,
    "/wallpaper 状态检测不得把 ThinkingDesktopTray.exe 误判为壁纸运行中",
  );
  assert.equal(
    isWallpaperRunningInList([{ pid: 1002, cpu: 0, comm: "C:\\App\\win\\ThinkingDesktopWallpaper.exe" }], "win32"),
    true,
    "/wallpaper 状态检测仍正确识别 ThinkingDesktopWallpaper.exe",
  );

  const plan = buildWindowsRestartPlan("wallpaper", { root: "C:\\App" });
  const stopStep = plan.find((s) => s.kind === "wallpaper-stop");
  assert.ok(stopStep, "壁纸重启计划包含停止步骤");
  assert.deepEqual(stopStep.args, ["/IM", "ThinkingDesktopWallpaper.exe", "/F"]);
  assert.ok(!stopStep.args.join(" ").includes("ThinkingDesktopTray"), "壁纸 taskkill 不得波及 ThinkingDesktopTray.exe");
});
