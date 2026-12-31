/**
 * TD-WIN9 回归测试：
 * - scripts/build-win.sh：支持 --prebuilt-dir 将预编译双宿主（ThinkingDesktopWallpaper.exe + ThinkingDesktopTray.exe）打入 Thinking-Desktop-win.zip 的 win/prebuilt/，同时保留完整 C# 源码审计且输出确定性 zip 与自洽 sha256
 * - .github/workflows/windows-ci.yml & release.yml：Windows CI 预编译并发布双宿主、全量校验 4 个 PS 脚本、冒烟校验包内双宿主+源码、防 macOS release.yml 覆盖预编译 win.zip
 * - win/install.ps1 & scripts/install-online.ps1：检测到有效预编译宿主（PE MZ 头 + 尺寸校验）时跳过 .NET 8 SDK 安装与 dotnet build
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const readUtf8 = (rel) => readFileSync(join(ROOT, rel), "utf8");

function listZipEntries(zipBuf) {
  assert.equal(zipBuf.readUInt32LE(0), 0x04034b50, "ZIP local header 魔数正确");
  const eocdOffset = zipBuf.length - 22;
  assert.equal(zipBuf.readUInt32LE(eocdOffset), 0x06054b50, "ZIP EOCD 魔数正确");
  const count = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const names = [];
  let ptr = cdOffset;
  for (let i = 0; i < count; i++) {
    assert.equal(zipBuf.readUInt32LE(ptr), 0x02014b50, "中央目录项魔数正确");
    const nLen = zipBuf.readUInt16LE(ptr + 28);
    const eLen = zipBuf.readUInt16LE(ptr + 30);
    const cLen = zipBuf.readUInt16LE(ptr + 32);
    names.push(zipBuf.subarray(ptr + 46, ptr + 46 + nLen).toString("utf8"));
    ptr += 46 + nLen + eLen + cLen;
  }
  return names;
}

test("scripts/build-win.sh：支持 --prebuilt-dir 将双宿主入包、保留 C# 源码审计且产物字节级确定性", (t) => {
  const syntax = spawnSync("bash", ["-n", join(ROOT, "scripts/build-win.sh")], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);

  const tmp = mkdtempSync(join(tmpdir(), "td-win9-prebuilt-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const prebuiltDir = join(tmp, "native-host");
  const dist1 = join(tmp, "dist1");
  const dist2 = join(tmp, "dist2");
  mkdirSync(prebuiltDir, { recursive: true });

  // 构造带合法 PE MZ 头的模拟双宿主与共享运行时 DLL，外加应被过滤的 .pdb
  const fakePe = Buffer.concat([Buffer.from([0x4d, 0x5a]), Buffer.alloc(8192, 0x90)]);
  writeFileSync(join(prebuiltDir, "ThinkingDesktopWallpaper.exe"), fakePe);
  writeFileSync(join(prebuiltDir, "ThinkingDesktopTray.exe"), fakePe);
  writeFileSync(join(prebuiltDir, "WebView2Loader.dll"), Buffer.from("dll-bytes"));
  writeFileSync(join(prebuiltDir, "ThinkingDesktopWallpaper.pdb"), Buffer.from("debug-symbols"));

  const runBuild = (distDir) =>
    spawnSync("bash", [join(ROOT, "scripts/build-win.sh"), "--prebuilt-dir", prebuiltDir], {
      cwd: ROOT,
      env: { ...process.env, TD_DIST_DIR: distDir },
      encoding: "utf8",
    });

  const r1 = runBuild(dist1);
  assert.equal(r1.status, 0, `${r1.stdout}\n${r1.stderr}`);
  const r2 = runBuild(dist2);
  assert.equal(r2.status, 0, `${r2.stdout}\n${r2.stderr}`);

  const zip1 = readFileSync(join(dist1, "Thinking-Desktop-win.zip"));
  const zip2 = readFileSync(join(dist2, "Thinking-Desktop-win.zip"));
  assert.equal(Buffer.compare(zip1, zip2), 0, "相同预编译输入两次打包必须字节级一致");

  const shaExpected = createHash("sha256").update(zip1).digest("hex");
  const shaLine = readFileSync(join(dist1, "Thinking-Desktop-win.zip.sha256"), "utf8").trim();
  assert.equal(shaLine, `${shaExpected}  Thinking-Desktop-win.zip`);

  const entries = listZipEntries(zip1);
  // 预编译双宿主 + 清单 + 运行时入包，排除 .pdb
  assert.ok(entries.includes("win/prebuilt/ThinkingDesktopWallpaper.exe"), "包内含预编译壁纸宿主");
  assert.ok(entries.includes("win/prebuilt/ThinkingDesktopTray.exe"), "包内含预编译纯托盘宿主");
  assert.ok(entries.includes("win/prebuilt/WebView2Loader.dll"), "包内含共享运行时 DLL");
  assert.ok(entries.includes("win/prebuilt/prebuilt-manifest.json"), "包内含预编译清单");
  assert.ok(!entries.some((n) => n.endsWith(".pdb")), "不应将 .pdb 调试符号打入发布包");
  // 保留 C# 源码以供审计
  assert.ok(entries.includes("win/ThinkingDesktopWallpaper/Program.cs"), "必须保留 C# 源码审计文件");
  assert.ok(entries.includes("win/ThinkingDesktopWallpaper/ThinkingDesktopWallpaper.csproj"));
  assert.ok(entries.includes("win/ThinkingDesktopWallpaper/ThinkingDesktopTray.csproj"));
  // 不污染仓库工作区
  assert.equal(existsSync(join(ROOT, "win/prebuilt")), false, "构建过程不得在仓库目录遗留 win/prebuilt");

  // 缺宿主时快速失败
  const partialDir = join(tmp, "partial-host");
  mkdirSync(partialDir, { recursive: true });
  writeFileSync(join(partialDir, "ThinkingDesktopWallpaper.exe"), fakePe);
  const bad = spawnSync("bash", [join(ROOT, "scripts/build-win.sh"), "--prebuilt-dir", partialDir], {
    cwd: ROOT,
    env: { ...process.env, TD_DIST_DIR: join(tmp, "dist-bad") },
    encoding: "utf8",
  });
  assert.notEqual(bad.status, 0, "缺少 ThinkingDesktopTray.exe 时必须中止构建");
});

test("windows-ci.yml & release.yml：预编译双宿主入包、校验 4 个 PS 脚本并避免 macOS 覆盖预编译 win.zip", () => {
  const winCi = readUtf8(".github/workflows/windows-ci.yml");
  assert.ok(winCi.includes("dotnet build win/ThinkingDesktopWallpaper/ThinkingDesktopWallpaper.csproj -c Release"));
  assert.ok(winCi.includes("dotnet build win/ThinkingDesktopWallpaper/ThinkingDesktopTray.csproj -c Release"));
  assert.ok(winCi.includes("dotnet publish win/ThinkingDesktopWallpaper/ThinkingDesktopWallpaper.csproj -c Release -r win-x64 --self-contained true -o dist/native-host"));
  assert.ok(winCi.includes("dotnet publish win/ThinkingDesktopWallpaper/ThinkingDesktopTray.csproj -c Release -r win-x64 --self-contained true -o dist/native-host"));
  assert.ok(winCi.includes("bash scripts/build-win.sh --prebuilt-dir dist/native-host"), "CI 将预编译双宿主随包打入 Thinking-Desktop-win.zip");
  assert.ok(winCi.includes("win/server-supervisor.ps1") && winCi.includes("win/start-tray-hidden.ps1"),
    "CI 须同时用 PS 5.1 与 PS 7 语法解析新增守护与托盘脚本");
  assert.ok(winCi.includes("win\\prebuilt\\ThinkingDesktopWallpaper.exe") && winCi.includes("win\\prebuilt\\ThinkingDesktopTray.exe"),
    "冒烟校验须验证 win.zip 解压后包含双宿主预编译二进制");
  assert.ok(winCi.includes("dist/Thinking-Desktop-win.zip") && winCi.includes("dist/Thinking-Desktop-win.zip.sha256"),
    "标签发布由 windows-ci 上传含预编译双宿主的 win.zip 与 sha256");

  const relYml = readUtf8(".github/workflows/release.yml");
  assert.ok(!relYml.includes("dist/Thinking-Desktop-win.zip"),
    "macOS release.yml 不得再上传无预编译宿主的 Thinking-Desktop-win.zip 覆盖 windows-ci 产物");
});

test("win/install.ps1 & scripts/install-online.ps1：检测到有效预编译双宿主时跳过 .NET 8 SDK 安装与 dotnet build", () => {
  const winInstall = readUtf8("win/install.ps1");
  assert.ok(winInstall.includes("function Test-ValidPrebuiltExe"), "win/install.ps1 须校验预编译 exe 的 PE 头部与最小尺寸");
  assert.ok(winInstall.includes("0x4D") && winInstall.includes("0x5A"), "校验 PE MZ 魔数防止截断/坏文件误跳过编译");
  assert.ok(winInstall.includes("Sync-PrebuiltHost"), "将 win\\prebuilt 同步到标准宿主运行目录");
  assert.ok(winInstall.includes('Join-Path $PSScriptRoot "prebuilt"'), "探测 win\\prebuilt 预编译目录");
  assert.ok(winInstall.includes("跳过 dotnet build"), "命中预编译宿主时跳过 dotnet build");
  assert.ok(winInstall.includes('$env:TD_FORCE_BUILD -eq "1"'), "支持 TD_FORCE_BUILD=1 强制走源码编译");

  const onlineInstall = readUtf8("scripts/install-online.ps1");
  assert.ok(onlineInstall.includes("function Test-PrebuiltHostsReady"), "install-online.ps1 须探测解压包内的预编译宿主");
  assert.ok(onlineInstall.includes("function Ensure-Dotnet8Sdk"), "按需延迟检查与安装 .NET 8 SDK");

  const idxExpand = onlineInstall.indexOf("Expand-Archive");
  const idxPrebuiltCheck = onlineInstall.indexOf("if (Test-PrebuiltHostsReady");
  const idxEnsureSdkCall = onlineInstall.indexOf("Ensure-Dotnet8Sdk", idxPrebuiltCheck);
  const idxWinInstallCall = onlineInstall.indexOf("-File $installer -Mode $InstallMode");
  assert.ok(idxExpand > 0 && idxExpand < idxPrebuiltCheck, "须在解压安装包之后再检测预编译宿主");
  assert.ok(idxPrebuiltCheck < idxEnsureSdkCall && idxEnsureSdkCall < idxWinInstallCall,
    "仅在未命中有效预编译宿主时才调用 Ensure-Dotnet8Sdk，命中时直接免 SDK 跳过");
});
