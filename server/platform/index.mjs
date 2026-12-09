/**
 * 平台适配层：收拢 macOS (darwin) 与 Windows (win32) 的系统命令差异。
 */

import { spawn, spawnSync, execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const WIN_PS_CMD =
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
      execFile(bin, args, { encoding: "utf8", timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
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

/** 重启后台服务 / 壁纸宿主 */
export function restartTarget(target = "both") {
  if (process.platform !== "darwin") {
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

/**
 * 真正启动 / 停止原生壁纸宿主进程（释放 WKWebView/WebView2 GPU 与常驻内存）：
 * - macOS：通过 launchctl disable + bootout 停掉 KeepAlive 守护并退出 App，防止 10s 自动拉起及重启恢复；
 *          开启时 enable + bootstrap/kickstart（或回退 open -a）。
 * - Windows：关闭时 taskkill 结束 ThinkingDesktopWallpaper.exe；开启时尝试启动已编译宿主。
 */
export function setWallpaperRunning(enabled, { root = "" } = {}) {
  const on = !!enabled;
  if (process.platform === "darwin") {
    const uid = process.getuid();
    const domain = `gui/${uid}`;
    const label = "com.simwecan.thinking-desktop-wallpaper";
    const service = `${domain}/${label}`;
    const plist = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
    const appPath = root ? join(root, "Thinking Desktop Wallpaper.app") : "";

    if (!on) {
      try { spawnSync("/bin/launchctl", ["disable", service], { timeout: 3000, stdio: "ignore" }); } catch {}
      try { spawnSync("/bin/launchctl", ["bootout", service], { timeout: 3000, stdio: "ignore" }); } catch {}
      // 兜底：若用户曾手动双击 .app 启动（不在 launchd 托管内），一并优雅退出释放 GPU 与内存
      try { spawnSync("/usr/bin/pkill", ["-TERM", "-f", "thinking-desktop-wallpaper"], { timeout: 2000, stdio: "ignore" }); } catch {}
      return { ok: true, enabled: false, action: "stopped", platform: "darwin" };
    }

    try { spawnSync("/bin/launchctl", ["enable", service], { timeout: 3000, stdio: "ignore" }); } catch {}
    if (existsSync(plist)) {
      const boot = spawnSync("/bin/launchctl", ["bootstrap", domain, plist], { timeout: 3000, stdio: "ignore" });
      if (boot.status !== 0) {
        try { spawnSync("/bin/launchctl", ["kickstart", "-k", service], { timeout: 3000, stdio: "ignore" }); } catch {}
      }
      return { ok: true, enabled: true, action: "started-launchd", platform: "darwin" };
    }
    if (appPath && existsSync(appPath)) {
      try {
        const p = spawn("/usr/bin/open", ["-a", appPath], { detached: true, stdio: "ignore" });
        p.unref();
      } catch {}
      return { ok: true, enabled: true, action: "started-app", platform: "darwin" };
    }
    return { ok: true, enabled: true, action: "enabled-no-host", platform: "darwin" };
  }

  if (process.platform === "win32") {
    if (!on) {
      try { spawnSync("taskkill", ["/IM", "ThinkingDesktopWallpaper.exe", "/F"], { timeout: 3000, stdio: "ignore", windowsHide: true }); } catch {}
      return { ok: true, enabled: false, action: "stopped", platform: "win32" };
    }
    const exe = root ? join(root, "win", "ThinkingDesktopWallpaper", "bin", "Release", "net8.0-windows", "ThinkingDesktopWallpaper.exe") : "";
    if (exe && existsSync(exe)) {
      try {
        const p = spawn(exe, [], { detached: true, stdio: "ignore", windowsHide: true });
        p.unref();
      } catch {}
      return { ok: true, enabled: true, action: "started-exe", platform: "win32" };
    }
    return { ok: true, enabled: true, action: "enabled-no-host", platform: "win32" };
  }

  return { ok: true, enabled: on, action: "config-only", platform: process.platform };
}
