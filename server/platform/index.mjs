/**
 * 平台适配层：收拢 macOS (darwin) 与 Windows (win32) 的系统命令差异。
 */

import { spawn, spawnSync, execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 as pathWin32 } from "node:path";

// Windows PowerShell 5.1 默认按系统代码页（中文系统为 GBK）输出 stdout；强制 UTF-8 避免中文用户名/路径乱码。
export const WIN_PS_UTF8_PREFIX =
  "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;$OutputEncoding=[System.Text.Encoding]::UTF8;";

export const WIN_PS_CMD = WIN_PS_UTF8_PREFIX +
  'Get-Process | ForEach-Object { $p = ""; try { $p = $_.Path } catch {}; if (-not $p) { $p = $_.ProcessName }; $c = if ($null -ne $_.CPU) { [math]::Round($_.CPU, 3) } else { 0 }; "$($_.Id) $c $p" }';

/** 解析 `pid num comm` 格式行（macOS ps 与 Windows Get-Process 共用） */
export function parseProcessLines(stdout) {
  const list = [];
  for (const line of String(stdout || "").split("\n")) {
    const m = line.trim().match(/^(\d+)\s+([\d.]+)\s+(.*)$/);
    if (m) list.push({ pid: Number(m[1]), cpu: Number(m[2]), comm: m[3].trim() });
  }
  return list;
}

/**
 * Windows Get-Process 的 $_.CPU 是进程启动以来的累计 CPU 秒数，不是瞬时 %CPU。
 * 按两次采样的差值 ÷ 墙钟秒数换算成等价于 ps -o pcpu= 的瞬时百分比；首次采样返回 0 避免误报。
 * @param {Array<{pid:number, cpu:number, comm:string}>} rows
 * @param {Map<number, number>} prevCpuByPid
 * @param {number} dtSec
 */
export function computeWindowsCpuDelta(rows, prevCpuByPid, dtSec) {
  const nextMap = new Map();
  const list = [];
  for (const r of rows || []) {
    nextMap.set(r.pid, r.cpu);
    let pct = 0;
    if (dtSec > 0 && prevCpuByPid && prevCpuByPid.has(r.pid)) {
      const delta = r.cpu - prevCpuByPid.get(r.pid);
      if (delta > 0) pct = Math.round((delta / dtSec) * 100 * 10) / 10;
    }
    list.push({ pid: r.pid, cpu: pct, comm: r.comm });
  }
  return { list, nextMap };
}

let winPrev = { at: 0, map: new Map() };

function formatPlatformRows(stdout, plat = process.platform) {
  const raw = parseProcessLines(stdout);
  if (plat !== "win32") return raw;
  const now = Date.now();
  const dtSec = winPrev.at > 0 ? (now - winPrev.at) / 1000 : 0;
  const { list, nextMap } = computeWindowsCpuDelta(raw, winPrev.map, dtSec);
  winPrev = { at: now, map: nextMap };
  return list;
}

/** 异步跨平台进程采样（不阻塞事件循环），返回标准化 [{pid, cpu, comm}] 或 null */
export function sampleProcessListAsync() {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const bin = isWin ? "powershell" : "/bin/ps";
    const args = isWin
      ? ["-NoProfile", "-NonInteractive", "-Command", WIN_PS_CMD]
      : ["-A", "-o", "pid=,pcpu=,comm="];
    try {
      execFile(bin, args, { encoding: "utf8", timeout: 3000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
        if (err) { resolve(null); return; }
        resolve(formatPlatformRows(stdout));
      });
    } catch {
      resolve(null);
    }
  });
}

/** 同步跨平台进程采样（保留兼容），返回 stdout 文本或 null */
export function sampleProcessListRaw() {
  try {
    if (process.platform === "win32") {
      const out = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", WIN_PS_CMD], {
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
      });
      return out && out.status === 0 ? String(out.stdout || "") : null;
    }
    const out = spawnSync("/bin/ps", ["-A", "-o", "pid=,pcpu=,comm="], {
      encoding: "utf8",
      timeout: 3000,
    });
    return out && out.status === 0 ? String(out.stdout || "") : null;
  } catch {
    return null;
  }
}

export { formatPlatformRows };

/** 允许控制台通过系统默认浏览器打开的外链白名单 */
const ALLOWED_EXTERNAL_HOSTS = new Set([
  "software.terrafin.top",
  "space.bilibili.com",
  "github.com",
]);

export function validateExternalOpenUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    if (u.protocol !== "https:") return null;
    if (!ALLOWED_EXTERNAL_HOSTS.has(u.hostname.toLowerCase())) return null;
    if (u.hostname.toLowerCase() === "github.com" && !u.pathname.startsWith("/SimWecan/thinking-desktop")) {
      return null;
    }
    return u.toString();
  } catch {
    return null;
  }
}

/** 通过系统默认浏览器安全打开白名单外链（无 shell 拼接） */
export function openExternalUrl(raw) {
  const safeUrl = validateExternalOpenUrl(raw);
  if (!safeUrl) return { ok: false, error: "disallowed external url" };
  try {
    if (process.platform === "darwin") {
      execFile("/usr/bin/open", [safeUrl], () => {});
    } else if (process.platform === "win32") {
      execFile("cmd.exe", ["/c", "start", "", safeUrl], { windowsHide: true }, () => {});
    } else {
      execFile("xdg-open", [safeUrl], () => {});
    }
    return { ok: true, url: safeUrl };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

/**
 * 判断当前 Windows 进程是否处于 win/server-supervisor.ps1 守护托管下：
 * 优先认 TD_SUPERVISED=1，其次核对 data/supervisor.pid 中的 childPid 是否为当前进程。
 */
export function isWindowsSupervised({
  root = "",
  env = process.env,
  pid = process.pid,
  existsSyncFn = existsSync,
  readFileSyncFn = readFileSync,
} = {}) {
  if (String(env?.TD_SUPERVISED || "") === "1") return true;
  if (!root) return false;
  const pidFile = join(root, "data", "supervisor.pid");
  if (!existsSyncFn(pidFile)) return false;
  try {
    const data = JSON.parse(String(readFileSyncFn(pidFile, "utf8") || "{}"));
    return Number(data?.childPid) === Number(pid) && Number(data?.supervisorPid) > 0;
  } catch {
    return false;
  }
}

/**
 * Windows 重启步骤计划（纯函数，便于离线测试）：
 * - 壁纸宿主直接结束并重启 exe；
 * - Node 服务优先走计划任务；无计划任务时：
 *   - 若由守护脚本托管（supervised=true），延时优雅自退出交由 server-supervisor.ps1 自动拉起；
 *   - 若未受管但存在 win/server-supervisor.ps1，先拉起守护脚本再延时自退出闭环重启。
 */
export function buildWindowsRestartPlan(
  target = "both",
  { root = "", hasScheduledTask = true, supervised = false, supervisorScript = "" } = {},
) {
  const steps = [];
  const exe = root
    ? pathWin32.join(root, "win", "ThinkingDesktopWallpaper", "bin", "Release", "net8.0-windows", "ThinkingDesktopWallpaper.exe")
    : "";
  const addWallpaper = () => {
    steps.push({ kind: "wallpaper-stop", file: "taskkill", args: ["/IM", "ThinkingDesktopWallpaper.exe", "/F"] });
    if (exe) steps.push({ kind: "wallpaper-start", file: exe, args: [], detached: true, cwd: root });
  };
  const addServer = () => {
    if (hasScheduledTask) {
      steps.push({
        kind: "server-restart-delayed",
        file: "cmd.exe",
        args: ["/d", "/c", 'timeout /t 1 /nobreak >nul & schtasks /End /TN "ThinkingDesktopServer" >nul 2>&1 & schtasks /Run /TN "ThinkingDesktopServer" >nul 2>&1'],
        detached: true,
      });
      return;
    }
    if (supervised) {
      steps.push({ kind: "server-self-exit-for-supervisor", delayMs: 800, exitCode: 0 });
      return;
    }
    if (supervisorScript) {
      steps.push({
        kind: "supervisor-bootstrap",
        file: "powershell.exe",
        args: ["-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", supervisorScript, "-Root", root],
        detached: true,
        cwd: root,
      });
      steps.push({ kind: "server-self-exit-for-supervisor", delayMs: 800, exitCode: 0 });
    }
  };
  if (target === "wallpaper") addWallpaper();
  else if (target === "server") addServer();
  else { addWallpaper(); addServer(); }
  return steps;
}

/** 重启后台服务 / 壁纸宿主（macOS 用 launchctl，Windows 支持计划任务与无计划任务守护自愈两种模式） */
export function restartTarget(
  target = "both",
  {
    root = "",
    platform = process.platform,
    env = process.env,
    pid = process.pid,
    spawnSyncFn = spawnSync,
    spawnFn = spawn,
    existsSyncFn = existsSync,
    readFileSyncFn = readFileSync,
    scheduleExit = (delayMs, exitCode) => {
      const timer = setTimeout(() => process.exit(exitCode), delayMs);
      timer.unref?.();
    },
  } = {},
) {
  if (platform === "win32") {
    const needServer = target !== "wallpaper";
    let hasScheduledTask = false;
    let supervised = false;
    let supervisorScript = "";
    let mode = "wallpaper-only";

    if (needServer) {
      const q = spawnSyncFn("schtasks", ["/Query", "/TN", "ThinkingDesktopServer"], { timeout: 3000, stdio: "ignore", windowsHide: true });
      hasScheduledTask = q && q.status === 0;
      if (hasScheduledTask) {
        mode = "scheduled-task";
      } else {
        supervised = isWindowsSupervised({ root, env, pid, existsSyncFn, readFileSyncFn });
        if (supervised) {
          mode = "supervisor-self-exit";
        } else if (root) {
          const candNative = join(root, "win", "server-supervisor.ps1");
          if (existsSyncFn(candNative)) {
            supervisorScript = pathWin32.join(root, "win", "server-supervisor.ps1");
            mode = "supervisor-bootstrap-exit";
          }
        }
        if (!supervised && !supervisorScript) {
          return {
            ok: false,
            target,
            restarting: 0,
            platform: "win32",
            error: "计划任务 ThinkingDesktopServer 未注册且未检测到守护脚本，请先运行 win\\install.ps1",
          };
        }
      }
    }

    const steps = buildWindowsRestartPlan(target, { root, hasScheduledTask, supervised, supervisorScript });
    let restarting = 0;
    let missingWallExe = false;
    for (const s of steps) {
      try {
        if (s.kind === "wallpaper-stop") {
          spawnSyncFn(s.file, s.args, { timeout: 3000, stdio: "ignore", windowsHide: true });
        } else if (s.kind === "wallpaper-start") {
          if (!existsSyncFn(s.file)) { missingWallExe = true; continue; }
          const p = spawnFn(s.file, s.args, { detached: true, stdio: "ignore", windowsHide: true, cwd: s.cwd || undefined });
          p?.unref?.();
          restarting++;
        } else if (s.kind === "server-restart-delayed") {
          const p = spawnFn(s.file, s.args, { detached: true, stdio: "ignore", windowsHide: true });
          p?.unref?.();
          restarting++;
        } else if (s.kind === "supervisor-bootstrap") {
          const p = spawnFn(s.file, s.args, { detached: true, stdio: "ignore", windowsHide: true, cwd: s.cwd || undefined });
          p?.unref?.();
        } else if (s.kind === "server-self-exit-for-supervisor") {
          scheduleExit(s.delayMs, s.exitCode);
          restarting++;
        }
      } catch { /* 单步失败继续处理其余步骤 */ }
    }
    if (target === "wallpaper" && missingWallExe) {
      return { ok: false, target, restarting: 0, platform: "win32", error: "壁纸宿主尚未编译，请先运行 win\\install.ps1" };
    }
    return { ok: true, target, restarting, platform: "win32", mode };
  }
  if (platform !== "darwin") {
    return { ok: true, unsupported: true, target, restarting: 0 };
  }
  const uid = process.getuid();
  const labels = {
    server: [`gui/${uid}/com.simwecan.thinking-desktop`],
    wallpaper: [`gui/${uid}/com.simwecan.thinking-desktop-wallpaper`],
    both: [`gui/${uid}/com.simwecan.thinking-desktop`, `gui/${uid}/com.simwecan.thinking-desktop-wallpaper`],
  }[target] || [];
  for (const label of labels) {
    const p = spawn("bash", ["-c", `sleep 1; launchctl kickstart -k '${label}'`, "_"], {
      detached: true, stdio: "ignore",
    });
    p.unref();
  }
  return { ok: true, target, restarting: labels.length };
}

/** 从共享进程列表中判断原生壁纸宿主进程是否正在运行 */
export function isWallpaperRunningInList(list, plat = process.platform) {
  if (!Array.isArray(list)) return false;
  const re = plat === "win32"
    ? /ThinkingDesktopWallpaper(?:\.exe)?$/i
    : /thinking-desktop-wallpaper$/i;
  return list.some((p) => re.test(String(p?.comm || "").split(/[/\\]/).pop() || ""));
}

export const WIN_HKCU_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
export const WIN_WALLPAPER_RUN_NAME = "ThinkingDesktopWallpaper";
export const WIN_TRAY_RUN_NAME = "ThinkingDesktopTray";

/**
 * Windows 壁纸开关执行计划（纯函数，便于离线测试）：
 * - enabled=false：终止 ThinkingDesktopWallpaper.exe、删除 HKCU\Run 下的 ThinkingDesktopWallpaper 自启项；
 *   保留 ThinkingDesktopTray 自启（若存在纯托盘宿主则同步确保其自启并拉起，防失去托盘入口）。
 * - enabled=true：若壁纸宿主已编译，恢复 HKCU\Run 下的 ThinkingDesktopWallpaper 自启项并启动壁纸宿主。
 */
export function buildWindowsWallpaperTogglePlan(
  enabled,
  { root = "", hasWallExe = true, hasTrayExe = false, hasTrayLauncher = false } = {},
) {
  const on = !!enabled;
  const steps = [];
  const wallExe = root
    ? pathWin32.join(root, "win", "ThinkingDesktopWallpaper", "bin", "Release", "net8.0-windows", "ThinkingDesktopWallpaper.exe")
    : "";
  const trayExe = root
    ? pathWin32.join(root, "win", "ThinkingDesktopWallpaper", "bin", "tray", "Release", "net8.0-windows", "ThinkingDesktopTray.exe")
    : "";
  const trayLauncher = root
    ? pathWin32.join(root, "win", "start-tray-hidden.ps1")
    : "";

  if (!on) {
    steps.push({ kind: "wallpaper-stop", file: "taskkill", args: ["/IM", "ThinkingDesktopWallpaper.exe", "/F"] });
    steps.push({
      kind: "wallpaper-autostart-remove",
      file: "reg",
      args: ["delete", WIN_HKCU_RUN_KEY, "/v", WIN_WALLPAPER_RUN_NAME, "/f"],
    });
    if (hasTrayLauncher && trayLauncher) {
      const trayCmd = `powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${trayLauncher}" -Root "${root}"`;
      steps.push({
        kind: "tray-autostart-ensure",
        file: "reg",
        args: ["add", WIN_HKCU_RUN_KEY, "/v", WIN_TRAY_RUN_NAME, "/t", "REG_SZ", "/d", trayCmd, "/f"],
      });
    } else if (hasTrayExe && trayExe) {
      steps.push({
        kind: "tray-autostart-ensure",
        file: "reg",
        args: ["add", WIN_HKCU_RUN_KEY, "/v", WIN_TRAY_RUN_NAME, "/t", "REG_SZ", "/d", `"${trayExe}" --tray`, "/f"],
      });
    }
    if (hasTrayExe && trayExe) {
      steps.push({ kind: "tray-start", file: trayExe, args: ["--tray"], detached: true, cwd: root });
    }
    return steps;
  }

  if (hasWallExe && wallExe) {
    steps.push({
      kind: "wallpaper-autostart-restore",
      file: "reg",
      args: ["add", WIN_HKCU_RUN_KEY, "/v", WIN_WALLPAPER_RUN_NAME, "/t", "REG_SZ", "/d", `"${wallExe}"`, "/f"],
    });
    steps.push({ kind: "wallpaper-start", file: wallExe, args: [], detached: true, cwd: root });
  }
  return steps;
}

/**
 * 真正启动 / 停止原生壁纸宿主进程（释放 WKWebView/WebView2 GPU 与常驻内存）：
 * - macOS：通过 launchctl disable + bootout 停掉 KeepAlive 守护并退出 App，防止 10s 自动拉起及重启恢复；
 *          开启时 enable + bootstrap/kickstart（或回退 open -a）。
 * - Windows：关闭时 taskkill 结束 ThinkingDesktopWallpaper.exe 并清理壁纸自启项，保留 ThinkingDesktopTray 自启；
 *            开启时恢复壁纸自启项并启动已编译宿主。
 */
export function setWallpaperRunning(
  enabled,
  {
    root = "",
    platform = process.platform,
    spawnSyncFn = spawnSync,
    spawnFn = spawn,
    existsSyncFn = existsSync,
  } = {},
) {
  const on = !!enabled;
  if (platform === "darwin") {
    const uid = process.getuid();
    const domain = `gui/${uid}`;
    const label = "com.simwecan.thinking-desktop-wallpaper";
    const service = `${domain}/${label}`;
    const plist = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
    const appPath = root ? join(root, "Thinking Desktop Wallpaper.app") : "";

    if (!on) {
      try { spawnSyncFn("/bin/launchctl", ["disable", service], { timeout: 3000, stdio: "ignore" }); } catch {}
      try { spawnSyncFn("/bin/launchctl", ["bootout", service], { timeout: 3000, stdio: "ignore" }); } catch {}
      // 兜底：若用户曾手动双击 .app 启动（不在 launchd 托管内），一并优雅退出释放 GPU 与内存
      try { spawnSyncFn("/usr/bin/pkill", ["-TERM", "-f", "thinking-desktop-wallpaper"], { timeout: 2000, stdio: "ignore" }); } catch {}
      return { ok: true, enabled: false, action: "stopped", platform: "darwin" };
    }

    try { spawnSyncFn("/bin/launchctl", ["enable", service], { timeout: 3000, stdio: "ignore" }); } catch {}
    if (existsSyncFn(plist)) {
      const boot = spawnSyncFn("/bin/launchctl", ["bootstrap", domain, plist], { timeout: 3000, stdio: "ignore" });
      if (boot.status !== 0) {
        try { spawnSyncFn("/bin/launchctl", ["kickstart", "-k", service], { timeout: 3000, stdio: "ignore" }); } catch {}
      }
      return { ok: true, enabled: true, action: "started-launchd", platform: "darwin" };
    }
    if (appPath && existsSyncFn(appPath)) {
      try {
        const p = spawnFn("/usr/bin/open", ["-a", appPath], { detached: true, stdio: "ignore" });
        p?.unref?.();
      } catch {}
      return { ok: true, enabled: true, action: "started-app", platform: "darwin" };
    }
    return { ok: true, enabled: true, action: "enabled-no-host", platform: "darwin" };
  }

  if (platform === "win32") {
    const wallNative = root ? join(root, "win", "ThinkingDesktopWallpaper", "bin", "Release", "net8.0-windows", "ThinkingDesktopWallpaper.exe") : "";
    const trayNative = root ? join(root, "win", "ThinkingDesktopWallpaper", "bin", "tray", "Release", "net8.0-windows", "ThinkingDesktopTray.exe") : "";
    const trayLauncherNative = root ? join(root, "win", "start-tray-hidden.ps1") : "";

    const hasWallExe = !!(wallNative && existsSyncFn(wallNative));
    const hasTrayExe = !!(trayNative && existsSyncFn(trayNative));
    const hasTrayLauncher = !!(trayLauncherNative && existsSyncFn(trayLauncherNative));

    const steps = buildWindowsWallpaperTogglePlan(on, { root, hasWallExe, hasTrayExe, hasTrayLauncher });
    let startedWall = false;
    for (const s of steps) {
      try {
        if (
          s.kind === "wallpaper-stop" ||
          s.kind === "wallpaper-autostart-remove" ||
          s.kind === "wallpaper-autostart-restore" ||
          s.kind === "tray-autostart-ensure"
        ) {
          spawnSyncFn(s.file, s.args, { timeout: 3000, stdio: "ignore", windowsHide: true });
        } else if (s.kind === "wallpaper-start" || s.kind === "tray-start") {
          const p = spawnFn(s.file, s.args, { detached: true, stdio: "ignore", windowsHide: true, cwd: s.cwd || undefined });
          p?.unref?.();
          if (s.kind === "wallpaper-start") startedWall = true;
        }
      } catch { /* 单步失败继续处理其余步骤 */ }
    }

    if (!on) {
      return {
        ok: true,
        enabled: false,
        action: "stopped",
        platform: "win32",
        autostart: "wallpaper-removed-tray-kept",
      };
    }
    if (startedWall) {
      return {
        ok: true,
        enabled: true,
        action: "started-exe",
        platform: "win32",
        autostart: "wallpaper-restored",
      };
    }
    return {
      ok: true,
      enabled: true,
      action: "enabled-no-host",
      platform: "win32",
      autostart: "skipped-no-host",
    };
  }

  return { ok: true, enabled: on, action: "config-only", platform };
}
