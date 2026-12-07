/**
 * Ollama 本地模型连接器：轮询本机回环接口 `/api/ps`（不触碰外网），
 * 检测正在推理/驻留显存的模型，输出 status（running 1/0）与 token（上下文窗口）事件。
 */

import { Connector } from "./base.mjs";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 11434;
const DEFAULT_BASE_URL = `http://${DEFAULT_HOST}:${DEFAULT_PORT}`;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** 仅允许本机回环 http(s) 地址，防止配置误填文件夹或非本机 URL 触发外网请求/SSRF */
export function normalizeOllamaBaseUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return DEFAULT_BASE_URL;
  try {
    const u = new URL(s);
    if ((u.protocol === "http:" || u.protocol === "https:") && LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) {
      return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
    }
  } catch { /* 非法 URL */ }
  return DEFAULT_BASE_URL;
}

export function summarizeOllamaPs(json, prev = { activeModels: new Set() }) {
  const models = Array.isArray(json?.models) ? json.models : [];
  const next = new Set();
  const events = [];

  for (const m of models) {
    const name = String(m?.name || m?.model || "").trim();
    if (!name) continue;
    next.add(name);
    if (!prev.activeModels.has(name)) {
      events.push({ type: "status", session: name, payload: { running: 1 } });
    }
    const win = Number(m?.context_length) || Number(m?.details?.context_length) || null;
    events.push({
      type: "token",
      session: name,
      payload: {
        model: name,
        window: win,
        used: null,
        snapshot: true,
      },
    });
  }

  for (const oldName of prev.activeModels) {
    if (!next.has(oldName)) {
      events.push({ type: "status", session: oldName, payload: { running: 0 } });
    }
  }

  return { events, activeModels: next };
}

export class OllamaConnector extends Connector {
  constructor({ source = "ollama", baseUrl = DEFAULT_BASE_URL, intervalMs = 2500, idleBackoffMs = 10000 } = {}) {
    super(source, "local-llm");
    this.baseUrl = normalizeOllamaBaseUrl(baseUrl);
    if (baseUrl && this.baseUrl === DEFAULT_BASE_URL && String(baseUrl).replace(/\/+$/, "") !== DEFAULT_BASE_URL) {
      console.warn(`[${source}] 拒绝非本机 Ollama 地址，已回退默认回环地址: ${DEFAULT_BASE_URL}`);
    }
    this.intervalMs = intervalMs;
    this.idleBackoffMs = idleBackoffMs;
    this._timer = null;
    this._busy = false;
    this._activeModels = new Set();
  }

  start() {
    this._schedule(200);
    console.log(`[${this.source}] polling ${this.baseUrl}/api/ps`);
  }

  stop() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
  }

  _schedule(ms) {
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => this._poll(), ms);
    this._timer.unref?.();
  }

  async _poll() {
    if (this._busy) return;
    this._busy = true;
    let nextDelay = this.intervalMs;
    let t = null;
    try {
      const ac = new AbortController();
      t = setTimeout(() => ac.abort(), 1500);
      const res = await fetch(`${this.baseUrl}/api/ps`, { signal: ac.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const { events, activeModels } = summarizeOllamaPs(json, { activeModels: this._activeModels });
      this._activeModels = activeModels;
      for (const ev of events) this.emit(ev);
    } catch {
      nextDelay = this.idleBackoffMs;
      if (this._activeModels.size > 0) {
        for (const name of this._activeModels) {
          this.emit({ type: "status", session: name, payload: { running: 0 } });
        }
        this._activeModels.clear();
      }
    } finally {
      if (t) clearTimeout(t);
      this._busy = false;
      if (this._timer !== null) this._schedule(nextDelay);
    }
  }
}
