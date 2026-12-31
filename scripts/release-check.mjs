#!/usr/bin/env node
/**
 * 发版前验收：npm run release:check
 *
 * 依次执行固定验收流程，全部通过才允许发版：
 *   1. 单元测试（npm test：connector / 事件映射 / 活动度 / UI 逻辑 / Windows 运维闭环）
 *   2. 跨平台 Windows 打包与 SHA-256 一致性校验（在临时目录执行，不污染 dist/）
 *   3. 隔离服务冒烟测试（scripts/smoke-server.mjs：随机端口 + 连接器关闭，校验 /health、/console、/stats/pricing）
 *   4. 运维自检 CLI 校验（scripts/doctor.mjs --no-probe --json：校验运行时能力与报告契约）
 *   5. 端到端场景测试（scripts/e2e-test.mjs：macOS 本机已注册 LaunchAgent 时执行，三层隔离；非 macOS/CI 或传 --skip-e2e 时跳过）
 *   6. 工作区检查（未提交改动提醒，不阻断——有时是有意留着的）
 *
 * 可选参数：
 *   --skip-unit   跳过单元测试（便于单元测试已单独跑过时复验其余门禁）
 *   --skip-e2e    跳过 macOS 桌面 LaunchAgent 全栈 E2E（或设置 TD_RELEASE_SKIP_E2E=1）
 *   --with-e2e    强制启用 macOS 桌面 LaunchAgent 全栈 E2E（即使位于隔离工作树中；或设置 TD_RELEASE_WITH_E2E=1）
 *
 * 退出码 0 = 可以发版；非 0 = 有环节失败，逐项修完再跑。
 */

import { spawnSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildWindowsPackage, stageWindowsPackage } from "./build-win.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const REQUIRED_WIN_ZIP_ENTRIES = [
  "package.json",
  "AI_SETUP.md",
  "RELEASE.md",
  "server/index.mjs",
  "scripts/doctor.mjs",
  "scripts/install-online.ps1",
  "win/install.ps1",
  "win/server-supervisor.ps1",
  "win/server-main.mjs",
  "win/start-tray-hidden.ps1",
  "win/ThinkingDesktopWallpaper/Program.cs",
  "win/ThinkingDesktopWallpaper/ThinkingDesktopWallpaper.csproj",
  "win/ThinkingDesktopWallpaper/ThinkingDesktopTray.csproj",
];

const FORBIDDEN_WIN_ZIP_BASENAMES = new Set([
  "agents.json",
  "ui.json",
  "icons.json",
  "pricing.json",
]);

/** 从标准 ZIP 中央目录解析全部条目相对路径 */
export function listZipEntries(zipBuf) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error("ZIP 缓冲区无效或过短");
  }
  if (zipBuf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error("ZIP local header 魔数异常");
  }
  const eocdOffset = zipBuf.length - 22;
  if (zipBuf.readUInt32LE(eocdOffset) !== 0x06054b50) {
    throw new Error("ZIP EOCD 魔数异常");
  }
  const count = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const names = [];
  let ptr = cdOffset;
  for (let i = 0; i < count; i++) {
    if (zipBuf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error(`ZIP 中央目录项 #${i} 魔数异常`);
    }
    const nLen = zipBuf.readUInt16LE(ptr + 28);
    const eLen = zipBuf.readUInt16LE(ptr + 30);
    const cLen = zipBuf.readUInt16LE(ptr + 32);
    names.push(zipBuf.subarray(ptr + 46, ptr + 46 + nLen).toString("utf8"));
    ptr += 46 + nLen + eLen + cLen;
  }
  return names;
}

/** 在隔离临时目录构建两次 Windows 源码包并验证字节确定性、SHA-256 与白名单契约 */
export function verifyWindowsPackage(rootDir = ROOT) {
  const tmp = mkdtempSync(join(tmpdir(), "td-release-winpkg-"));
  try {
    const dist1 = join(tmp, "dist1");
    const dist2 = join(tmp, "dist2");
    const r1 = buildWindowsPackage({ rootDir, distDir: dist1 });
    const r2 = buildWindowsPackage({ rootDir, distDir: dist2 });

    const zip1 = readFileSync(r1.outFixed);
    const zip1Ver = readFileSync(r1.outVer);
    const zip2 = readFileSync(r2.outFixed);

    if (Buffer.compare(zip1, zip1Ver) !== 0) {
      throw new Error("版本命名 zip 与固定名 Thinking-Desktop-win.zip 字节不一致");
    }
    if (Buffer.compare(zip1, zip2) !== 0) {
      throw new Error("两次独立构建的 Windows 源码包未做到字节级确定性一致");
    }

    const actualSha = createHash("sha256").update(zip1).digest("hex");
    const shaFile = readFileSync(join(dist1, "Thinking-Desktop-win.zip.sha256"), "utf8").trim();
    const expectedLine = `${actualSha}  Thinking-Desktop-win.zip`;
    if (shaFile !== expectedLine) {
      throw new Error(`sha256 文件不自洽：期望 ${expectedLine}，实际 ${shaFile}`);
    }

    const entries = listZipEntries(zip1);
    const entrySet = new Set(entries);
    const missing = REQUIRED_WIN_ZIP_ENTRIES.filter((rel) => !entrySet.has(rel));
    if (missing.length > 0) {
      throw new Error(`Windows 安装包缺少关键文件：${missing.join(", ")}`);
    }

    const leaked = entries.filter((rel) => {
      const base = rel.split("/").pop();
      if (FORBIDDEN_WIN_ZIP_BASENAMES.has(base)) return true;
      if (/^win\/ThinkingDesktopWallpaper\/(bin|obj)(\/|$)/.test(rel)) return true;
      if (rel.startsWith("test/.td-")) return true;
      return false;
    });
    if (leaked.length > 0) {
      throw new Error(`Windows 安装包泄漏了禁止打包的文件：${leaked.slice(0, 5).join(", ")}`);
    }

    return {
      version: r1.version,
      fileCount: r1.fileCount,
      size: r1.size,
      sha256: actualSha,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** 判定目录是否为隔离 linked worktree 或临时合并验证目录（避免在自动化复验中重启本机 LaunchAgent 并触发超时） */
export function isIsolatedWorktree(rootDir = ROOT) {
  const norm = resolve(rootDir).replace(/\\/g, "/");
  const tmpNorm = resolve(tmpdir()).replace(/\\/g, "/");
  if (norm.startsWith(tmpNorm + "/") || norm.includes("/.td-worktrees/") || norm.includes("/ps-merge-")) {
    return true;
  }
  const dotGit = join(rootDir, ".git");
  try {
    if (existsSync(dotGit) && statSync(dotGit).isFile()) return true;
  } catch {}
  return false;
}

/** 判定当前环境是否具备执行 macOS LaunchAgent 桌面端 E2E 的条件 */
export function shouldRunDesktopE2E({
  platform = process.platform,
  env = process.env,
  argv = process.argv.slice(2),
  rootDir = ROOT,
  isolatedWorktree = null,
  checkLaunchd = null,
} = {}) {
  if (argv.includes("--skip-e2e") || env.TD_RELEASE_SKIP_E2E === "1") {
    return { run: false, reason: "已按 --skip-e2e / TD_RELEASE_SKIP_E2E=1 跳过" };
  }
  if (platform !== "darwin") {
    return { run: false, reason: `当前平台 ${platform} 非 macOS，跳过 launchd 桌面端 E2E` };
  }
  if (env.CI === "true" || env.CI === "1") {
    return { run: false, reason: "CI 无桌面会话，跳过 launchd 桌面端 E2E" };
  }
  const forceE2E = argv.includes("--with-e2e") || env.TD_RELEASE_WITH_E2E === "1";
  const isWorktree = typeof isolatedWorktree === "boolean" ? isolatedWorktree : isIsolatedWorktree(rootDir);
  if (isWorktree && !forceE2E) {
    return {
      run: false,
      reason: "当前处于隔离工作树/临时合并验证目录，跳过扰动本机 LaunchAgent 的桌面端 E2E（主仓库发版或传 --with-e2e 时执行）",
    };
  }
  const hasLaunchd = typeof checkLaunchd === "function"
    ? checkLaunchd()
    : (() => {
        const uid = typeof process.getuid === "function" ? process.getuid() : 0;
        const r = spawnSync("launchctl", ["print", `gui/${uid}/com.simwecan.thinking-desktop`], {
          stdio: "ignore",
        });
        return r.status === 0;
      })();
  if (!hasLaunchd) {
    return { run: false, reason: "本机未注册 com.simwecan.thinking-desktop LaunchAgent，跳过桌面端 E2E" };
  }
  return { run: true, reason: "" };
}

function main() {
  const argv = process.argv.slice(2);
  const skipUnit = argv.includes("--skip-unit");
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const steps = [];

  function runCmd(title, cmd, args, opts = {}) {
    console.log(`\n■ ${title}`);
    console.log(`  $ ${cmd} ${args.join(" ")}`);
    const t0 = Date.now();
    const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", ...opts });
    const out = (r.stdout || "") + (r.stderr || "");
    const tail = out.trim().split("\n").slice(-6).map((l) => "  " + l).join("\n");
    if (tail) console.log(tail);
    const ok = r.status === 0;
    const sec = Math.round((Date.now() - t0) / 1000);
    steps.push({ title, ok, skipped: false, sec });
    console.log(`  ${ok ? "✓ 通过" : "✗ 失败"}（${sec}s）`);
    return ok;
  }

  function runFn(title, fn) {
    console.log(`\n■ ${title}`);
    const t0 = Date.now();
    try {
      const summary = fn();
      const sec = Math.round((Date.now() - t0) / 1000);
      if (summary) console.log(`  ${summary}`);
      steps.push({ title, ok: true, skipped: false, sec });
      console.log(`  ✓ 通过（${sec}s）`);
      return true;
    } catch (err) {
      const sec = Math.round((Date.now() - t0) / 1000);
      console.log(`  ${err instanceof Error ? err.message : String(err)}`);
      steps.push({ title, ok: false, skipped: false, sec });
      console.log(`  ✗ 失败（${sec}s）`);
      return false;
    }
  }

  console.log("Thinking Desktop · 发版验收");
  try {
    const v = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
    console.log(`版本 ${v} · 平台 ${process.platform} · Node ${process.version}`);
  } catch {}

  // 1. 全量单元测试
  if (skipUnit) {
    console.log("\n■ 单元测试\n  ⤫ 已按 --skip-unit 跳过");
    steps.push({ title: "单元测试", ok: true, skipped: true, sec: 0 });
  } else {
    runCmd("单元测试", npmBin, ["test"]);
  }

  // 2. 跨平台 Windows 打包与 SHA-256 确定性校验（在临时目录执行，不污染 dist/）
  runFn("跨平台 Windows 打包与校验一致性", () => {
    const r = verifyWindowsPackage(ROOT);
    return `v${r.version} · ${r.fileCount} 个文件 · ${r.size} 字节 · sha256=${r.sha256.slice(0, 16)}…（双次构建字节一致，无私有配置泄漏）`;
  });

  // 3. 隔离服务冒烟测试（按打包白名单组装到临时目录，随机端口、停用真实连接器，零污染工作区）
  runFn("隔离服务冒烟测试（打包布局）", () => {
    const stage = mkdtempSync(join(tmpdir(), "td-release-smoke-"));
    try {
      stageWindowsPackage(stage, ROOT);
      const r = spawnSync(process.execPath, ["scripts/smoke-server.mjs", stage], {
        cwd: ROOT,
        encoding: "utf8",
      });
      const out = ((r.stdout || "") + (r.stderr || "")).trim();
      if (r.status !== 0) {
        throw new Error(out || `smoke-server.mjs 非零退出 (${r.status})`);
      }
      return out.split("\n").slice(-2).join(" | ");
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  });

  // 4. 运维自检 CLI 校验（校验 Node >= 22.5、node:sqlite、zstd 与 JSON 契约）
  runFn("运维自检 CLI 校验", () => {
    const r = spawnSync(process.execPath, ["scripts/doctor.mjs", "--root", ROOT, "--no-probe", "--json"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    if (r.status !== 0) {
      throw new Error(`doctor.mjs 非零退出 (${r.status}): ${(r.stderr || r.stdout || "").trim()}`);
    }
    const report = JSON.parse(r.stdout);
    const caps = (report.checks || []).find((c) => c.id === "runtime-capabilities");
    if (!caps || caps.status !== "ok") {
      throw new Error(`运行时能力检查未通过：${caps ? caps.detail : "missing runtime-capabilities"}`);
    }
    return caps.detail;
  });

  // 5. macOS 桌面端全栈 E2E（非 macOS / CI / 无 LaunchAgent 时显式跳过）
  const e2eGate = shouldRunDesktopE2E({ argv });
  if (e2eGate.run) {
    runCmd("端到端场景测试", process.execPath, ["scripts/e2e-test.mjs"], { env: { ...process.env } });
  } else {
    console.log(`\n■ 端到端场景测试\n  ⤫ 跳过（${e2eGate.reason}）`);
    steps.push({ title: "端到端场景测试", ok: true, skipped: true, sec: 0 });
  }

  // 6. 工作区状态提醒（不阻断：有时未提交改动是有意的）
  let dirty = [];
  try {
    const st = execSync("git status --porcelain", { cwd: ROOT, encoding: "utf8" }).trim();
    dirty = st ? st.split("\n") : [];
  } catch {}
  console.log(`\n■ 工作区${dirty.length ? `（${dirty.length} 个未提交改动，确认是否有意）` : "干净"}`);

  console.log("\n=== 验收结论 ===");
  for (const s of steps) {
    const mark = s.skipped ? "⤫" : s.ok ? "✓" : "✗";
    const suffix = s.skipped ? "（跳过）" : `（${s.sec}s）`;
    console.log(`  ${mark} ${s.title}${suffix}`);
  }
  const pass = steps.every((s) => s.ok);
  console.log(pass
    ? "\n全部通过，可以发版：提交 → 打 tag（git tag v<版本> && git push --tags）→ GitHub Release"
    : "\n存在失败项，修完重跑 npm run release:check 再发版。");
  process.exit(pass ? 0 : 1);
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) main();
