/**
 * server/update.mjs — 对接 https://software.terrafin.top/thinkingwallpaperdownload.html
 * 的版本检查、SHA-256 强校验下载与系统安装器唤起。
 *
 * 纪律（来自 desktop-software-dev）：
 * 1. 仅允许访问 https://software.terrafin.top 白名单域，不跟随任意外域重定向；
 * 2. 桌面端远程请求优先走遵循系统代理的平台网络栈（macOS curl + scutil 代理 / Windows PowerShell）；
 * 3. 下载后必须校验 SHA-256（与远端清单或 SHA256SUMS.txt 比对），不匹配立即删除，绝不启动未校验安装器。
 */

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

export const ALLOWED_ORIGIN = "https://software.terrafin.top";
export const DOWNLOAD_PAGE_URL = `${ALLOWED_ORIGIN}/thinkingwallpaperdownload.html`;
export const MANIFEST_URL = `${ALLOWED_ORIGIN}/downloads/thinking-version.json`;
export const CHECKSUMS_URL = `${ALLOWED_ORIGIN}/downloads/SHA256SUMS.txt`;

/** 仅允许白名单下载站 HTTPS 地址 */
export function validateAllowedUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    if (u.protocol !== "https:" || u.origin !== ALLOWED_ORIGIN) return null;
    return u.toString();
  } catch {
    return null;
  }
}

const VERSION_RE = /^v?(?:\d{6}(?:\.\d+)?|\d+\.\d+\.\d+)$/i;

/** 归一化版本号（去掉前导 v，保留 261207 / 261207.1 / 0.8.1 原形态） */
export function normalizeVersion(v) {
  return String(v || "").trim().replace(/^v/i, "");
}

function parseVersionToken(raw) {
  const s = normalizeVersion(raw).split("-")[0];
  const ym = s.match(/^(\d{6})(?:\.(\d+))?$/);
  if (ym) return { kind: "yymmdd", num: Number(ym[1]), patch: Number(ym[2] || 0) };
  const sm = s.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (sm) return { kind: "semver", parts: [Number(sm[1]), Number(sm[2]), Number(sm[3])] };
  return { kind: "semver", parts: s.split(".").map((n) => parseInt(n, 10) || 0) };
}

/**
 * 版本比较（兼容新 YYMMDD 规范如 v261207 / v261207.1 与历史 SemVer 如 0.8.1）：
 * YYMMDD 规范始终视为高于历史 0.x.y SemVer。
 * a > b 返回 1，a < b 返回 -1，相等返回 0。
 */
export function compareVersions(a, b) {
  const pa = parseVersionToken(a);
  const pb = parseVersionToken(b);
  if (pa.kind !== pb.kind) return pa.kind === "yymmdd" ? 1 : -1;
  if (pa.kind === "yymmdd") {
    if (pa.num !== pb.num) return pa.num > pb.num ? 1 : -1;
    if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
    return 0;
  }
  for (let i = 0; i < 3; i++) {
    const da = pa.parts[i] || 0;
    const db = pb.parts[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}
export const compareSemver = compareVersions;

/** 解析 SHA256SUMS.txt → Map(filename -> sha256) */
export function parseSha256Sums(text) {
  const map = new Map();
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (!m) continue;
    const hash = m[1].toLowerCase();
    const name = basename(m[2].trim());
    if (name) map.set(name, hash);
  }
  return map;
}

/**
 * 直接解析 https://software.terrafin.top/thinkingwallpaperdownload.html：
 * 提取 RELEASE/VERSION 版本号与 /downloads/Thinking-Desktop-* 下载链接。
 */
export function parseDownloadPageHtml(html, shaMap = new Map()) {
  const s = String(html || "");
  const verMatch =
    s.match(/RELEASE\s+v?(\d{6}(?:\.\d+)?|\d+\.\d+\.\d+)/i) ||
    s.match(/VERSION\s+v?(\d{6}(?:\.\d+)?|\d+\.\d+\.\d+)/i) ||
    s.match(/Thinking-Desktop-v?(\d{6}(?:\.\d+)?|\d+\.\d+\.\d+)-macos\.pkg/i);
  const version = verMatch ? normalizeVersion(verMatch[1]) : null;

  const artifacts = {};
  const hrefRe = /href="(\/downloads\/Thinking-Desktop-[^"]+)"/gi;
  let m;
  while ((m = hrefRe.exec(s)) !== null) {
    const rel = m[1];
    const name = basename(rel);
    const url = `${ALLOWED_ORIGIN}${rel}`;
    const sha256 = shaMap.get(name) || null;
    if (name.endsWith(".pkg")) {
      artifacts["darwin-pkg"] = { name, url, size: null, sha256 };
    } else if (name.endsWith(".tar.gz")) {
      artifacts["darwin-portable"] = { name, url, size: null, sha256 };
    } else if (name.endsWith(".zip") && /browser/i.test(name)) {
      artifacts["browser-extension"] = { name, url, size: null, sha256 };
    } else if (name.endsWith(".zip")) {
      artifacts["win32-zip"] = { name, url, size: null, sha256 };
    }
  }
  return { version, artifacts };
}

/** 按当前平台挑选最合适的安装包产物 */
export function pickPlatformArtifact(artifacts, plat = process.platform, prefer = "") {
  if (!artifacts || typeof artifacts !== "object") return null;
  if (prefer && artifacts[prefer]) return { key: prefer, ...artifacts[prefer] };
  if (plat === "win32") {
    return artifacts["win32-zip"] ? { key: "win32-zip", ...artifacts["win32-zip"] } : null;
  }
  if (artifacts["darwin-pkg"]) return { key: "darwin-pkg", ...artifacts["darwin-pkg"] };
  if (artifacts["darwin-portable"]) return { key: "darwin-portable", ...artifacts["darwin-portable"] };
  return null;
}

/** macOS 读取系统 HTTPS 代理（scutil --proxy），让命令行 curl 在开代理的机器上与浏览器行为一致 */
function detectMacProxy() {
  if (process.platform !== "darwin") return Promise.resolve(null);
  if (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    execFile("/usr/sbin/scutil", ["--proxy"], { encoding: "utf8", timeout: 1500 }, (err, stdout) => {
      if (err || !stdout) { resolve(null); return; }
      const en = /HTTPSEnable\s*:\s*1/.test(stdout);
      const host = stdout.match(/HTTPSProxy\s*:\s*(\S+)/)?.[1];
      const port = stdout.match(/HTTPSPort\s*:\s*(\d+)/)?.[1];
      if (en && host && port) { resolve(`http://${host}:${port}`); return; }
      const socksEn = /SOCKSEnable\s*:\s*1/.test(stdout);
      const sHost = stdout.match(/SOCKSProxy\s*:\s*(\S+)/)?.[1];
      const sPort = stdout.match(/SOCKSPort\s*:\s*(\d+)/)?.[1];
      if (socksEn && sHost && sPort) { resolve(`socks5h://${sHost}:${sPort}`); return; }
      resolve(null);
    });
  });
}

/** 通过系统网络栈请求白名单 HTTPS 文本（支持系统代理） */
async function fetchTextAllowed(url, timeoutMs = 12000) {
  const safe = validateAllowedUrl(url);
  if (!safe) throw new Error("forbidden update url");

  if (process.platform === "win32") {
    return new Promise((resolve, reject) => {
      const ps = `[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; (Invoke-WebRequest -Uri '${safe}' -UseBasicParsing -TimeoutSec ${Math.ceil(timeoutMs / 1000)}).Content`;
      execFile("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: timeoutMs + 2000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err) reject(err); else resolve(String(stdout || ""));
      });
    });
  }

  const proxy = await detectMacProxy();
  const args = ["-fsSL", "--proto", "=https", "--max-redirs", "0", "--connect-timeout", "8", "--max-time", String(Math.ceil(timeoutMs / 1000)), "-H", "Cache-Control: no-cache"];
  if (proxy) args.push("--proxy", proxy);
  args.push(safe);

  return new Promise((resolve, reject) => {
    execFile("/usr/bin/curl", args, { encoding: "utf8", timeout: timeoutMs + 2000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err); else resolve(String(stdout || ""));
    });
  });
}

/** 通过系统网络栈下载白名单安装包到目标路径（不跟随外域重定向） */
async function downloadFileAllowed(url, destPath, timeoutMs = 120_000) {
  const safe = validateAllowedUrl(url);
  if (!safe || !new URL(safe).pathname.startsWith("/downloads/")) {
    throw new Error("forbidden download url");
  }

  if (process.platform === "win32") {
    return new Promise((resolve, reject) => {
      const escapedDest = destPath.replace(/'/g, "''");
      const ps = `[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri '${safe}' -OutFile '${escapedDest}' -UseBasicParsing -TimeoutSec ${Math.ceil(timeoutMs / 1000)}`;
      execFile("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: timeoutMs + 5000 }, (err) => {
        if (err) reject(err); else resolve();
      });
    });
  }

  const proxy = await detectMacProxy();
  const args = ["-fsSL", "--proto", "=https", "--max-redirs", "0", "--connect-timeout", "10", "--max-time", String(Math.ceil(timeoutMs / 1000)), "-o", destPath];
  if (proxy) args.push("--proxy", proxy);
  args.push(safe);

  return new Promise((resolve, reject) => {
    execFile("/usr/bin/curl", args, { encoding: "utf8", timeout: timeoutMs + 5000 }, (err) => {
      if (err) reject(err); else resolve();
    });
  });
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const rs = createReadStream(filePath);
    rs.on("data", (c) => hash.update(c));
    rs.on("end", () => resolve(hash.digest("hex")));
    rs.on("error", reject);
  });
}

/**
 * 检查软件更新：
 * 1) 优先读取 https://software.terrafin.top/downloads/thinking-version.json；
 * 2) 不可用时回退直接解析 https://software.terrafin.top/thinkingwallpaperdownload.html + SHA256SUMS.txt。
 */
export async function checkForUpdate({ currentVersion, platform = process.platform, fetcher = fetchTextAllowed } = {}) {
  const checkedAt = new Date().toISOString();
  let latestVersion = null;
  let publishedAt = null;
  let notes = "";
  let artifacts = {};
  let source = "manifest";

  try {
    const raw = await fetcher(`${MANIFEST_URL}?t=${Date.now()}`);
    const data = JSON.parse(raw);
    if (data && typeof data.version === "string" && VERSION_RE.test(data.version.trim())) {
      latestVersion = normalizeVersion(data.version);
      publishedAt = data.publishedAt || null;
      notes = String(data.notes || "");
      artifacts = data.artifacts && typeof data.artifacts === "object" ? data.artifacts : {};
    }
  } catch { /* 回退到直接解析下载页 HTML */ }

  if (!latestVersion) {
    source = "download-page";
    const [html, sumsText] = await Promise.all([
      fetcher(`${DOWNLOAD_PAGE_URL}?t=${Date.now()}`),
      fetcher(`${CHECKSUMS_URL}?t=${Date.now()}`).catch(() => ""),
    ]);
    const shaMap = parseSha256Sums(sumsText);
    const parsed = parseDownloadPageHtml(html, shaMap);
    latestVersion = parsed.version;
    artifacts = parsed.artifacts;
  }

  if (!latestVersion) {
    throw new Error("无法从下载页解析版本号");
  }

  const cmp = compareSemver(latestVersion, currentVersion);
  const status = cmp > 0 ? "update-available" : cmp < 0 ? "ahead" : "up-to-date";
  const artifact = pickPlatformArtifact(artifacts, platform);

  return {
    ok: true,
    currentVersion,
    latestVersion,
    hasUpdate: cmp > 0,
    status,
    publishedAt,
    notes,
    source,
    downloadPage: DOWNLOAD_PAGE_URL,
    checksumsUrl: CHECKSUMS_URL,
    artifact,
    artifacts,
    checkedAt,
  };
}

/**
 * 下载对应平台安装包 → 严格校验 SHA-256 → 校验通过后调起系统安装器/文件目录。
 */
export async function downloadAndVerifyUpdate({ currentVersion, artifactKey = "", platform = process.platform, openInstaller = true } = {}) {
  const info = await checkForUpdate({ currentVersion, platform });
  const target = pickPlatformArtifact(info.artifacts, platform, artifactKey);
  if (!target || !target.url) {
    throw new Error("未找到适配当前平台的安装包");
  }
  const safeUrl = validateAllowedUrl(target.url);
  if (!safeUrl || !new URL(safeUrl).pathname.startsWith("/downloads/")) {
    throw new Error("安装包地址不在白名单域名内");
  }
  const expectHash = String(target.sha256 || "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expectHash)) {
    throw new Error("缺少有效 SHA-256 校验摘要，拒绝下载未校验安装包");
  }

  const safeName = basename(target.name || new URL(safeUrl).pathname).replace(/[^a-zA-Z0-9._-]/g, "");
  if (!safeName) throw new Error("非法安装包文件名");

  const dlDir = existsSync(join(homedir(), "Downloads"))
    ? join(homedir(), "Downloads")
    : join(tmpdir(), "thinking-desktop-updates");
  mkdirSync(dlDir, { recursive: true });
  const destPath = join(dlDir, safeName);

  await downloadFileAllowed(safeUrl, destPath);
  const actualHash = await sha256File(destPath);
  if (actualHash !== expectHash) {
    try { unlinkSync(destPath); } catch {}
    throw new Error(`SHA-256 校验失败（已删除损坏文件）：期望 ${expectHash.slice(0, 12)}…，实际 ${actualHash.slice(0, 12)}…`);
  }

  let opened = false;
  if (openInstaller) {
    try {
      if (platform === "darwin") {
        spawn("open", [destPath], { detached: true, stdio: "ignore" }).unref();
        opened = true;
      } else if (platform === "win32") {
        spawn("explorer.exe", [`/select,${destPath}`], { detached: true, stdio: "ignore" }).unref();
        opened = true;
      }
    } catch { /* 调起失败仍返回已验证文件路径 */ }
  }

  return {
    ok: true,
    version: info.latestVersion,
    name: safeName,
    file: destPath,
    sha256: actualHash,
    verified: true,
    opened,
  };
}
