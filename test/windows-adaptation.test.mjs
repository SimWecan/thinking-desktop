/**
 * Windows 平台适配回归测试（离线可跑，无需 Windows / dotnet）：
 * - PowerShell 5.1 中文乱码（无 BOM UTF-8 被按 GBK 解析）与安装进程文件锁
 * - Node 进程采样的 PowerShell GBK stdout 乱码与 Windows 重启计划纯函数
 * - 壁纸宿主 PerMonitorV2 / 物理像素铺满 / 去 WS_EX_LAYERED / 托盘不置顶
 * - 控制台默认桌面三栏尺寸与深色 TerraFin 主题、窄屏对齐、MIME 与品牌图标
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import {
  WIN_PS_CMD,
  WIN_PS_UTF8_PREFIX,
  parseProcessLines,
  buildWindowsRestartPlan,
} from "../server/platform/index.mjs";
import { MIME } from "../server/routes/pages.mjs";
import { buildWindowsPackage, includeInWindowsPackage, stageWindowsPackage } from "../scripts/build-win.mjs";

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

function assertPs51GbkQuoteSafe(buf, label) {
  // 模拟中文 Windows PowerShell 5.1 无 BOM 按 CP936/GBK 解码时的双字节吞字符风险：
  // 任何高位字节 (0x81..0xFE) 若紧邻 PowerShell 语法定界符 (" ' $ ` { } \) 均会被吞掉导致语法错。
  const data = (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) ? buf.subarray(3) : buf;
  const syntaxBytes = new Set([0x22, 0x27, 0x24, 0x60, 0x7b, 0x7d, 0x5c]);
  let line = 1;
  for (let i = 0; i < data.length; i++) {
    const b = data[i];
    if (b === 0x0a) { line++; continue; }
    if (b >= 0x81 && b <= 0xfe) {
      const next = data[i + 1];
      assert.ok(
        next === undefined || !syntaxBytes.has(next),
        `${label} 第 ${line} 行：多字节中文后紧邻敏感符号 ${next ? JSON.stringify(String.fromCharCode(next)) : ""}，PS 5.1 CP936 下存在吞引号/语法符风险`,
      );
      i++;
    }
  }
}

test("PowerShell 脚本编码：win/install.ps1 带 BOM、install-online.ps1 纯 ASCII 无 BOM（兼容 irm|iex 与 PS 5.1 ParseFile），均 CRLF 且防 PS 5.1 吞引号", () => {
  const localBuf = readFileSync(join(ROOT, "win/install.ps1"));
  assert.ok(localBuf.length > 3, "win/install.ps1 非空");
  assert.deepEqual(Array.from(localBuf.subarray(0, 3)), [0xef, 0xbb, 0xbf], "win/install.ps1 为本地 -File 执行，必须带 UTF-8 BOM 防 PS 5.1 按 GBK 解码");

  const onlineBuf = readFileSync(join(ROOT, "scripts/install-online.ps1"));
  assert.ok(onlineBuf.length > 3, "scripts/install-online.ps1 非空");
  assert.notDeepEqual(Array.from(onlineBuf.subarray(0, 3)), [0xef, 0xbb, 0xbf], "scripts/install-online.ps1 为远端 irm|iex 执行，必须去 BOM 防首行 ?# 告警");
  assert.equal(onlineBuf[0], 0x23, "scripts/install-online.ps1 首字节应直接以 # 注释开头");
  assert.ok(Array.from(onlineBuf).every((b) => b <= 0x7f), "scripts/install-online.ps1 必须纯 ASCII：无 BOM UTF-8 中文在 PS 5.1 下会被 ParseFile/-File 按 GBK 误解码而吞引号");

  for (const [rel, buf] of [["win/install.ps1", localBuf], ["scripts/install-online.ps1", onlineBuf]]) {
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) assert.equal(buf[i - 1], 0x0d, `${rel} 不得含裸 LF（必须 CRLF）`);
    }
    const text = buf.toString("utf8");
    assert.ok(text.includes("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8"), `${rel} 必须设置控制台 UTF-8 输出编码`);
    assert.ok(!text.includes("\uFFFD"), `${rel} 解码后不得含替换字符`);
    assertBalancedBraces(text, rel);
    assertPs51GbkQuoteSafe(buf, rel);
  }
  assert.ok(readUtf8("win/install.ps1").includes("注册数据服务自启"), "中文 Write-Host 文案完整保留");
});

test("win/install.ps1：RunLevel Limited、补齐系统目录变量与用户级 dotnet、真实 node.exe 22.5+、释放进程锁并校验编译退出码", () => {
  const s = readUtf8("win/install.ps1");
  assert.ok(s.includes("-RunLevel Limited"), "New-ScheduledTaskPrincipal 必须使用合法枚举 -RunLevel Limited");
  assert.ok(!s.includes("LeastPrivilege"), "不得再使用无效枚举值 LeastPrivilege");
  assert.ok(s.includes("Get-Command node.exe"), "优先解析 node.exe 而非 .cmd 包装器");
  assert.ok(s.includes("$major -gt 22 -or ($major -eq 22 -and $minor -ge 5)"), "Node >= 22.5 版本门控");
  assert.ok(s.includes("Get-CimInstance Win32_Process"), "按命令行精确识别本安装 node 进程，避免误杀无关 node");
  assert.ok(s.includes("$serverMarker"), "只结束 CommandLine 含本安装 server\\index.mjs 的进程");

  const idxBuild = s.indexOf('dotnet build "$PSScriptRoot');
  assert.ok(s.indexOf('$env:ProgramData = "C:\\ProgramData"') > 0 && s.indexOf('$env:ProgramData = "C:\\ProgramData"') < idxBuild,
    "dotnet build 前必须补齐 ProgramData 环境变量防 NuGet 空路径异常");
  assert.ok(s.indexOf('$env:ALLUSERSPROFILE = "C:\\ProgramData"') > 0 && s.indexOf('$env:ALLUSERSPROFILE = "C:\\ProgramData"') < idxBuild,
    "dotnet build 前必须补齐 ALLUSERSPROFILE 环境变量");
  assert.ok(s.indexOf('$env:ProgramFiles = "C:\\Program Files"') > 0 && s.indexOf('$env:ProgramFiles = "C:\\Program Files"') < idxBuild,
    "dotnet build 前必须补齐 ProgramFiles 环境变量");
  assert.ok(s.indexOf('Join-Path $env:LOCALAPPDATA "Microsoft\\dotnet"') > 0 && s.indexOf('Join-Path $env:LOCALAPPDATA "Microsoft\\dotnet"') < idxBuild,
    "dotnet build 前应识别用户级 Microsoft\\dotnet 目录");

  const idxWallStop = s.indexOf('Get-Process -Name "ThinkingDesktopWallpaper"');
  const idxWallStart = s.indexOf("Start-Process $wallExe");
  assert.ok(idxWallStop > 0 && idxWallStop < idxBuild, "必须在 dotnet build 之前停止占用 exe 的壁纸宿主");
  assert.ok(idxBuild < idxWallStart, "编译成功后再启动壁纸宿主");
  assert.ok(s.indexOf("$LASTEXITCODE -ne 0") > idxBuild && s.indexOf("$LASTEXITCODE -ne 0") < idxWallStart,
    "dotnet build 非零退出码必须在启动壁纸前拦截");
});

test("install-online.ps1：覆盖升级保留数据、无 winget 回退 dotnet-install.ps1、补齐环境变量、读 runtime.json activePort 且禁代理直连 127.0.0.1", () => {
  const s = readUtf8("scripts/install-online.ps1");
  assert.ok(s.includes('$SkipInstall = ($env:TD_SKIP_INSTALL -eq "1")'), "支持 TD_SKIP_INSTALL 显式跳过安装");
  assert.ok(s.includes('$Force = ($env:TD_FORCE -eq "1")'), "兼容 TD_FORCE=1");
  assert.ok(s.includes("if ($already -and $SkipInstall -and -not $Force)"), "不能仅因服务已在运行就默认跳过升级");

  // 无 winget 自动回退微软官方 dotnet-install.ps1 -Architecture x64 用户级安装
  assert.ok(s.includes("https://dot.net/v1/dotnet-install.ps1"), "必须支持回退到微软官方 dotnet-install.ps1");
  assert.ok(s.includes("-Channel 8.0 -Architecture x64"), "dotnet-install.ps1 必须显式指定 -Channel 8.0 -Architecture x64");
  assert.ok(s.includes("-ExecutionPolicy Bypass -File $dotnetScript"), "须经 powershell -ExecutionPolicy Bypass -File 执行，兼容 Restricted 策略并重置退出码");
  assert.ok(s.includes('Join-Path $env:LOCALAPPDATA "Microsoft\\dotnet"'), "用户级安装到 %LOCALAPPDATA%\\Microsoft\\dotnet");
  assert.ok(s.includes('[Environment]::SetEnvironmentVariable("DOTNET_ROOT"'), "持久化用户级 DOTNET_ROOT");
  assert.ok(!s.includes('Die "没有 winget；请先安装 .NET 8 SDK'), "无 winget 时不得直接中止 .NET 8 SDK 安装");

  // 补齐 ProgramData / ALLUSERSPROFILE / ProgramFiles 环境变量
  assert.ok(s.includes('$env:ProgramData = "C:\\ProgramData"'), "缺省补齐 ProgramData");
  assert.ok(s.includes('$env:ALLUSERSPROFILE = "C:\\ProgramData"'), "缺省补齐 ALLUSERSPROFILE");
  assert.ok(s.includes('$env:ProgramFiles = "C:\\Program Files"'), "缺省补齐 ProgramFiles");

  // 健康检查与本机接口改读 data/runtime.json activePort 且禁用代理直连 127.0.0.1（兼容 PS 5.1）
  assert.ok(s.includes('Join-Path $InstallDir "data\\runtime.json"'), "必须从 data\\runtime.json 读取动态端口");
  assert.ok(s.includes("$rt.activePort"), "必须解析 runtime.json 的 activePort 字段");
  assert.ok(s.includes("[System.Net.HttpWebRequest]::Create($Uri)"), "通过 .NET HttpWebRequest 发起本机回环请求以兼容 PS 5.1 禁用代理");
  assert.ok(s.includes("$req.Proxy = New-Object System.Net.WebProxy"), "显式使用空 WebProxy 禁用系统与环境变量代理直连 127.0.0.1");
  assert.ok(!s.includes("-NoProxy"), "不得使用 Windows PowerShell 5.1 不支持的 -NoProxy 参数");
  assert.ok(s.includes('Invoke-LocalHttp -Uri ($baseUrl + "/health")'), "ServiceUp 健康检查必须走禁代理回环请求");
  assert.ok(s.includes('Invoke-LocalHttp -Uri ($script:Service + "/console")'), "/console 必须走动态端口禁代理回环请求");
  assert.ok(s.includes('Invoke-LocalHttp -Uri ($script:Service + "/agents")'), "/agents 必须走动态端口禁代理回环请求");
  assert.ok(s.includes('Invoke-LocalHttp -Uri ($script:Service + "/view")'), "/view 必须走动态端口禁代理回环请求");

  const idxStopWall = s.indexOf('Get-Process -Name "ThinkingDesktopWallpaper" -ErrorAction SilentlyContinue | Stop-Process');
  const idxExpand = s.indexOf("Expand-Archive");
  assert.ok(idxStopWall > 0 && idxStopWall < idxExpand, "解压覆盖前必须先停止运行中的壁纸进程");

  assert.ok(s.includes("if (-not $already)"), "覆盖升级不得把用户壁纸形态重置为 all");
  assert.ok(s.includes('"-console"') || s.includes('"--console"'), "安装完成后优先启动原生控制台");
  assert.ok(s.includes('ArgumentList "--console"'), "通过 --console 参数拉起原生控制台");
});

test("PowerShell 进程采样 UTF-8 编码前缀 + 中文路径解析不乱码", () => {
  assert.ok(WIN_PS_CMD.startsWith(WIN_PS_UTF8_PREFIX), "Get-Process 脚本必须先设置 Console.OutputEncoding=UTF8");
  assert.ok(WIN_PS_UTF8_PREFIX.includes("[Console]::OutputEncoding=[System.Text.Encoding]::UTF8"));
  assert.ok(!WIN_PS_CMD.includes("chcp"), "不依赖会闪动的 chcp 切换，直接设 .NET 输出编码");

  const lines = [
    "101 12.5 C:\\Users\\张三\\AppData\\Local\\Kimi\\Kimi.exe",
    "102 0.0 C:\\Users\\李四\\AppData\\Local\\Programs\\DeepSeek\\DeepSeek.exe",
    "103 1.25 C:\\Program Files\\ChatGPT\\ChatGPT.exe",
  ].join("\r\n") + "\r\n";
  // 模拟 Node 以 utf8 解码 powershell UTF-8 stdout（修复前这里全是 U+FFFD 乱码）
  const stdout = Buffer.from(lines, "utf8").toString("utf8");
  assert.ok(!stdout.includes("\uFFFD"));
  const rows = parseProcessLines(stdout);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].comm, "C:\\Users\\张三\\AppData\\Local\\Kimi\\Kimi.exe");
  assert.equal(rows[1].comm, "C:\\Users\\李四\\AppData\\Local\\Programs\\DeepSeek\\DeepSeek.exe");
  assert.equal(rows[2].pid, 103);
  assert.equal(rows[2].cpu, 1.25);

  const platformSrc = readUtf8("server/platform/index.mjs");
  assert.ok(platformSrc.includes("windowsHide: true"), "后台 PowerShell 采样不得弹出黑色控制台窗口");
});

test("Windows 重启计划纯函数：单壁纸、单服务、全部三种目标步骤正确且路径含空格/中文安全", () => {
  const root = "C:\\Users\\张三\\Thinking Desktop";
  const wallOnly = buildWindowsRestartPlan("wallpaper", { root });
  assert.deepEqual(wallOnly.map((s) => s.kind), ["wallpaper-stop", "wallpaper-start"]);
  assert.deepEqual(wallOnly[0].args, ["/IM", "ThinkingDesktopWallpaper.exe", "/F"]);
  assert.equal(wallOnly[1].cwd, root);
  assert.ok(wallOnly[1].file.endsWith("ThinkingDesktopWallpaper.exe"));
  assert.ok(wallOnly[1].file.startsWith(root + "\\win\\"), "宿主路径带根目录前缀（不在命令行字符串里拼接）");

  const serverOnly = buildWindowsRestartPlan("server", { root });
  assert.equal(serverOnly.length, 1);
  assert.equal(serverOnly[0].kind, "server-restart-delayed");
  assert.equal(serverOnly[0].file, "cmd.exe");
  assert.ok(serverOnly[0].args.join(" ").includes('schtasks /End /TN "ThinkingDesktopServer"'));
  assert.ok(serverOnly[0].args.join(" ").includes('schtasks /Run /TN "ThinkingDesktopServer"'));
  assert.ok(serverOnly[0].args.join(" ").includes("timeout /t 1"), "延时 1 秒让 HTTP 响应先返回再重启自身");

  const both = buildWindowsRestartPlan("both", { root });
  assert.deepEqual(both.map((s) => s.kind), ["wallpaper-stop", "wallpaper-start", "server-restart-delayed"]);

  const sysSrc = readUtf8("server/routes/system.mjs");
  assert.ok(sysSrc.includes("restartTarget(target, { root })"), "/restart 路由必须把安装根目录传给重启逻辑");
});

test("静态资源 MIME：gif/webp/ico/json/css 均返回正确 Content-Type，WebView2 严格 MIME 不拒载", () => {
  assert.equal(MIME[".gif"], "image/gif");
  assert.equal(MIME[".webp"], "image/webp");
  assert.equal(MIME[".ico"], "image/x-icon");
  assert.equal(MIME[".json"], "application/json; charset=utf-8");
  assert.equal(MIME[".css"], "text/css; charset=utf-8");
  assert.equal(MIME[".js"], "text/javascript; charset=utf-8");
});

test("Windows 壁纸宿主：PerMonitorV2 清单、物理像素铺满、去 WS_EX_LAYERED、HTTRANSPARENT 穿透、托盘不置顶", () => {
  const manifest = readUtf8("win/ThinkingDesktopWallpaper/app.manifest");
  assert.match(manifest, /<dpiAwareness[^>]*>PerMonitorV2<\/dpiAwareness>/);
  assert.match(manifest, /<dpiAware[^>]*>true\/pm<\/dpiAware>/);

  const icoPath = join(ROOT, "win/ThinkingDesktopWallpaper/app.ico");
  assert.ok(existsSync(icoPath), "必须提供品牌 app.ico");
  const ico = readFileSync(icoPath);
  assert.deepEqual(Array.from(ico.subarray(0, 4)), [0, 0, 1, 0], "ICO 文件头魔数正确");
  assert.ok(ico.length > 50_000, "ICO 应含多分辨率图层");
  assert.ok(readUtf8("win/ThinkingDesktopWallpaper/ThinkingDesktopWallpaper.csproj").includes("<ApplicationIcon>app.ico</ApplicationIcon>"));

  const prog = readUtf8("win/ThinkingDesktopWallpaper/Program.cs");
  assertBalancedBraces(prog, "Program.cs");
  const progCodeOnly = prog.replace(/\/\/.*$/gm, "");
  assert.ok(!progCodeOnly.includes("WS_EX_LAYERED"), "WallForm 不得再用与 WebView2 冲突的 WS_EX_LAYERED（仅注释说明不算）");
  assert.ok(!prog.includes("TopMost = true"), "托盘与壁纸均不得 TopMost=true 压在其他应用之上");

  const wallBlock = prog.slice(prog.indexOf("class WallForm : Form"), prog.indexOf("class TrayForm : Form"));
  assert.ok(wallBlock.includes("HTTRANSPARENT"), "壁纸窗口必须返回 HTTRANSPARENT 实现鼠标穿透");
  assert.ok(wallBlock.includes("ShowWithoutActivation => true"), "壁纸窗口不得抢占前台应用焦点");

  assert.ok(prog.includes("GetPhysicalMonitorBounds") && prog.includes("GetMonitorInfo"), "显示器尺寸必须取自 Win32 物理像素");
  assert.ok(prog.includes("SetThreadDpiAwarenessContext"), "SetWindowPos 必须在 PerMonitorV2 上下文执行");
  assert.ok(prog.includes("ClientToScreen"), "WorkerW 子窗口坐标必须换算为 WorkerW 客户区原点偏移");
  assert.ok(prog.includes("bounds.Width, bounds.Height"), "必须传入物理宽高而非 DIP 宽高");
  assert.ok(prog.includes("Icon = Win32.LoadBrandIcon()"), "托盘图标使用品牌图标而非 SystemIcons.Application");
});

test("Windows 控制台与窄屏 CSS：默认 ≥1080 CSS px 三栏尺寸、深色主题锁定、实色背景、紧凑窄屏标签", () => {
  const cs = readUtf8("win/ThinkingDesktopWallpaper/ConsoleForm.cs");
  assertBalancedBraces(cs, "ConsoleForm.cs");
  assert.ok(cs.includes("td-windows-console"), "保留 Windows 壳类名");
  assert.ok(cs.includes("root.setAttribute('data-theme', 'dark')"), "原生 Windows 控制台默认深色 TerraFin 主题");
  assert.ok(cs.includes("new MutationObserver(apply)"), "在首帧前通过 MutationObserver 落属性防浅色闪屏");
  assert.ok(cs.includes("DefaultBackgroundColor = Color.Black"), "WebView2 初始化底色为黑，避免白闪");
  assert.ok(cs.includes("ApplyInitialWindowBounds") && cs.includes("Math.Max(1080,"), "默认初始 CSS 宽度不低于 1080 以走桌面三栏");
  assert.ok(cs.includes("Icon = Win32.LoadBrandIcon()"), "控制台窗口标题栏使用品牌图标");

  const shellCss = readUtf8("web/console/shell.css");
  assert.match(shellCss, /html\.td-windows-console body\s*\{\s*background:\s*var\(--td-surface-canvas\)\s*!important/);
  const narrowBlock = shellCss.slice(shellCss.indexOf("@media (max-width: 960px)"), shellCss.indexOf("@media (max-width: 720px)"));
  assert.match(narrowBlock, /\.tabs\s*\{[^}]*align-items:\s*center/, "窄屏横向标签栏垂直居中不拉伸成大色块");
  assert.match(narrowBlock, /\.sidebar\s*\{[^}]*align-items:\s*center/, "窄屏侧边栏网格子项垂直居中");
  assert.match(narrowBlock, /\.connection-card\s*\{[^}]*align-self:\s*center/, "连接卡片垂直居中");

  const html = readUtf8("web/console.html");
  assert.ok(!html.includes("html.td-windows-console body { background: rgba(0,0,0,.78)"), "移除半透明灰底规则");
});

test("跨平台 build-win 打包：白名单排除私有配置与 dotnet bin/obj，生成可复现且 sha256 自洽的 zip", () => {
  assert.equal(includeInWindowsPackage("config/pricing.json"), false);
  assert.equal(includeInWindowsPackage("config/agents.json"), false);
  assert.equal(includeInWindowsPackage("win/ThinkingDesktopWallpaper/bin/Release/app.dll"), false);
  assert.equal(includeInWindowsPackage("win/ThinkingDesktopWallpaper/obj/project.assets.json"), false);
  assert.equal(includeInWindowsPackage("test/.td-ship-chrome-x/user-data"), false);
  assert.equal(includeInWindowsPackage(".DS_Store"), false);
  assert.equal(includeInWindowsPackage("win/ThinkingDesktopWallpaper/app.ico"), true);
  assert.equal(includeInWindowsPackage("server/index.mjs"), true);

  const tmp = mkdtempSync(join(tmpdir(), "td-win-build-test-"));
  try {
    const distDir = join(tmp, "dist");
    const r1 = buildWindowsPackage({ distDir });
    const r2 = buildWindowsPackage({ distDir });
    assert.equal(r1.sha256, r2.sha256, "相同输入两次构建必须字节级可复现");
    assert.equal(r1.size, r2.size);
    assert.ok(existsSync(r1.outVer) && existsSync(r1.outFixed));
    assert.equal(r1.outVer, r1.outFixed.replace("Thinking-Desktop-win.zip", `Thinking-Desktop-${r1.version}-win.zip`));

    const shaLine = readFileSync(join(distDir, "Thinking-Desktop-win.zip.sha256"), "utf8").trim();
    assert.equal(shaLine, `${r1.sha256}  Thinking-Desktop-win.zip`);

    // 直接解析 ZIP 中央目录校验路径分隔符与根级结构（无需外部 unzip 命令）
    const buf = readFileSync(r1.outFixed);
    assert.equal(buf.readUInt32LE(0), 0x04034b50, "ZIP local file header 魔数正确");
    const eocdOffset = buf.length - 22;
    assert.equal(buf.readUInt32LE(eocdOffset), 0x06054b50, "ZIP EOCD 魔数正确");
    const count = buf.readUInt16LE(eocdOffset + 10);
    const cdOffset = buf.readUInt32LE(eocdOffset + 16);
    const names = [];
    let ptr = cdOffset;
    for (let i = 0; i < count; i++) {
      assert.equal(buf.readUInt32LE(ptr), 0x02014b50, "中央目录项魔数正确");
      const nLen = buf.readUInt16LE(ptr + 28);
      const eLen = buf.readUInt16LE(ptr + 30);
      const cLen = buf.readUInt16LE(ptr + 32);
      names.push(buf.subarray(ptr + 46, ptr + 46 + nLen).toString("utf8"));
      ptr += 46 + nLen + eLen + cLen;
    }
    assert.equal(names.length, count);
    assert.ok(names.every((n) => !n.includes("\\") && !n.startsWith("./")), "ZIP 内路径必须使用正斜杠且无 ./ 前缀");
    assert.ok(names.includes("server/index.mjs") && names.includes("win/ThinkingDesktopWallpaper/app.ico"));
    assert.ok(!names.some((n) => n.includes("/bin/") || n.includes("/obj/") || n.endsWith("pricing.json")));

    // 用真实 stageWindowsPackage 验证对模拟仓库的过滤行为
    const fakeRoot = join(tmp, "fake-root");
    mkdirSync(join(fakeRoot, "config"), { recursive: true });
    mkdirSync(join(fakeRoot, "win/ThinkingDesktopWallpaper/bin"), { recursive: true });
    mkdirSync(join(fakeRoot, "test/.td-junk"), { recursive: true });
    writeFileSync(join(fakeRoot, "package.json"), '{"version":"1.0.0"}');
    writeFileSync(join(fakeRoot, "config/pricing.json"), "{}");
    writeFileSync(join(fakeRoot, "win/ThinkingDesktopWallpaper/bin/locked.exe"), "x");
    writeFileSync(join(fakeRoot, "test/.td-junk/a.json"), "{}");
    const staged = stageWindowsPackage(join(tmp, "stage"), fakeRoot);
    assert.deepEqual(staged, ["package.json"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("windows-ci GitHub Actions 工作流：真实 Windows 编译、双 PS 解析、全量测试、打包、冒烟与产物上传", () => {
  const wfPath = join(ROOT, ".github/workflows/windows-ci.yml");
  assert.ok(existsSync(wfPath), "必须存在 .github/workflows/windows-ci.yml");
  const yml = readFileSync(wfPath, "utf8");
  assert.match(yml, /runs-on:\s*windows-latest/);
  assert.match(yml, /branches:\s*\[main\]/);
  assert.match(yml, /tags:\s*\["v\*"/);
  assert.match(yml, /pull_request:/);
  assert.match(yml, /workflow_dispatch:/);
  assert.ok(yml.includes("actions/setup-node@v4") && yml.includes('node-version: "24"'), "配置 Node 24（与 node:sqlite 匹配）");
  assert.ok(yml.includes("actions/setup-dotnet@v4") && yml.includes("dotnet build") && yml.includes("dotnet publish"));
  assert.ok(yml.includes("shell: powershell") && yml.includes("shell: pwsh"), "同时用 PS 5.1 与 PS 7 解析校验脚本");
  assert.ok(yml.includes("Parser]::ParseFile"), "用 AST Parser 检查 PS 语法而非执行安装");
  assert.ok(yml.includes("npm test") && yml.includes("npm run build:win"));
  assert.ok(yml.includes("Expand-Archive") && yml.includes("scripts/smoke-server.mjs"), "解压 win.zip 并做真实服务冒烟");
  assert.ok(yml.includes("actions/upload-artifact@v4") && yml.includes("if-no-files-found: error"));
  assert.ok(yml.includes("softprops/action-gh-release@v2"), "标签推送时附带预编译宿主到 Release");
  // 防与 release.yml 同名源码包互相覆盖
  assert.ok(yml.includes("ThinkingDesktopWallpaper-prebuilt-win-x64-*.zip"));

  const smokeSrc = readUtf8("scripts/smoke-server.mjs");
  assert.ok(smokeSrc.includes('THINKING_DESKTOP_CONNECTORS: "off"'), "冒烟必须使用 connectors=off 隔离真实连接器");
  assert.ok(smokeSrc.includes("THINKING_DESKTOP_PORT"), "冒烟必须使用随机空闲端口而非占用 7799");

  const pkgJson = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(pkgJson.scripts["build:win"], "node scripts/build-win.mjs", "npm run build:win 直接调跨平台 Node 脚本");
});
