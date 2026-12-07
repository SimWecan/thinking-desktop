/**
 * server/update.mjs 单元测试：
 * - 白名单域名校验、SemVer 比较
 * - SHA256SUMS.txt 与 thinkingwallpaperdownload.html HTML 解析（直连真实 Webpage 源文件）
 * - checkForUpdate 清单优先 + 下载页 HTML 回退
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  ALLOWED_ORIGIN,
  DOWNLOAD_PAGE_URL,
  MANIFEST_URL,
  CHECKSUMS_URL,
  validateAllowedUrl,
  compareSemver,
  compareVersions,
  parseSha256Sums,
  parseDownloadPageHtml,
  pickPlatformArtifact,
  checkForUpdate,
} from "../server/update.mjs";

test("validateAllowedUrl：仅放行 https://software.terrafin.top", () => {
  assert.equal(validateAllowedUrl(DOWNLOAD_PAGE_URL), DOWNLOAD_PAGE_URL);
  assert.equal(validateAllowedUrl("http://software.terrafin.top/thinkingwallpaperdownload.html"), null);
  assert.equal(validateAllowedUrl("https://evil.example/Thinking-Desktop.pkg"), null);
  assert.equal(validateAllowedUrl("https://software.terrafin.top.evil.com/a"), null);
  assert.equal(validateAllowedUrl("not-a-url"), null);
});

test("compareSemver / compareVersions：语义化版本与 YYMMDD 版本比较正确", () => {
  assert.equal(compareSemver("0.9.0", "0.8.1"), 1);
  assert.equal(compareSemver("0.8.1", "0.8.1"), 0);
  assert.equal(compareSemver("0.8.0", "0.8.1"), -1);
  assert.equal(compareSemver("v1.0.0", "0.9.9"), 1);
  // YYMMDD 新规范：大于历史 0.x.y 语义化版本，且同规范按日期与小修订位排序
  assert.equal(compareVersions("261207", "0.8.1"), 1);
  assert.equal(compareVersions("0.8.1", "261207"), -1);
  assert.equal(compareVersions("v261207", "261207"), 0);
  assert.equal(compareVersions("261208", "261207"), 1);
  assert.equal(compareVersions("v261207.1", "v261207"), 1);
  assert.equal(compareVersions("261207.2", "261207.1"), 1);
});

test("parseDownloadPageHtml：支持 YYMMDD 版本号（RELEASE v261207 与产物文件名）", () => {
  const html = `
    <p class="kicker">GET THINKING WALLPAPER · RELEASE v261207</p>
    <a href="/downloads/Thinking-Desktop-v261207-macos.pkg">pkg</a>
    <a href="/downloads/Thinking-Desktop-macos.tar.gz">tar</a>
    <a href="/downloads/Thinking-Desktop-win.zip">zip</a>
  `;
  const sums = [
    `${"f".repeat(64)}  website/downloads/Thinking-Desktop-v261207-macos.pkg`,
    `${"b".repeat(64)}  website/downloads/Thinking-Desktop-macos.tar.gz`,
  ].join("\n");
  const parsed = parseDownloadPageHtml(html, parseSha256Sums(sums));
  assert.equal(parsed.version, "261207");
  assert.equal(parsed.artifacts["darwin-pkg"].url, `${ALLOWED_ORIGIN}/downloads/Thinking-Desktop-v261207-macos.pkg`);
  assert.equal(parsed.artifacts["darwin-pkg"].sha256, "f".repeat(64));
});

test("parseDownloadPageHtml + parseSha256Sums：解析下载页版本、产物与校验和", () => {
  const html = `
    <p class="kicker">GET THINKING WALLPAPER · RELEASE 0.8.1</p>
    <a href="/downloads/Thinking-Desktop-0.8.1-macos.pkg">pkg</a>
    <a href="/downloads/Thinking-Desktop-macos.tar.gz">tar</a>
    <a href="/downloads/Thinking-Desktop-win.zip">zip</a>
  `;
  const sums = [
    `${"a".repeat(64)}  website/downloads/Thinking-Desktop-0.8.1-macos.pkg`,
    `${"b".repeat(64)}  website/downloads/Thinking-Desktop-macos.tar.gz`,
    `${"c".repeat(64)}  website/downloads/Thinking-Desktop-win.zip`,
  ].join("\n");

  const shaMap = parseSha256Sums(sums);
  const parsed = parseDownloadPageHtml(html, shaMap);
  assert.equal(parsed.version, "0.8.1");
  assert.equal(parsed.artifacts["darwin-pkg"].url, `${ALLOWED_ORIGIN}/downloads/Thinking-Desktop-0.8.1-macos.pkg`);
  assert.equal(parsed.artifacts["darwin-pkg"].sha256, "a".repeat(64));
  assert.equal(parsed.artifacts["darwin-portable"].sha256, "b".repeat(64));
  assert.equal(parsed.artifacts["win32-zip"].sha256, "c".repeat(64));

  assert.equal(pickPlatformArtifact(parsed.artifacts, "darwin").key, "darwin-pkg");
  assert.equal(pickPlatformArtifact(parsed.artifacts, "win32").key, "win32-zip");
});

test("checkForUpdate：清单优先，清单不可用时自动回退解析下载页 HTML", async () => {
  const manifestRes = await checkForUpdate({
    currentVersion: "0.8.0",
    platform: "darwin",
    fetcher: async (u) => {
      if (u.startsWith(MANIFEST_URL)) {
        return JSON.stringify({
          version: "0.9.0",
          notes: "优化工作与待机衔接",
          artifacts: {
            "darwin-pkg": {
              name: "Thinking-Desktop-0.9.0-macos.pkg",
              url: `${ALLOWED_ORIGIN}/downloads/Thinking-Desktop-0.9.0-macos.pkg`,
              sha256: "d".repeat(64),
            },
          },
        });
      }
      throw new Error("unexpected url");
    },
  });
  assert.equal(manifestRes.ok, true);
  assert.equal(manifestRes.source, "manifest");
  assert.equal(manifestRes.hasUpdate, true);
  assert.equal(manifestRes.status, "update-available");
  assert.equal(manifestRes.latestVersion, "0.9.0");
  assert.equal(manifestRes.artifact.sha256, "d".repeat(64));

  // 回退路径：manifest 404 → 直接解析 thinkingwallpaperdownload.html + SHA256SUMS.txt
  const fallbackRes = await checkForUpdate({
    currentVersion: "0.9.0",
    platform: "win32",
    fetcher: async (u) => {
      if (u.startsWith(MANIFEST_URL)) throw new Error("404");
      if (u.startsWith(DOWNLOAD_PAGE_URL)) {
        return `<p>GET THINKING WALLPAPER · RELEASE 0.8.1</p><a href="/downloads/Thinking-Desktop-win.zip">win</a>`;
      }
      if (u.startsWith(CHECKSUMS_URL)) {
        return `${"e".repeat(64)}  website/downloads/Thinking-Desktop-win.zip`;
      }
      throw new Error("unexpected");
    },
  });
  assert.equal(fallbackRes.source, "download-page");
  assert.equal(fallbackRes.hasUpdate, false);
  assert.equal(fallbackRes.status, "ahead");
  assert.equal(fallbackRes.artifact.sha256, "e".repeat(64));
});

test("共置 Webpage 仓库存在时，真实 thinkingwallpaperdownload.html 与 thinking-version.json 一致", () => {
  const webpageDir = join(process.cwd(), "..", "Webpage");
  const htmlPath = join(webpageDir, "thinkingwallpaperdownload.html");
  const manifestPath = join(webpageDir, "downloads", "thinking-version.json");
  const sumsPath = join(webpageDir, "downloads", "SHA256SUMS.txt");
  if (!existsSync(htmlPath) || !existsSync(manifestPath)) return;

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const shaMap = parseSha256Sums(readFileSync(sumsPath, "utf8"));
  const parsed = parseDownloadPageHtml(readFileSync(htmlPath, "utf8"), shaMap);

  assert.equal(parsed.version, manifest.version);
  assert.equal(parsed.artifacts["darwin-pkg"].sha256, manifest.artifacts["darwin-pkg"].sha256);
  assert.equal(parsed.artifacts["win32-zip"].sha256, manifest.artifacts["win32-zip"].sha256);
});
