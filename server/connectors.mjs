/**
 * connectors.mjs — 连接器装配表
 *
 * 按本机实际安装的 AI 软件自动注册连接器（v1 散装在 index.mjs 里的 6 段代码收拢于此）。
 * 每个厂商一个装配函数，新增 AI 桌面端 = 新增一个函数 + 登记进 ASSEMBLERS。
 */

import { join, win32 as pathWin32 } from "node:path";
import { existsSync, statSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, platform } from "node:os";
import { resolveAppSupportDir, resolveWindowsDrives } from "./agents.mjs";

import { SqlitePollConnector } from "../connectors/sqlite-poll.mjs";
import { JsonStorePollConnector } from "../connectors/json-store-poll.mjs";
import { ProcessWatchConnector } from "../connectors/process-watch.mjs";
import { ProcessActivityConnector } from "../connectors/process-activity.mjs";
import { ZstdJsonlPollConnector, hasNativeZstd } from "../connectors/zstd-jsonl-poll.mjs";
import { FileTailConnector } from "../connectors/file-tail.mjs";
import { KimiWireConnector } from "../connectors/kimi-wire.mjs";
import { FolderProbeConnector } from "../connectors/folder-probe.mjs";
import { ClaudeCodeConnector } from "../connectors/claude-code.mjs";
import { AntigravityConnector } from "../connectors/antigravity.mjs";
import { GeminiChatStoreConnector } from "../connectors/gemini-chat-store.mjs";
import { GrokBuildConnector } from "../connectors/grok-build.mjs";
import { ClineConnector } from "../connectors/cline.mjs";
import { OllamaConnector } from "../connectors/ollama.mjs";
import { summarizeDshLine, clearDshContext } from "../connectors/dsh-session.mjs";
import { mapCodexLogRow } from "../connectors/codex-filter.mjs";

const HOME = homedir();
const IS_WIN = platform() === "win32";
const APP_SUPPORT = resolveAppSupportDir({ plat: platform(), home: HOME, env: process.env });
const has = (p) => existsSync(p);

/**
 * 解析 Kimi 的状态目录（kimi-agent）与会话目录（wire sessions）：
 * - 优先识别用户配置的 bindings["kimi-desktop"].path（兼容指向根目录如 E:\KimiData、kimi-agent 目录或 sessions 目录）
 * - 其次匹配平台默认 APP_SUPPORT 路径
 * - Windows 下兜底扫描各可用盘符的 <Drive>:\KimiData 与 <Drive>:\kimi 目录
 */
export function resolveKimiPaths({
  custom = "",
  appSupport = APP_SUPPORT,
  home = HOME,
  plat = platform(),
  env = process.env,
  drives = null,
  existsSyncFn = existsSync,
  pathApi,
} = {}) {
  const joinPath = pathApi?.join || (plat === "win32" ? pathWin32.join : join);
  const exists = (p) => { try { return !!p && existsSyncFn(p); } catch { return false; } };
  const cleanCustom = String(custom || "").trim();

  const agentCands = [];
  const wireCands = [];
  const pushAgent = (p) => { if (p && !agentCands.includes(p)) agentCands.push(p); };
  const pushWire = (p) => { if (p && !wireCands.includes(p)) wireCands.push(p); };

  if (cleanCustom) {
    // 1) custom 直接指向 kimi-agent 目录
    if (
      exists(joinPath(cleanCustom, "conversation-statuses.json")) ||
      exists(joinPath(cleanCustom, "conversation-context-usage.json")) ||
      exists(joinPath(cleanCustom, "file-edit-journal.json"))
    ) {
      pushAgent(cleanCustom);
    }
    // 2) custom 指向 Kimi 数据根（如 E:\KimiData 或 %APPDATA%\kimi-desktop）
    pushAgent(joinPath(cleanCustom, "kimi-agent"));
    pushAgent(joinPath(cleanCustom, "kimi-desktop", "kimi-agent"));

    // wire sessions 目录
    pushWire(joinPath(cleanCustom, "daimon-share", "daimon", "runtime", "kimi-code", "home", "sessions"));
    pushWire(joinPath(cleanCustom, "kimi-desktop", "daimon-share", "daimon", "runtime", "kimi-code", "home", "sessions"));
    pushWire(joinPath(cleanCustom, "sessions"));
    pushWire(cleanCustom);
  }

  pushAgent(joinPath(appSupport, "kimi-desktop", "kimi-agent"));
  pushWire(joinPath(appSupport, "kimi-desktop", "daimon-share", "daimon", "runtime", "kimi-code", "home", "sessions"));
  pushWire(joinPath(home, ".kimi", "sessions"));

  if (plat === "win32") {
    const driveList = Array.isArray(drives) ? drives : resolveWindowsDrives({ existsSyncFn, env });
    for (const d of driveList) {
      pushAgent(joinPath(d, "KimiData", "kimi-agent"));
      pushAgent(joinPath(d, "KimiData", "kimi-desktop", "kimi-agent"));
      pushAgent(joinPath(d, "kimi", "kimi-agent"));
      pushAgent(joinPath(d, "Kimi", "kimi-agent"));

      pushWire(joinPath(d, "KimiData", "daimon-share", "daimon", "runtime", "kimi-code", "home", "sessions"));
      pushWire(joinPath(d, "KimiData", "kimi-desktop", "daimon-share", "daimon", "runtime", "kimi-code", "home", "sessions"));
      pushWire(joinPath(d, "KimiData", "sessions"));
      pushWire(joinPath(d, "kimi", "daimon-share", "daimon", "runtime", "kimi-code", "home", "sessions"));
    }
  }

  const hasAgentFiles = (dir) =>
    exists(joinPath(dir, "conversation-statuses.json")) ||
    exists(joinPath(dir, "conversation-context-usage.json")) ||
    exists(joinPath(dir, "file-edit-journal.json"));

  const agentDir =
    agentCands.find((d) => hasAgentFiles(d)) ||
    agentCands.find((d) => exists(d)) ||
    joinPath(appSupport, "kimi-desktop", "kimi-agent");

  const wireDir =
    wireCands.find((d) => exists(d)) ||
    joinPath(appSupport, "kimi-desktop", "daimon-share", "daimon", "runtime", "kimi-code", "home", "sessions");

  return { agentDir, wireDir };
}

// 优先使用 Node 22.15+/24 原生 node:zlib zstdDecompressSync（Windows 免装 zstd.exe）；
// 仅在旧版 Node 回退探测外部 zstd CLI（依次探测 Homebrew 绝对路径与 PATH）。
export function resolveZstdBin({ preferNative = true, zlibMod } = {}) {
  if (preferNative && hasNativeZstd(zlibMod)) return "node:zlib";
  const candidates = IS_WIN
    ? ["zstd"]
    : ["/opt/homebrew/bin/zstd", "/usr/local/bin/zstd", "zstd"];
  for (const bin of candidates) {
    if (bin.includes("/") && !existsSync(bin)) continue;
    try {
      if (spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 2000 }).status === 0) return bin;
    } catch { /* try next */ }
  }
  return null;
}

export function detectZstd(opts) {
  return !!resolveZstdBin(opts);
}

function newestCodexLog() {
  // Codex 的日志表会轮换（logs_1/2/3…）：取 ~/.codex 下最新的 logs_*.sqlite
  try {
    const dir = join(HOME, ".codex");
    let best = null, bestTime = 0;
    for (const name of readdirSync(dir)) {
      if (!/^logs_\d+\.sqlite$/.test(name)) continue;
      const f = join(dir, name);
      const t = statSync(f).mtimeMs;
      if (t > bestTime) { best = f; bestTime = t; }
    }
    return best;
  } catch { return null; }
}

function assembleCodex(out, { bindings } = {}) {
  const custom = String(bindings?.codex?.path || "").trim();
  const p = custom || newestCodexLog() || join(HOME, ".codex", "logs_2.sqlite");
  if (!has(p)) return;
  out.push(new SqlitePollConnector({
    source: "codex",
    path: p,
    table: "logs",
    // 不查询 feedback_log_body：它可能包含会话正文、提示词或本地路径。
    columns: "id, level, target",
    intervalMs: 2000,
    maxBatch: 8,              // 单轮最多 8 条：日志库很吵，宁少勿刷屏
    mapType: mapCodexLogRow,
    // 日志正文可能包含提示词、路径或凭证；仅保留事件分类所需的元数据。
    payload: (row) => ({
      level: row.level,
      target: row.target,
    }),
  }));
}

function assembleKimi(out, { bindings } = {}) {
  const custom = String(bindings?.["kimi-desktop"]?.path || "").trim();
  const { agentDir: dir, wireDir } = resolveKimiPaths({ custom });
  const usage = join(dir, "conversation-context-usage.json");
  if (has(usage)) {
    out.push(new JsonStorePollConnector({
      source: "kimi-desktop",
      path: usage,
      contentBased: true,
      summarize: (json) => {
        const items = Object.entries(json);
        const active = items.filter(([, v]) =>
          Date.now() - new Date(v.updatedAt).getTime() < 5 * 60_000);
        if (active.length === 0) return null; // 只是旧会话，不算活动
        return {
          type: "token",
          payload: {
            conversations: active.length,
            maxUsage: Math.max(...active.map(([, v]) => v.contextUsage)),
            model: active[0][1].model,
            snapshot: true,
          },
        };
      },
    }));
  }
  const statuses = join(dir, "conversation-statuses.json");
  if (has(statuses)) {
    let lastRunning = null;
    out.push(new JsonStorePollConnector({
      source: "kimi-desktop",
      path: statuses,
      contentBased: true, // 应用定时重写相同内容不算活动
      summarize: (json) => {
        const running = Object.values(json).filter((s) => s === "running").length;
        if (running === lastRunning) return null;
        lastRunning = running;
        return { type: "status", payload: { running, total: Object.keys(json).length } };
      },
    }));
  }
  const edits = join(dir, "file-edit-journal.json");
  if (has(edits)) {
    out.push(new JsonStorePollConnector({
      source: "kimi-desktop",
      path: edits,
      summarize: () => ({ type: "thought", payload: { note: "file edit journal updated" } }),
    }));
  }
  // 会话正文只在用户显式设置 captureText:true 时才读取；普通绑定只收集状态/计量。
  if (bindings?.["kimi-desktop"]?.captureText === true && has(wireDir)) {
    out.push(new KimiWireConnector({ dir: wireDir }));
  }
  // 进程守护 + CPU 活动兜底：Windows 自定义盘符安装（如 E:\kimi\Kimi.exe）也能即时感知运行与工作状态
  out.push(new ProcessWatchConnector({ source: "kimi-desktop", processName: ["Kimi", "Kimi Desktop", "kimi-desktop"] }));
  out.push(new ProcessActivityConnector({
    source: "kimi-desktop",
    match: IS_WIN ? /Kimi(?:\s*Desktop)?\.exe/i : /\/Kimi\.app\//i,
    cpuThreshold: 8,
  }));
}

function assembleDeepSeek(out, { zstdAvailable, bindings } = {}) {
  const custom = String(bindings?.["deepseek-harness"]?.path || "").trim();
  const dir = custom || join(HOME, ".dsh", "sessions");
  const captureText = bindings?.["deepseek-harness"]?.captureText === true;
  const nativeZstd = hasNativeZstd();
  const resolvedZstd = resolveZstdBin();
  const zstdReady = zstdAvailable ?? !!resolvedZstd;
  // 无论是否开启正文采集都挂载结构化会话连接器：
  // captureText=false 时仅发射回合/工具/数值 token 与非正文 thought 信号，既守住隐私边界又确保壁纸实时响应。
  if (!zstdReady && !nativeZstd) {
    // 旧版 Node 且没装 zstd 时轮询会永远拿不到内容，要吵出来而不是静默空转
    console.warn("[deepseek-harness] 当前 Node 不支持原生 zstd 且未找到 zstd 命令，DSH 会话截流不可用（升级至 Node 22.15+ 或安装 zstd）");
  }
  out.push(new ZstdJsonlPollConnector({
    source: "deepseek-harness",
    dir,
    useNativeZstd: nativeZstd,
    zstdBin: resolvedZstd || "zstd",
    summarize: (obj, raw, ctx) => summarizeDshLine(obj, raw, { ...ctx, captureText }),
    onEvict: clearDshContext,
    // 服务重启时若会话尾部是一个没有 turn/end 的回合，说明 agent 还在跑：
    // 补一条 running=1，别让壁纸在重启后的第一段长思考/长工具里误判空闲。
    // 只认 10 分钟内还在写的会话，避免把崩溃残留的旧回合唤醒。
    // 首次解码时整文件扫一遍回合标记（只这一次），尾巴里没有也能判断
    firstSightMarker: /"type":"turn\/(?:start|end)"/,
    onFirstSight: (_lines, f, lastMarker) => {
      if (Date.now() - f.mtimeMs > 10 * 60_000) return null;
      return lastMarker && lastMarker.includes('"turn/start"')
        ? { type: "status", payload: { running: 1 } }
        : null;
    },
  }));
  out.push(new ProcessWatchConnector({ source: "deepseek-harness", processName: ["DeepSeek Harness", "dsh"] }));
  out.push(new ProcessActivityConnector({
    source: "deepseek-harness",
    match: IS_WIN ? /DeepSeek.*Harness\.exe/i : /\/DeepSeek Harness\.app\//i,
    cpuThreshold: 8,
  }));
}

// 通道 1：Gemini 桌面端（普通对话模式）——独立运行进程守护 + 灵敏 CPU 活动度采样 + ChatInfo2.store 实时元信息监听，
// 既保证流式回复时的毫秒级响应，又能在 Gemini.app 清理 Caches 前把每轮普通聊天估算 Token 永久写入账本，
// 且与 Antigravity 结构化通道完全解耦。
function assembleGemini(out, { bindings } = {}) {
  const custom = String(bindings?.["gemini-desktop"]?.path || "").trim();
  const chatStoreDir = custom || (IS_WIN
    ? join(process.env.LOCALAPPDATA || join(HOME, "AppData", "Local"), "Google", "Gemini")
    : join(HOME, "Library", "Caches", "com.google.GeminiMacOS", "Gemini"));
  out.push(new GeminiChatStoreConnector({
    source: "gemini-desktop",
    dir: chatStoreDir,
    tasksDir: join(HOME, ".gemini", "tasks"),
    pollMs: 1500,
  }));
  out.push(new ProcessWatchConnector({ source: "gemini-desktop", processName: "Gemini" }));
  out.push(new ProcessActivityConnector({
    source: "gemini-desktop",
    // 精确匹配 Gemini 主进程（排除 /Helpers/agy），避免与 Antigravity 活动互相干扰
    match: IS_WIN ? /Gemini\.exe/i : /\/Gemini\.app\/Contents\/MacOS\/Gemini\b/i,
    intervalMs: 1200,
    cpuThreshold: 4,
    baseDeltaEnter: 3.5,
    baseDeltaExit: 1.5,
    holdSamples: 1,
    exitSamples: 3,
    minEmitMs: 1500,
  }));
}

// 通道 2：Gemini Antigravity（Agent 模式）——独立实时尾随 ~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl，
// 600ms 快速增量读取，精准感知回合、思考、工具调用与精确 Token 用量。
function assembleAntigravity(out, { bindings } = {}) {
  const custom = String(bindings?.antigravity?.path || "").trim();
  const brainDir = custom || join(HOME, ".gemini", "antigravity", "brain");
  out.push(new AntigravityConnector({
    source: "antigravity",
    dir: brainDir,
    captureText: bindings?.antigravity?.captureText === true,
    drainMs: 600,
    rescanMs: 3000,
  }));
  out.push(new ProcessWatchConnector({ source: "antigravity", processName: ["Antigravity", "agy"] }));
  out.push(new ProcessActivityConnector({
    source: "antigravity",
    match: IS_WIN ? /Antigravity\.exe/i : /(?:\/Antigravity\.app\/|\/agy\b)/i,
    cpuThreshold: 5,
  }));
}

function assembleChatGPT(out, { root }) {
  out.push(new ProcessWatchConnector({ source: "chatgpt-desktop", processName: "ChatGPT" }));
  out.push(new ProcessActivityConnector({ source: "chatgpt-desktop", match: platform() === "win32" ? "ChatGPT.exe" : "/ChatGPT.app/", cpuThreshold: 8 }));
}

function assembleClaudeDesktop(out) {
  out.push(new ProcessWatchConnector({ source: "claude-desktop", processName: "Claude" }));
  out.push(new ProcessActivityConnector({ source: "claude-desktop", match: platform() === "win32" ? "Claude.exe" : "/Claude.app/", cpuThreshold: 8 }));
}

function assembleAnthropic(out, { bindings } = {}) {
  const custom = String(bindings?.anthropic?.path || "").trim();
  const dirs = custom ? [custom] : [
    join(HOME, ".claude", "projects"),
    join(HOME, ".config", "claude", "projects"),
  ];
  // 无论是否开启正文采集均挂载结构化连接器：captureText=false 时仅发工具/精确 token/非正文思考信号
  out.push(new ClaudeCodeConnector({
    dirs,
    captureText: bindings?.anthropic?.captureText === true,
  }));
  out.push(new ProcessWatchConnector({ source: "anthropic", processName: "claude" }));
}

// Xiaomi MiMo Desktop + MiMo Code（引擎数据默认落盘于 Application Support/mimocode 或 ~/.mimocode）
function assembleMiMo(out, { bindings } = {}) {
  const custom = String(bindings?.["mimo-desktop"]?.path || "").trim();
  const captureText = bindings?.["mimo-desktop"]?.captureText === true;
  const probeDir = custom || (has(join(APP_SUPPORT, "mimocode")) ? join(APP_SUPPORT, "mimocode") : join(HOME, ".mimocode"));
  if (captureText && has(probeDir)) {
    out.push(new FolderProbeConnector({ source: "mimo-desktop", dir: probeDir }));
  }
  out.push(new ProcessWatchConnector({ source: "mimo-desktop", processName: ["MiMo Desktop", "Xiaomi MiMo Desktop", "mimocode"] }));
  out.push(new ProcessActivityConnector({
    source: "mimo-desktop",
    match: IS_WIN ? /(?:MiMo.*Desktop|mimocode)\.exe/i : /(?:\/MiMo Desktop\.app\/|\/Xiaomi MiMo Desktop\.app\/|\/mimocode\b)/i,
    cpuThreshold: 8,
  }));
}

// 智谱清言 / GLM（桌面端进程守护 + CPU 活动度；网页端 chatglm.cn / chat.z.ai 走 Browser Companion）
function assembleGlm(out) {
  out.push(new ProcessWatchConnector({ source: "glm-desktop", processName: ["智谱清言", "ChatGLM"] }));
  out.push(new ProcessActivityConnector({
    source: "glm-desktop",
    match: IS_WIN ? /(?:ChatGLM|智谱清言)\.exe/i : /(?:\/智谱清言\.app\/|\/ChatGLM\.app\/)/i,
    cpuThreshold: 8,
  }));
}

// xAI Grok（Grok Build CLI/Desktop 结构化 JSONL 通道 + Grok Bot/Build 进程与 CPU 兜底）
function assembleGrok(out, { bindings } = {}) {
  const custom = String(bindings?.["grok-desktop"]?.path || "").trim();
  const sessionsDir = custom || join(HOME, ".grok", "sessions");
  out.push(new GrokBuildConnector({
    source: "grok-desktop",
    dir: sessionsDir,
    captureText: bindings?.["grok-desktop"]?.captureText === true,
  }));
  out.push(new ProcessWatchConnector({ source: "grok-desktop", processName: ["Grok", "Grok Bot", "Grok Build", "GrokBuild", "grok"] }));
  out.push(new ProcessActivityConnector({
    source: "grok-desktop",
    match: IS_WIN ? /Grok(?:\s*Bot|\s*Build)?\.exe/i : /\/Grok(?:\s*Bot|\s*Build|Build)?\.app\//i,
    cpuThreshold: 8,
  }));
}

// 字节跳动豆包 / 豆包工作桌面端（进程守护 + CPU 活动度；网页端 doubao.com 走 Browser Companion）
function assembleDoubao(out) {
  out.push(new ProcessWatchConnector({ source: "doubao-desktop", processName: ["Doubao", "豆包", "DoubaoWork"] }));
  out.push(new ProcessActivityConnector({
    source: "doubao-desktop",
    match: IS_WIN ? /Doubao(?:Work)?\.exe/i : /\/(?:Doubao|豆包)\.app\//i,
    cpuThreshold: 8,
  }));
}

function assembleCursor(out) {
  out.push(new ProcessWatchConnector({ source: "cursor", processName: "Cursor" }));
  out.push(new ProcessActivityConnector({ source: "cursor", match: platform() === "win32" ? "Cursor.exe" : "/Cursor.app/", cpuThreshold: 12 }));
}

function assembleCline(out, { bindings } = {}) {
  const custom = String(bindings?.cline?.path || "").trim();
  const dirs = custom ? [custom] : [
    join(APP_SUPPORT, "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks"),
    join(APP_SUPPORT, "Cursor", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks"),
    join(APP_SUPPORT, "Code", "User", "globalStorage", "rooveterinaryinc.roo-cline", "tasks"),
  ];
  out.push(new ClineConnector({
    dirs,
    captureText: bindings?.cline?.captureText === true,
  }));
}

function assembleOllama(out, { bindings } = {}) {
  const custom = String(bindings?.ollama?.path || "").trim();
  // 控制台目录选择可能填入本地文件夹路径；仅当填入 http(s) 地址时才作为 Ollama API baseUrl
  const baseUrl = /^https?:\/\//i.test(custom) ? custom : undefined;
  out.push(new OllamaConnector({ baseUrl }));
  out.push(new ProcessWatchConnector({ source: "ollama", processName: "ollama" }));
}

// 开发用：THINKING_DESKTOP_TAIL=<日志文件> 尾随任意日志
function assembleDevTail(out) {
  if (!process.env.THINKING_DESKTOP_TAIL) return;
  out.push(new FileTailConnector({
    source: "tail",
    path: process.env.THINKING_DESKTOP_TAIL,
    rules: [
      { pattern: /error|Error|ERROR/, type: "error" },
      { pattern: /tool|Tool/, type: "tool_call" },
      { pattern: /.*/, type: "thought" },
    ],
  }));
}

const ASSEMBLERS = [
  ["codex", assembleCodex],
  ["kimi-desktop", assembleKimi],
  ["deepseek-harness", assembleDeepSeek],
  ["gemini-desktop", assembleGemini],
  ["antigravity", assembleAntigravity],
  ["chatgpt-desktop", assembleChatGPT],
  ["claude-desktop", assembleClaudeDesktop],
  ["anthropic", assembleAnthropic],
  ["mimo-desktop", assembleMiMo],
  ["glm-desktop", assembleGlm],
  ["grok-desktop", assembleGrok],
  ["doubao-desktop", assembleDoubao],
  ["cursor", assembleCursor],
  ["cline", assembleCline],
  ["ollama", assembleOllama],
  ["dev-tail", assembleDevTail],
];

/** 装配全部连接器；env.connectorsOff 时返回空表（演示/e2e 隔离用） */
export function assembleConnectors({ root, zstdAvailable, connectorsOff, bindings = {} }) {
  const out = [];
  if (!connectorsOff) {
    for (const [source, fn] of ASSEMBLERS) {
      // 开关是采集许可，不是前端过滤：未明确启用时根本不创建连接器。
      if (source !== "dev-tail" && bindings?.[source]?.enabled !== true) continue;
      fn(out, { root, zstdAvailable, bindings });
    }
    // 自定义客户端：给了文件夹就用通用探针（增量读 *.jsonl/*.log/*.txt）
    for (const [source, b] of Object.entries(bindings || {})) {
      if (!b?.custom || b.enabled !== true || b.captureText !== true || !b.path) continue;
      if (!has(b.path)) { console.warn(`[${source}] 自定义路径不存在，跳过探针: ${b.path}`); continue; }
      out.push(new FolderProbeConnector({ source, dir: b.path }));
    }
  }
  return out;
}

export { readFileSync, statSync, writeFileSync };   // 路由层共用的 fs 小件从此出，避免各处散 import
