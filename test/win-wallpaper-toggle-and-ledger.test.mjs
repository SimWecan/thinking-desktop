/**
 * TD-WIN5 回归测试：
 * - server/platform/index.mjs：setWallpaperRunning(false) 在 Windows 上终止 ThinkingDesktopWallpaper.exe 并清理壁纸自启项，保留/确保 ThinkingDesktopTray 自启；重新开启时恢复壁纸自启并拉起
 * - win/install.ps1 与 scripts/install-online.ps1：支持 -Mode ledger|full 与 $env:TD_MODE=ledger 一步装成纯托盘账本模式
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  WIN_HKCU_RUN_KEY,
  WIN_WALLPAPER_RUN_NAME,
  WIN_TRAY_RUN_NAME,
  buildWindowsWallpaperTogglePlan,
  setWallpaperRunning,
} from "../server/platform/index.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const readUtf8 = (rel) => readFileSync(join(ROOT, rel), "utf8");

test("buildWindowsWallpaperTogglePlan：关闭壁纸时清理壁纸自启并保留托盘自启，开启时恢复壁纸自启", () => {
  const root = "C:\\Users\\Alice\\Thinking Desktop";

  const offSteps = buildWindowsWallpaperTogglePlan(false, {
    root,
    hasWallExe: true,
    hasTrayExe: true,
    hasTrayLauncher: true,
  });
  assert.deepEqual(
    offSteps.map((s) => s.kind),
    ["wallpaper-stop", "wallpaper-autostart-remove", "tray-autostart-ensure", "tray-start"],
  );
  assert.deepEqual(offSteps[0].args, ["/IM", "ThinkingDesktopWallpaper.exe", "/F"]);
  assert.deepEqual(offSteps[1].args, ["delete", WIN_HKCU_RUN_KEY, "/v", WIN_WALLPAPER_RUN_NAME, "/f"]);
  assert.equal(offSteps[2].file, "reg");
  assert.ok(offSteps[2].args.includes(WIN_TRAY_RUN_NAME) && offSteps[2].args.includes("add"), "保留/确保 ThinkingDesktopTray 自启");
  assert.ok(offSteps[2].args.join(" ").includes("start-tray-hidden.ps1"), "优先使用隐藏托盘启动脚本");
  assert.ok(offSteps[3].file.endsWith("ThinkingDesktopTray.exe") && offSteps[3].args.includes("--tray"));

  const onSteps = buildWindowsWallpaperTogglePlan(true, { root, hasWallExe: true });
  assert.deepEqual(onSteps.map((s) => s.kind), ["wallpaper-autostart-restore", "wallpaper-start"]);
  assert.equal(onSteps[0].file, "reg");
  assert.ok(onSteps[0].args.includes("add") && onSteps[0].args.includes(WIN_WALLPAPER_RUN_NAME));
  assert.ok(onSteps[0].args.join(" ").includes("ThinkingDesktopWallpaper.exe"));
  assert.ok(onSteps[1].file.endsWith("ThinkingDesktopWallpaper.exe"));

  const onMissingHost = buildWindowsWallpaperTogglePlan(true, { root, hasWallExe: false });
  assert.deepEqual(onMissingHost, [], "未编译壁纸宿主时不得写入失效自启项或报错启动");
});

test("setWallpaperRunning(win32)：关闭壁纸执行 taskkill + 删壁纸自启 + 保留托盘；重新开启恢复壁纸自启并启动", () => {
  const root = "C:\\Users\\Alice\\Thinking Desktop";
  const syncCalls = [];
  const spawnCalls = [];

  const offRes = setWallpaperRunning(false, {
    root,
    platform: "win32",
    spawnSyncFn: (file, args) => {
      syncCalls.push({ file, args });
      return { status: 0 };
    },
    spawnFn: (file, args) => {
      spawnCalls.push({ file, args });
      return { unref() {} };
    },
    existsSyncFn: (p) => String(p).endsWith("ThinkingDesktopTray.exe") || String(p).endsWith("start-tray-hidden.ps1"),
  });

  assert.deepEqual(offRes, {
    ok: true,
    enabled: false,
    action: "stopped",
    platform: "win32",
    autostart: "wallpaper-removed-tray-kept",
  });
  assert.equal(syncCalls.some((c) => c.file === "taskkill" && c.args.includes("ThinkingDesktopWallpaper.exe")), true);
  assert.equal(syncCalls.some((c) => c.file === "reg" && c.args.includes("delete") && c.args.includes(WIN_WALLPAPER_RUN_NAME)), true);
  assert.equal(syncCalls.some((c) => c.file === "reg" && c.args.includes("delete") && c.args.includes(WIN_TRAY_RUN_NAME)), false,
    "关闭壁纸绝不得删除 ThinkingDesktopTray 自启项");
  assert.equal(syncCalls.some((c) => c.file === "reg" && c.args.includes("add") && c.args.includes(WIN_TRAY_RUN_NAME)), true);
  assert.equal(spawnCalls.length, 1);
  assert.ok(spawnCalls[0].file.endsWith("ThinkingDesktopTray.exe"));

  syncCalls.length = 0;
  spawnCalls.length = 0;

  const onRes = setWallpaperRunning(true, {
    root,
    platform: "win32",
    spawnSyncFn: (file, args) => {
      syncCalls.push({ file, args });
      return { status: 0 };
    },
    spawnFn: (file, args) => {
      spawnCalls.push({ file, args });
      return { unref() {} };
    },
    existsSyncFn: (p) => String(p).endsWith("ThinkingDesktopWallpaper.exe"),
  });

  assert.deepEqual(onRes, {
    ok: true,
    enabled: true,
    action: "started-exe",
    platform: "win32",
    autostart: "wallpaper-restored",
  });
  assert.equal(syncCalls.some((c) => c.file === "reg" && c.args.includes("add") && c.args.includes(WIN_WALLPAPER_RUN_NAME)), true);
  assert.equal(spawnCalls.length, 1);
  assert.ok(spawnCalls[0].file.endsWith("ThinkingDesktopWallpaper.exe"));
});

test("win/install.ps1 与 scripts/install-online.ps1：支持 -Mode ledger|full 与 $env:TD_MODE=ledger 一步装成纯托盘账本模式", () => {
  const winInstall = readUtf8("win/install.ps1");
  assert.ok(winInstall.includes("param(") && winInstall.includes('[string]$Mode = ""'), "win/install.ps1 支持 -Mode 参数");
  assert.ok(winInstall.includes("$env:TD_MODE"), "win/install.ps1 支持 $env:TD_MODE 环境变量");
  assert.ok(winInstall.includes('if ($Mode -eq "ledger")'), "win/install.ps1 支持 ledger 分支");
  assert.ok(winInstall.includes('$uiObj["wallpaperEnabled"] = $false'), "ledger 模式需持久化 wallpaperEnabled=false");
  assert.ok(winInstall.includes("ThinkingDesktopTray.csproj"), "编译独立纯托盘宿主 ThinkingDesktopTray.csproj");
  assert.ok(winInstall.includes('-Name "ThinkingDesktopTray"'), "注册 ThinkingDesktopTray 登录自启");
  assert.ok(winInstall.includes('Remove-ItemProperty -Path $runKeyPath -Name "ThinkingDesktopWallpaper"'),
    "ledger 模式清理壁纸自启项");
  assert.ok(winInstall.includes('Set-ItemProperty -Path $runKeyPath -Name "ThinkingDesktopWallpaper"'),
    "full 模式注册壁纸自启项");

  const onlineInstall = readUtf8("scripts/install-online.ps1");
  assert.ok(onlineInstall.includes("param(") && onlineInstall.includes('[string]$Mode = ""'), "install-online.ps1 支持 -Mode 参数");
  assert.ok(onlineInstall.includes("$env:TD_MODE"), "install-online.ps1 支持 $env:TD_MODE=ledger");
  assert.ok(onlineInstall.includes("-File $installer -Mode $InstallMode"), "向 win\\install.ps1 透传 -Mode");
  assert.ok(onlineInstall.includes('Get-Process -Name "ThinkingDesktopTray"'), "覆盖升级前同步停止纯托盘进程防文件锁");
  assert.ok(onlineInstall.includes("ThinkingDesktopTray.exe"), "ledger 模式下优先用 ThinkingDesktopTray.exe --console 打开原生控制台");
});
