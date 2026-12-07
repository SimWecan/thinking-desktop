#!/usr/bin/env node
/**
 * 根据 Webpage/downloads/ 下实际存在的 Thinking Desktop 产物生成 thinking-version.json。
 * 用法：node scripts/generate-webpage-manifest.mjs [--notes "更新说明"]
 * 可通过 WEBPAGE_ROOT 覆盖网页目录（默认相邻 ../Webpage）。
 */
import { readFileSync, writeFileSync, statSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const WEBPAGE = resolve(process.env.WEBPAGE_ROOT || join(ROOT, "..", "Webpage"));
const DL_DIR = join(WEBPAGE, "downloads");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const version = process.env.TD_VERSION || pkg.version;

const notesIdx = process.argv.indexOf("--notes");
const notes = notesIdx >= 0 && process.argv[notesIdx + 1] ? process.argv[notesIdx + 1] : "";

function sha256File(fp) {
  return createHash("sha256").update(readFileSync(fp)).digest("hex");
}

const candidates = {
  "darwin-pkg": `Thinking-Desktop-${version}-macos.pkg`,
  "darwin-portable": "Thinking-Desktop-macos.tar.gz",
  "win32-zip": "Thinking-Desktop-win.zip",
  "browser-extension": "Thinking-Desktop-Tools-Browser.zip",
};

const artifacts = {};
for (const [key, name] of Object.entries(candidates)) {
  const fp = join(DL_DIR, name);
  if (!existsSync(fp)) continue;
  const st = statSync(fp);
  artifacts[key] = {
    name,
    url: `https://software.terrafin.top/downloads/${name}`,
    size: st.size,
    sha256: sha256File(fp),
  };
}

const manifest = {
  product: "thinking-desktop",
  version,
  publishedAt: new Date().toISOString(),
  downloadPage: "https://software.terrafin.top/thinkingwallpaperdownload.html",
  checksumsUrl: "https://software.terrafin.top/downloads/SHA256SUMS.txt",
  notes,
  artifacts,
};

const outPath = join(DL_DIR, "thinking-version.json");
writeFileSync(outPath, JSON.stringify(manifest, null, 2) + "\n");
console.log(`已写入 ${outPath} (v${version}, ${Object.keys(artifacts).length} 个产物)`);
