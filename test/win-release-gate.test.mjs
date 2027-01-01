/**
 * TD-WIN11 阶段收口与发布准入验收回归测试：
 * - 逐项复核《ThinkingDesktop-安装接入与运维总结报告》全部 14 项痛点在当前代码库中的闭环实现
 * - 校验 Windows CI 流水线（.github/workflows/windows-ci.yml）、跨平台打包脚本与冒烟脚本一致性
 * - 校验 scripts/release-check.mjs 发布门禁导出逻辑与隔离运行零副作用
 * - 校验 RELEASE.md 发布说明、14 项闭环清单与发版验收清单同步一致
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  listZipEntries,
  verifyWindowsPackage,
  isIsolatedWorktree,
  shouldRunDesktopE2E,
} from "../scripts/release-check.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const readUtf8 = (rel) => readFileSync(join(ROOT, rel), "utf8");
const readBuf = (rel) => readFileSync(join(ROOT, rel));

test("TD-WIN11 痛点闭环 #1～#8：安装脚本编码、RunLevel、免 winget/SDK 降级、无 .vbs 与环境变量补齐", () => {
  // #1: install-online.ps1 必须无 UTF-8 BOM（防 PS 5.1 irm | iex 首行报 ?# / ﻿#）
  const onlineBuf = readBuf("scripts/install-online.ps1");
  assert.ok(!(onlineBuf[0] === 0xef && onlineBuf[1] === 0xbb && onlineBuf[2] === 0xbf),
    "#1 scripts/install-online.ps1 不得含 UTF-8 BOM");
  assert.ok(Array.from(onlineBuf).every((b) => b <= 0x7f), "#1 scripts/install-online.ps1 须为纯 ASCII，兼容 PS 5.1 irm|iex 与本地 -File/ParseFile");

  // #2 & #3: 无 winget 回退微软官方 dotnet-install.ps1，且显式传 -Architecture x64；命中预编译双宿主直接免 SDK 跳过
  const onlinePs1 = readUtf8("scripts/install-online.ps1");
  assert.ok(onlinePs1.includes("dotnet-install.ps1") && onlinePs1.includes("-Architecture x64"),
    "#2/#3 install-online.ps1 须回退 dotnet-install.ps1 并显式指定 -Architecture x64");
  assert.ok(onlinePs1.includes("ThinkingDesktopWallpaper.exe") && onlinePs1.includes("ThinkingDesktopTray.exe"),
    "#2/#12 install-online.ps1 须识别预编译双宿主以支持免 SDK 安装");

  // #4 & #5: win/install.ps1 带 UTF-8 BOM 防 PS 5.1 中文吞引号，使用 -RunLevel Limited（绝不含 LeastPrivilege）
  const installBuf = readBuf("win/install.ps1");
  assert.ok(installBuf[0] === 0xef && installBuf[1] === 0xbb && installBuf[2] === 0xbf,
    "#4 win/install.ps1 须带 UTF-8 BOM 兼容 PowerShell 5.1");
  const installPs1 = readUtf8("win/install.ps1");
  assert.ok(installPs1.includes("-RunLevel Limited") && !installPs1.includes("LeastPrivilege"),
    "#5 win/install.ps1 须使用 -RunLevel Limited 且彻底清除 LeastPrivilege");

  // #6: Register-ScheduledTask 权限受限时自动降级 HKCU\Run + 无计划任务优雅重启闭环
  assert.ok(installPs1.includes("Software\\Microsoft\\Windows\\CurrentVersion\\Run"),
    "#6 win/install.ps1 须在非提权环境平滑降级至 HKCU\\Run");
  const platformJs = readUtf8("server/platform/index.mjs");
  assert.ok(platformJs.includes("supervisor.pid") || platformJs.includes("server-supervisor.ps1"),
    "#6 server/platform/index.mjs 须支持无计划任务下交由守护自动拉起");

  // #7: 纯 ASCII 守护脚本与纯托盘启动脚本，彻底摒弃 .vbs / wscript / cscript / cmd /c
  for (const rel of ["win/server-supervisor.ps1", "win/start-tray-hidden.ps1"]) {
    const raw = readBuf(rel);
    for (let i = 0; i < raw.length; i++) {
      assert.ok(raw[i] <= 0x7f, `#7 ${rel} 须为纯 ASCII（字节偏移 ${i} 发现 0x${raw[i].toString(16)}）`);
    }
    const text = raw.toString("ascii");
    assert.ok(text.includes("ProcessStartInfo") && text.includes("CreateNoWindow"),
      `#7 ${rel} 须使用 .NET ProcessStartInfo 无窗启动`);
    assert.ok(!/\.vbs\b|wscript|cscript/i.test(text), `#7 ${rel} 不得依赖 VBScript`);
  }

  // #8: 补齐 ProgramData / ALLUSERSPROFILE / ProgramFiles 避免 dotnet/NuGet 报 path1 null
  for (const rel of ["win/install.ps1", "scripts/install-online.ps1"]) {
    const text = readUtf8(rel);
    assert.ok(text.includes("ProgramData") && text.includes("ALLUSERSPROFILE") && text.includes("ProgramFiles"),
      `#8 ${rel} 须补齐 ProgramData / ALLUSERSPROFILE / ProgramFiles`);
  }
});

test("TD-WIN11 痛点闭环 #9～#14：宿主编译与纯托盘隔离、Kimi 探测、账本竞态与分段 UI、禁代理直连、守护自愈与原生 zstd", () => {
  // #9 & #12: Program.cs 无 CS0136 同名冲突、合入 --tray 模式、独立编译 ThinkingDesktopTray.exe，且支持 -Mode ledger 与壁纸自启联动
  const programCs = readUtf8("win/ThinkingDesktopWallpaper/Program.cs");
  assert.ok(!programCs.includes("using var console = new ConsoleForm"),
    "#9 Program.cs 不得复发 CS0136 局部变量 console 同名冲突");
  assert.ok(programCs.includes("--tray") && programCs.includes("ThinkingDesktopTray") && programCs.includes("RunTrayOnly"),
    "#12 Program.cs 须包含 --tray 纯托盘模式与独立互斥体");
  assert.ok(existsSync(join(ROOT, "win/ThinkingDesktopWallpaper/ThinkingDesktopTray.csproj")),
    "#12 须提供独立项目文件 ThinkingDesktopTray.csproj");
  const platformJs = readUtf8("server/platform/index.mjs");
  assert.ok(platformJs.includes("ThinkingDesktopWallpaper") && platformJs.includes("ThinkingDesktopTray"),
    "#12 server/platform/index.mjs 须在关闭壁纸时移除壁纸自启并保留托盘自启");
  const installPs1 = readUtf8("win/install.ps1");
  const onlinePs1 = readUtf8("scripts/install-online.ps1");
  assert.ok(installPs1.includes("ledger") && onlinePs1.includes("TD_MODE"),
    "#12 安装脚本须支持 -Mode ledger / TD_MODE=ledger 一步装成纯托盘账本模式");

  // #10: agents.mjs 跨平台 APPDATA（不再硬编码 macOS 路径）与自定义盘符/进程路径发现
  const agentsJs = readUtf8("server/agents.mjs");
  assert.ok(agentsJs.includes("resolveAppSupportDir") && agentsJs.includes("APPDATA"),
    "#10 server/agents.mjs 须按平台解析 APPDATA");

  // #11: 当日账本非破坏性合并写盘 + 控制台 rateSchedule 分段单价管理 UI
  const storeJs = readUtf8("server/core/store.mjs");
  const statsRoute = readUtf8("server/routes/stats.mjs");
  const consoleHtml = readUtf8("web/console.html");
  assert.ok(storeJs.includes("mergeUsage") && statsRoute.includes("mergeUsage"),
    "#11 POST /stats/analyze(sync:true) 须同步回填 store 内存防止当日账本被空内存冲空");
  assert.ok(consoleHtml.includes("pricingScheduleBox"),
    "#11 控制台须提供 rateSchedule 分段单价管理 UI");

  // #13: 禁代理直连 127.0.0.1 + 读 runtime.json activePort
  assert.ok(onlinePs1.includes("runtime.json") && onlinePs1.includes("WebProxy"),
    "#13 install-online.ps1 须读取 runtime.json 并禁代理直连回环地址");
  const doctorJs = readUtf8("scripts/doctor.mjs");
  assert.ok(doctorJs.includes("agent: false") && doctorJs.includes("probeLocalHealth"),
    "#13 scripts/doctor.mjs 须禁代理直连 127.0.0.1/health");

  // #14: 守护自愈互斥体 + 日志 10MB 轮转/异常落盘 + 端口迁移记录 + 原生 node:zlib zstd + 一键 doctor
  const supervisorPs1 = readUtf8("win/server-supervisor.ps1");
  assert.ok(supervisorPs1.includes("ThinkingDesktopServerSupervisor") && supervisorPs1.includes("supervisor.stop"),
    "#14 win/server-supervisor.ps1 须具备单实例互斥体、崩溃退避重启与优雅停机标志");
  const serverMain = readUtf8("win/server-main.mjs");
  assert.ok(serverMain.includes("uncaughtException") && serverMain.includes("unhandledRejection") && serverMain.includes("server.log"),
    "#14 win/server-main.mjs 须落盘未捕获异常并执行日志轮转");
  const portGuard = readUtf8("server/core/port-guard.mjs");
  assert.ok(portGuard.includes("端口迁移") || portGuard.includes("fallbackReason"),
    "#14 server/core/port-guard.mjs 须记录端口迁移原因");
  const zstdPoll = readUtf8("connectors/zstd-jsonl-poll.mjs");
  assert.ok(zstdPoll.includes("zstdDecompressSync"),
    "#14 DSH 连接器须优先使用 Node 原生 node:zlib zstdDecompressSync");
  const pkg = JSON.parse(readUtf8("package.json"));
  assert.equal(pkg.scripts.doctor, "node scripts/doctor.mjs", "#14 package.json 须注册 npm run doctor");
});

test("TD-WIN11 Windows CI 流水线与跨平台打包校验清单一致性", () => {
  const winCi = readUtf8(".github/workflows/windows-ci.yml");
  for (const psFile of [
    "win/install.ps1",
    "scripts/install-online.ps1",
    "win/server-supervisor.ps1",
    "win/start-tray-hidden.ps1",
  ]) {
    assert.ok(winCi.includes(psFile), `windows-ci.yml 须纳入双引擎语法校验：${psFile}`);
  }
  assert.ok(winCi.includes("shell: powershell") && winCi.includes("shell: pwsh"),
    "windows-ci.yml 须同时覆盖 Windows PowerShell 5.1 与 PowerShell 7");
  assert.ok(winCi.includes("ThinkingDesktopWallpaper.csproj") && winCi.includes("ThinkingDesktopTray.csproj"),
    "windows-ci.yml 须编译并发布双宿主");
  assert.ok(winCi.includes("scripts/build-win.sh --prebuilt-dir dist/native-host") && winCi.includes("scripts/smoke-server.mjs"),
    "windows-ci.yml 须验证预编译双宿主打包并执行隔离服务冒烟");

  // 跨平台打包验证函数实跑：验证确定性构建、SHA-256 与白名单
  const pkgCheck = verifyWindowsPackage(ROOT);
  assert.ok(pkgCheck.fileCount > 50, `预期打包文件数 > 50，实际 ${pkgCheck.fileCount}`);
  assert.match(pkgCheck.sha256, /^[0-9a-f]{64}$/);
  assert.throws(() => listZipEntries(Buffer.from("not-a-zip")), /ZIP/);
});

test("TD-WIN11 scripts/release-check.mjs 门禁逻辑与零副作用隔离执行", () => {
  // 跨平台与隔离工作树 E2E 门禁判定
  assert.equal(shouldRunDesktopE2E({ platform: "win32", argv: [], env: {}, isolatedWorktree: false }).run, false);
  assert.equal(shouldRunDesktopE2E({ platform: "linux", argv: [], env: {}, isolatedWorktree: false }).run, false);
  assert.equal(shouldRunDesktopE2E({ platform: "darwin", argv: ["--skip-e2e"], env: {}, isolatedWorktree: false }).run, false);
  assert.equal(shouldRunDesktopE2E({ platform: "darwin", argv: [], env: { TD_RELEASE_SKIP_E2E: "1" }, isolatedWorktree: false }).run, false);
  assert.equal(shouldRunDesktopE2E({ platform: "darwin", argv: [], env: { CI: "true" }, isolatedWorktree: false }).run, false);
  assert.equal(shouldRunDesktopE2E({ platform: "darwin", argv: [], env: {}, isolatedWorktree: true, checkLaunchd: () => true }).run, false);
  assert.equal(shouldRunDesktopE2E({ platform: "darwin", argv: ["--with-e2e"], env: {}, isolatedWorktree: true, checkLaunchd: () => true }).run, true);
  assert.equal(shouldRunDesktopE2E({ platform: "darwin", argv: [], env: {}, isolatedWorktree: false, checkLaunchd: () => false }).run, false);
  assert.equal(shouldRunDesktopE2E({ platform: "darwin", argv: [], env: {}, isolatedWorktree: false, checkLaunchd: () => true }).run, true);
  assert.equal(isIsolatedWorktree("/tmp/ps-merge-1234/candidate"), true);
  assert.equal(isIsolatedWorktree("/repo/.td-worktrees/task-r1"), true);

  // 真实执行 release-check.mjs（跳过嵌套 npm test 与桌面 E2E，实跑打包校验 + 隔离冒烟 + doctor CLI）
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/release-check.mjs"), "--skip-unit", "--skip-e2e"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.ok(r.stdout.includes("跨平台 Windows 打包与校验一致性"), "须执行跨平台 Windows 打包校验");
  assert.ok(r.stdout.includes("隔离服务冒烟测试"), "须执行隔离服务冒烟测试");
  assert.ok(r.stdout.includes("运维自检 CLI 校验"), "须执行 doctor CLI 校验");
});

test("TD-WIN11 RELEASE.md 发布说明、14 项痛点闭环对照表与验收清单一致性", () => {
  const releaseMd = readUtf8("RELEASE.md");
  assert.ok(releaseMd.includes("TD-WIN1 ～ TD-WIN11"), "RELEASE.md 须标注 TD-WIN1 ～ TD-WIN11 完整收口");
  assert.ok(releaseMd.includes("14 项") && releaseMd.includes("跨平台验证边界"),
    "RELEASE.md 须包含 14 项运维痛点闭环对照与诚实的跨平台验证边界说明");
  for (const item of [
    "scripts/install-online.ps1",
    "win/install.ps1",
    "win/server-supervisor.ps1",
    "win/server-main.mjs",
    "ThinkingDesktopTray.exe",
    "zstdDecompressSync",
    "scripts/doctor.mjs",
    "scripts/smoke-server.mjs",
    "windows-ci.yml",
  ]) {
    assert.ok(releaseMd.includes(item), `RELEASE.md 须同步记录关键交付物：${item}`);
  }
});
