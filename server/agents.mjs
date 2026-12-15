/**
 * 绑定的 AI 桌面端注册表：厂商预设、安装检测、颜色配置、视图选择。
 * 配置持久化到 config/agents.json；安装检测按平台路径探测。
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir, platform } from "node:os";

const HOME = homedir();
const APP_SUPPORT = join(HOME, "Library", "Application Support");

/** 厂商预设：默认色 + 托盘图标动画类型 */
export const VENDOR_PRESETS = {
  "deepseek-harness": { name: "DeepSeek Harness", short: "DS", color: "#1E3A8A", anim: "sonar" },   // 深蓝 · 深潜声呐
  "kimi-desktop":     { name: "Kimi",           short: "K",  color: "#FFFFFF", anim: "moon" },    // 白 · 双星流迹
  "gemini-desktop":   { name: "Gemini",         short: "G",  color: "#7C6BF2", anim: "prism" },   // 蓝紫 · 棱镜脉动（普通聊天模式）
  "antigravity":      { name: "Antigravity",    short: "AG", color: "#4F8EF7", anim: "prism", icon: "gemini-desktop" }, // 天蓝 · Antigravity Agent 模式
  "chatgpt-desktop":  { name: "ChatGPT",        short: "C",  color: "#8B5CF6", anim: "knot" },    // 紫 · 环形流光
  "claude-desktop":   { name: "Claude",         short: "Cl", color: "#D97757", anim: "asterisk" },
  "codex":            { name: "Codex",          short: "Cx", color: "#8B5CF6", anim: "term", icon: "chatgpt-desktop" },   // 紫 · 终端脉冲
  "anthropic":        { name: "Claude Code",    short: "Cc", color: "#D97757", anim: "asterisk" },
  "mimo-desktop":     { name: "MiMo",           short: "Mi", color: "#FF6900", anim: "pulse" },   // 小米橙 · 脉冲流光
  "glm-desktop":      { name: "智谱清言 / GLM",   short: "GL", color: "#3B82F6", anim: "sonar" },   // 智谱蓝 · 清言波纹
  "grok-desktop":     { name: "Grok",           short: "Gk", color: "#E5E7EB", anim: "knot" },    // 银白 · 极简轨道
  "doubao-desktop":   { name: "豆包",            short: "Db", color: "#22D3EE", anim: "ping" },    // 豆包青 · 涟漪脉动
  "cursor":           { name: "Cursor",         short: "Cu", color: "#38BDF8", anim: "term" },
  "cline":            { name: "Cline",          short: "Cn", color: "#10B981", anim: "ping" },
  "ollama":           { name: "Ollama",         short: "Ol", color: "#F59E0B", anim: "pulse" },
};

/** 安装检测只用于展示。它绝不意味着用户同意读取该客户端的数据。 */
const MAC_DETECT = {
  "deepseek-harness": [
    () => join(HOME, ".dsh"),
    () => join(APP_SUPPORT, "@deepseek-ai", "dsh-desktop"),
  ],
  "kimi-desktop": [
    () => join(APP_SUPPORT, "kimi-desktop", "kimi-agent"),
    () => "/Applications/Kimi.app",
  ],
  "gemini-desktop": [
    () => join(APP_SUPPORT, "com.google.GeminiMacOS"),
    () => "/Applications/Gemini.app",
  ],
  "antigravity": [
    () => join(HOME, ".gemini", "antigravity", "brain"),
    () => "/Applications/Antigravity.app",
  ],
  "chatgpt-desktop": [
    () => join(APP_SUPPORT, "OpenAI"),
    () => "/Applications/ChatGPT.app",
  ],
  "claude-desktop": [
    () => join(APP_SUPPORT, "Claude"),
    () => join(APP_SUPPORT, "Claude-3p"),
    () => "/Applications/Claude.app",
  ],
  "codex": [
    () => join(HOME, ".codex", "logs_2.sqlite"),
  ],
  "anthropic": [
    () => join(HOME, ".claude", "projects"),
    () => join(HOME, ".config", "claude", "projects"),
  ],
  "mimo-desktop": [
    () => "/Applications/MiMo Desktop.app",
    () => "/Applications/Xiaomi MiMo Desktop.app",
    () => join(APP_SUPPORT, "MiMo Desktop"),
    () => join(APP_SUPPORT, "mimocode"),
    () => join(HOME, ".mimocode"),
  ],
  "glm-desktop": [
    () => "/Applications/智谱清言.app",
    () => "/Applications/ChatGLM.app",
    () => join(APP_SUPPORT, "智谱清言"),
    () => join(APP_SUPPORT, "ChatGLM"),
  ],
  "grok-desktop": [
    () => "/Applications/Grok.app",
    () => "/Applications/Grok Bot.app",
    () => "/Applications/Grok Build.app",
    () => "/Applications/GrokBuild.app",
    () => join(HOME, ".grok", "sessions"),
    () => join(HOME, ".grok", "bin", "grok"),
  ],
  "doubao-desktop": [
    () => "/Applications/Doubao.app",
    () => "/Applications/豆包.app",
    () => join(APP_SUPPORT, "Doubao"),
  ],
  "cursor": [
    () => join(APP_SUPPORT, "Cursor"),
    () => "/Applications/Cursor.app",
  ],
  "cline": [
    () => join(APP_SUPPORT, "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks"),
    () => join(APP_SUPPORT, "Cursor", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks"),
    () => join(APP_SUPPORT, "Code", "User", "globalStorage", "rooveterinaryinc.roo-cline", "tasks"),
  ],
  "ollama": [
    () => join(HOME, ".ollama"),
    () => "/Applications/Ollama.app",
  ],
};

const WINDOWS_DETECT = {
  "chatgpt-desktop": [() => join(process.env.LOCALAPPDATA || "", "ChatGPT", "ChatGPT.exe")],
  "gemini-desktop": [
    () => join(process.env.LOCALAPPDATA || "", "Programs", "Gemini", "Gemini.exe"),
  ],
  "antigravity": [
    () => join(HOME, ".gemini", "antigravity", "brain"),
    () => join(process.env.LOCALAPPDATA || "", "Programs", "Antigravity", "Antigravity.exe"),
  ],
  "kimi-desktop": [() => join(process.env.LOCALAPPDATA || "", "Kimi", "Kimi.exe")],
  "deepseek-harness": [() => join(HOME, ".dsh")],
  "claude-desktop": [
    () => join(process.env.LOCALAPPDATA || "", "Claude", "Claude.exe"),
    () => join(process.env.LOCALAPPDATA || "", "AnthropicClaude", "claude.exe"),
    () => join(process.env.APPDATA || "", "Claude"),
  ],
  "codex": [() => join(HOME, ".codex")],
  "anthropic": [
    () => join(HOME, ".claude", "projects"),
    () => join(HOME, ".config", "claude", "projects"),
  ],
  "mimo-desktop": [
    () => join(process.env.LOCALAPPDATA || "", "Programs", "MiMo Desktop", "MiMo Desktop.exe"),
    () => join(process.env.LOCALAPPDATA || "", "MiMo Desktop", "MiMo Desktop.exe"),
    () => join(process.env.APPDATA || "", "mimocode"),
    () => join(HOME, ".mimocode"),
  ],
  "glm-desktop": [
    () => join(process.env.LOCALAPPDATA || "", "Programs", "ChatGLM", "ChatGLM.exe"),
    () => join(process.env.LOCALAPPDATA || "", "ChatGLM", "ChatGLM.exe"),
    () => join(process.env.LOCALAPPDATA || "", "Programs", "智谱清言", "智谱清言.exe"),
    () => join(process.env.APPDATA || "", "ChatGLM"),
  ],
  "grok-desktop": [
    () => join(process.env.LOCALAPPDATA || "", "Programs", "Grok", "Grok.exe"),
    () => join(process.env.LOCALAPPDATA || "", "Grok", "Grok.exe"),
    () => join(process.env.LOCALAPPDATA || "", "Programs", "Grok Build", "Grok Build.exe"),
    () => join(HOME, ".grok", "sessions"),
  ],
  "doubao-desktop": [
    () => join(process.env.LOCALAPPDATA || "", "Doubao", "Doubao.exe"),
    () => join(process.env.LOCALAPPDATA || "", "Programs", "Doubao", "Doubao.exe"),
    () => join(process.env.LOCALAPPDATA || "", "DoubaoWork", "DoubaoWork.exe"),
    () => join(process.env.APPDATA || "", "Doubao"),
  ],
  "cursor": [() => join(process.env.LOCALAPPDATA || "", "Programs", "cursor", "Cursor.exe")],
  "cline": [() => join(process.env.APPDATA || "", "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks")],
  "ollama": [() => join(HOME, ".ollama")],
};

const DETECT_TTL_MS = 30_000;
let detectCache = { at: 0, value: null };

export function detectInstalled() {
  const out = {};
  const detect = platform() === "win32" ? WINDOWS_DETECT : MAC_DETECT;
  for (const [source, paths] of Object.entries(detect)) {
    out[source] = paths.some((p) => { try { return existsSync(p()); } catch { return false; } });
  }
  return out;
}

/** 带 30s TTL 的安装探测缓存：/state 每秒轮询不再反复执行 ~18 次同步 existsSync */
export function detectInstalledCached(force = false) {
  const now = Date.now();
  if (!force && detectCache.value && now - detectCache.at < DETECT_TTL_MS) {
    return detectCache.value;
  }
  const value = detectInstalled();
  detectCache = { at: now, value };
  return value;
}

/** 从连接器数组收集「进程是否在运行」状态（仅进程类连接器暴露 running；其余来源为 null=未知） */
export function collectPresence(connectors) {
  const out = {};
  for (const c of connectors || []) {
    if (c.running !== undefined && c.running !== null) out[c.source] = c.running;
  }
  return out;
}

function iconFields(binding) {
  const { iconFile, iconVersion, iconCrop } = binding;
  const version = iconVersion ? `?v=${encodeURIComponent(iconVersion)}` : "";
  return {
    iconFile: iconFile ?? null,
    iconUrl: iconFile ? `/icon/custom/${encodeURIComponent(iconFile)}${version}` : null,
    iconCrop: iconCrop ?? null,
  };
}

export class AgentRegistry {
  constructor(root) {
    this.file = join(root, "config", "agents.json");
    this.view = "all";
    this.bindings = {};
    this.connectedSources = null;   // 组合根注入后非空
    try {
      this.bindings = JSON.parse(readFileSync(this.file, "utf8"));
    } catch { /* 首次运行 */ }
  }

  /** 绑定/解绑/正文采集开关/改色/改名/自定义图标 */
  update(source, { enabled, captureText, color, name, path, iconFile, iconCrop, anim } = {}, presence = null) {
    const cur = this.bindings[source] ?? {};
    if (enabled !== undefined) cur.enabled = !!enabled;
    if (captureText !== undefined) cur.captureText = !!captureText;
    if (color) cur.color = color;
    if (name) cur.name = String(name).slice(0, 60);
    if (iconFile !== undefined) {
      if (iconFile) {
        cur.iconFile = String(iconFile).slice(0, 200);
        cur.iconVersion = Math.max(Date.now(), (cur.iconVersion || 0) + 1);
      } else {
        delete cur.iconFile;
        delete cur.iconVersion;
      }
      if (iconFile && iconCrop) cur.iconCrop = iconCrop;
      else delete cur.iconCrop;
    }
    if (anim) cur.anim = String(anim).slice(0, 20);
    // 自定义客户端路径：空字符串 = 恢复自动探测
    if (typeof path === "string") {
      const p = path.trim();
      if (p) cur.path = p.slice(0, 400); else delete cur.path;
    }
    this.bindings[source] = cur;
    this._save();
    return this.agents(undefined, Date.now(), presence);
  }

  /**
   * 新增一个自定义客户端（下拉框里的「自定义」或用户自己命名的厂商）
   * @returns {string} 生成的 source id
   */
  createCustom({ name, color, path } = {}) {
    const label = String(name || "自定义客户端").trim().slice(0, 40) || "自定义客户端";
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
    let id = `custom-${slug || Date.now().toString(36)}`;
    let n = 2;
    while (this.bindings[id]) id = `custom-${slug || "x"}-${n++}`;
    this.bindings[id] = {
      enabled: true,
      captureText: false,
      custom: true,
      name: label,
      color: color || "#8B5CF6",
      path: String(path || "").slice(0, 400),
      anim: "ping",
    };
    this._save();
    return id;
  }

  /** 按已知插件 source id 一键注册为自定义客户端（保留原 source 标识，避免生成新 slug 脱节） */
  registerPluginSource(source, { name, color } = {}) {
    const clean = String(source || "").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 40);
    if (!clean) return null;
    if (VENDOR_PRESETS[clean]) {
      this.update(clean, { enabled: true });
      return clean;
    }
    if (!this.bindings[clean]) {
      const label = String(name || clean.replace(/^custom-/, "")).trim().slice(0, 40) || clean;
      this.bindings[clean] = {
        enabled: true,
        custom: true,
        name: label,
        color: color || "#38BDF8",
        path: "",
        anim: "ping",
      };
    } else {
      this.bindings[clean].enabled = true;
    }
    this._save();
    return clean;
  }

  /** 删除自定义客户端 */
  removeCustom(source) {
    const b = this.bindings[source];
    if (!b || !b.custom) return false;
    delete this.bindings[source];
    if (this.view === source) this.view = "all";
    this._save();
    return true;
  }

  /** 组合根注入：有连接器接入的来源集合（没有的来源在 UI 标注「未接入」） */
  setConnectedSources(list) { this.connectedSources = new Set(list); }

  setView(agent) { this.view = agent || "all"; return this.view; }

  _save() {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.bindings, null, 2));
    } catch (err) { console.error("[agents] save failed:", err.message); }
  }

  /**
   * 全量列表：预设 + 安装 + 绑定 + 实时状态
   * @param {Map} sourceStats 服务端来源统计
   * @param {number} now
   * @param {Object<string,boolean>} [presence] 进程运行状态（collectPresence 的产物）
   * @param {(source:string, now?:number) => boolean} [isBusy] 回合/工具是否仍在进行（store.isBusy）
   */
  agents(sourceStats, now = Date.now(), presence = null, isBusy = null, { refreshInstalled = false } = {}) {
    const installed = detectInstalledCached(refreshInstalled);
    const busyOf = (source) => {
      if (typeof isBusy !== "function") return false;
      try { return !!isBusy(source, now); } catch { return false; }
    };
    return Object.entries(VENDOR_PRESETS).map(([source, p]) => {
      const b = this.bindings[source] ?? {};
      const st = sourceStats?.get(source);
      const lastReal = st?.lastWorkAt || 0;   // 只看真实工作事件，避免 turn/start 这类 status 把状态打回空闲
      const busy = busyOf(source);
      return {
        source,
        name: b.name ?? p.name,
        short: p.short,
        icon: b.icon ?? p.icon ?? source,   // 同商标的厂商（ChatGPT/Codex）合并显示为一个图标
        color: b.color ?? p.color,
        anim: p.anim,
        installed: !!installed[source],
        // 未接线时（单元测试等）视为已接入，避免误标
        connected: this.connectedSources ? this.connectedSources.has(source) : true,
        running: presence?.[source] ?? null,   // null=无进程探测器或尚未探测
        // 安装检测只是展示；必须由用户逐项明确绑定，才允许启动任何连接器。
        enabled: b.enabled === true,
        captureText: b.captureText === true,
        // 回合/工具未结束也算思考中：长构建期间没有新会话行，只按 20s 事件窗口会误判成空闲
        thinking: now - lastReal < 20000 || busy,
        busy,
        events: st?.events ?? 0,
        agoMs: st ? now - st.lastEventAt : null,
        path: b.path ?? "",   // 控制台里可覆盖默认探测路径（重启服务生效）
        ...iconFields(b),
        custom: false,
      };
    }).concat(Object.entries(this.bindings)
      .filter(([src, b]) => b.custom && !VENDOR_PRESETS[src])
      .map(([source, b]) => {
        const st = sourceStats?.get(source);
        const lastReal = st?.lastWorkAt || 0;
        const busy = busyOf(source);
        return {
          source,
          name: b.name || source,
          short: (b.name || "AI").slice(0, 2).toUpperCase(),
          icon: source,
          color: b.color || "#8B5CF6",
          anim: b.anim || "ping",
          installed: true,
          connected: this.connectedSources ? this.connectedSources.has(source) : false,
          running: presence?.[source] ?? null,
          enabled: b.enabled === true,
          captureText: b.captureText === true,
          thinking: now - lastReal < 20000 || busy,
          busy,
          events: st?.events ?? 0,
          agoMs: st ? now - st.lastEventAt : null,
          path: b.path || "",
          ...iconFields(b),
          custom: true,
        };
      }));
  }
}
