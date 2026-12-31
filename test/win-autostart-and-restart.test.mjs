/**
 * TD-WIN3 回归测试：
 * - win/install.ps1：Register-ScheduledTask 返回 Access is denied 时自动平滑降级为 HKCU\Run 指向 win\server-supervisor.ps1 并立即后台拉起守护；安装/升级前停守护、壁纸与旧 node 进程并清理 supervisor.stop
 * - scripts/install-online.ps1：覆盖升级解压前可靠停止壁纸、守护进程与旧服务进程，且不把 supervisor.stop 随 data/ 备份还原回来
 * - server/platform/index.mjs：Windows 无计划任务时支持优雅自退出交由守护自动拉起（含 TD_SUPERVISED=1、data/supervisor.pid 与未受管守护引导三种场景）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import {
  buildWindowsRestartPlan,
  isWindowsSupervised,
  restartTarget,
} from "../server/platform/index.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const readUtf8 = (rel) => readFileSync(join(ROOT, rel), "utf8");

test("win/install.ps1：Access is denied 自动降级为 HKCU\\Run 指向守护脚本，并在安装前释放守护/壁纸/旧服务锁", () => {
  const s = readUtf8("win/install.ps1");

  // 1) 安装前优雅停守护 + 强清残留守护与新旧入口 node 进程 + 清理 supervisor.stop
  const idxStopSentinel = s.indexOf("supervisor.stop");
  const idxStopSup = s.indexOf("win\\server-supervisor.ps1");
  const idxStopWall = s.indexOf('Get-Process -Name "ThinkingDesktopWallpaper"');
  const idxBuild = s.indexOf('dotnet build "$PSScriptRoot');
  assert.ok(idxStopSentinel > 0 && idxStopSentinel < idxBuild, "构建前必须先写入/清理 supervisor.stop 停掉旧守护");
  assert.ok(idxStopSup > 0 && idxStopSup < idxBuild, "构建前必须按命令行精准清扫残留 server-supervisor.ps1");
  assert.ok(s.includes("win\\server-main.mjs"), "构建前必须同时匹配清理 win\\server-main.mjs 与 server\\index.mjs 的旧 node 进程");
  assert.ok(idxStopWall > 0 && idxStopWall < idxBuild, "构建前必须停止壁纸/托盘宿主释放文件锁");

  // 2) 自启注册优先计划任务指向守护脚本，失败（含 Access is denied）自动降级为 HKCU\Run 并立即隐藏拉起
  assert.ok(s.includes("HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"), "必须支持降级写入 HKCU\\Run 自启项");
  assert.ok(s.includes("Access is denied"), "必须显式识别 Register-ScheduledTask 的 Access is denied 错误");
  assert.ok(s.includes("Set-ItemProperty -Path $runKeyPath -Name $runValueName -Value $runCommand"), "降级后写入 HKCU\\Run 值");
  assert.ok(s.includes("Start-Process -FilePath $launchExe -ArgumentList $launchArgs -WorkingDirectory $root -WindowStyle Hidden"),
    "降级后立即以隐藏窗口拉起守护进程");
  assert.ok(s.includes("Remove-ItemProperty -Path $runKeyPath -Name $runValueName"), "计划任务成功时清理旧 HKCU\\Run 项避免双入口");
  assert.ok(s.includes("-WindowStyle Hidden -ExecutionPolicy Bypass -File"), "自启命令以隐藏无弹窗方式运行守护脚本");
});

test("scripts/install-online.ps1：覆盖升级前停壁纸、守护与旧服务进程，并确保不把 supervisor.stop 还原进新安装", () => {
  const s = readUtf8("scripts/install-online.ps1");
  const idxExpand = s.indexOf("Expand-Archive");
  const idxStopFile = s.indexOf("supervisor.stop");
  const idxSupMarker = s.indexOf("win\\server-supervisor.ps1");
  const idxMainMarker = s.indexOf("win\\server-main.mjs");

  assert.ok(idxStopFile > 0 && idxStopFile < idxExpand, "解压覆盖前必须触发 supervisor.stop 停止守护");
  assert.ok(idxSupMarker > 0 && idxSupMarker < idxExpand, "解压覆盖前必须清扫残留守护 PowerShell 进程");
  assert.ok(idxMainMarker > 0 && idxMainMarker < idxExpand, "解压覆盖前必须清扫 win\\server-main.mjs 旧 node 进程");

  const removeStops = [...s.matchAll(/Remove-Item -Path \$installStopFile/g)].map((m) => m.index);
  assert.ok(removeStops.length >= 2, "必须在备份 data/ 前与恢复 data/ 后清理 supervisor.stop，防止新守护被误停");
  assert.ok(removeStops[0] < idxExpand && removeStops[removeStops.length - 1] > idxExpand,
    "supervisor.stop 需在解压前与解压还原后双保险清理");
  assert.ok(s.includes("logs\\server.log"), "超时报错指引应指向新的 logs\\server.log");
});

test("isWindowsSupervised：识别 TD_SUPERVISED=1 与 data/supervisor.pid 托管关系", (t) => {
  assert.equal(isWindowsSupervised({ env: { TD_SUPERVISED: "1" }, pid: 100 }), true);
  assert.equal(isWindowsSupervised({ env: {}, pid: 100 }), false);

  const root = mkdtempSync(join(tmpdir(), "td-win-sup-detect-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(join(root, "data", "supervisor.pid"), JSON.stringify({ supervisorPid: 888, childPid: 999 }));

  assert.equal(isWindowsSupervised({ root, env: {}, pid: 999 }), true, "childPid 匹配当前进程时判定为受管");
  assert.equal(isWindowsSupervised({ root, env: {}, pid: 123 }), false, "childPid 不匹配时不得误判受管");
});

test("buildWindowsRestartPlan：有计划任务走 schtasks，无计划任务受管走自退出，未受管有守护脚本则引导守护后自退出", () => {
  const root = "C:\\Users\\Alice\\Thinking Desktop";

  const withTask = buildWindowsRestartPlan("server", { root, hasScheduledTask: true });
  assert.deepEqual(withTask.map((s) => s.kind), ["server-restart-delayed"]);

  const supervisedOnly = buildWindowsRestartPlan("server", { root, hasScheduledTask: false, supervised: true });
  assert.deepEqual(supervisedOnly, [{ kind: "server-self-exit-for-supervisor", delayMs: 800, exitCode: 0 }]);

  const bothSupervised = buildWindowsRestartPlan("both", { root, hasScheduledTask: false, supervised: true });
  assert.deepEqual(bothSupervised.map((s) => s.kind), [
    "wallpaper-stop",
    "wallpaper-start",
    "server-self-exit-for-supervisor",
  ]);

  const bootstrap = buildWindowsRestartPlan("server", {
    root,
    hasScheduledTask: false,
    supervised: false,
    supervisorScript: `${root}\\win\\server-supervisor.ps1`,
  });
  assert.deepEqual(bootstrap.map((s) => s.kind), ["supervisor-bootstrap", "server-self-exit-for-supervisor"]);
  assert.equal(bootstrap[0].file, "powershell.exe");
  assert.ok(bootstrap[0].args.includes(`${root}\\win\\server-supervisor.ps1`));
});

test("restartTarget(win32)：无计划任务且受守护托管时，优雅自退出交由守护自动拉起并同步重启壁纸", () => {
  const root = "C:\\Users\\Alice\\Thinking Desktop";
  const spawned = [];
  const syncCalls = [];
  const exits = [];

  const res = restartTarget("both", {
    root,
    platform: "win32",
    env: { TD_SUPERVISED: "1" },
    spawnSyncFn: (file, args) => {
      syncCalls.push({ file, args });
      if (file === "schtasks") return { status: 1 }; // 无计划任务
      return { status: 0 };
    },
    spawnFn: (file, args, opts) => {
      spawned.push({ file, args, opts });
      return { unref() {} };
    },
    existsSyncFn: (p) => String(p).endsWith("ThinkingDesktopWallpaper.exe"),
    scheduleExit: (delayMs, exitCode) => { exits.push({ delayMs, exitCode }); },
  });

  assert.deepEqual(res, {
    ok: true,
    target: "both",
    restarting: 2,
    platform: "win32",
    mode: "supervisor-self-exit",
  });
  assert.equal(exits.length, 1);
  assert.equal(exits[0].exitCode, 0);
  assert.ok(exits[0].delayMs >= 500, "需留出延时让 /restart HTTP 响应先返回");
  assert.equal(syncCalls.some((c) => c.file === "taskkill"), true);
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0].file.endsWith("ThinkingDesktopWallpaper.exe"));
});

test("restartTarget(win32)：无计划任务且未设 TD_SUPERVISED 但存在守护脚本时，引导拉起守护并自退出；两者全无时报错", () => {
  const root = "/tmp/td-fake-win-root";
  const spawned = [];
  const exits = [];

  const resBootstrap = restartTarget("server", {
    root,
    platform: "win32",
    env: {},
    spawnSyncFn: () => ({ status: 1 }),
    spawnFn: (file, args) => {
      spawned.push({ file, args });
      return { unref() {} };
    },
    existsSyncFn: (p) => String(p).endsWith("server-supervisor.ps1"),
    scheduleExit: (delayMs, exitCode) => { exits.push({ delayMs, exitCode }); },
  });

  assert.equal(resBootstrap.ok, true);
  assert.equal(resBootstrap.mode, "supervisor-bootstrap-exit");
  assert.equal(resBootstrap.restarting, 1);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].file, "powershell.exe");
  assert.equal(exits.length, 1);

  const resMissing = restartTarget("server", {
    root,
    platform: "win32",
    env: {},
    spawnSyncFn: () => ({ status: 1 }),
    existsSyncFn: () => false,
    scheduleExit: () => { assert.fail("缺少计划任务和守护脚本时不应触发自退出"); },
  });

  assert.equal(resMissing.ok, false);
  assert.equal(resMissing.restarting, 0);
  assert.match(resMissing.error, /计划任务.*未注册.*守护脚本/);
});
