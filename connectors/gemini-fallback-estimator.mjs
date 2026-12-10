/**
 * gemini-fallback-estimator.mjs — Gemini 普通聊天二级/三级兜底用量估算器
 *
 * 严格遵守非逆向原则：绝不解密任何加密文件、绝不探测私有协议，仅利用本机已产生的合法事件信号：
 *   - Tier 2（已授权正文文本）：当用户显式开启 captureText + AX 读屏或浏览器扩展并收到 gemini-desktop text 时，
 *     按文本长度逆向估算 Token（model: "gemini-chat-text"）。
 *   - Tier 3（独立进程活动回合）：当 ChatInfo2.store 未落盘且无 AX 文本、同时 Antigravity 处于空闲（>=20s 无工作事件）时，
 *     识别 Gemini 主进程持续 >=3s、峰值 >=12%、均值 >=8.5% CPU 的独立生成回合，回合结束后按时长保守估算一轮消耗
 *     （model: "gemini-chat-activity"）。
 *   - 防双计与防误报：
 *     1) 若 Antigravity 在 20s 内活跃，彻底丢弃 CPU 回合（避免把 Gemini.app 渲染 Antigravity 界面误算为普通聊天）；
 *     2) 若 Tier 1（ChatInfo2.store / ~/.gemini/tasks）在 25s 内已产出 token，自动让位不重复计数。
 */

import { estimateTokensFromText } from "../server/usage-analyzer.mjs";

const AG_QUIET_MS = 20_000;
const DIRECT_TOKEN_SUPPRESS_MS = 25_000;
const BURST_SETTLE_MS = 5_500;
const CTX_RESET_IDLE_MS = 30 * 60_000;

export class GeminiFallbackEstimator {
  constructor({ source = "gemini-desktop", onEmit = null } = {}) {
    this.source = source;
    this.onEmit = onEmit;
    this._lastAgWorkAt = 0;
    this._lastDirectTokenAt = 0;
    this._burst = null;        // { startTs, lastTs, samples, sumCpu, maxCpu }
    this._pendingText = "";
    this._pendingTextAt = 0;
    this._priorCtx = 1600;
    this._seenTurns = 0;
    this._lastTurnAt = 0;
  }

  _resetCtxIfStale(now) {
    if (this._lastTurnAt > 0 && now - this._lastTurnAt > CTX_RESET_IDLE_MS) {
      this._priorCtx = 1600;
      this._seenTurns = 0;
    }
  }

  _buildTurn(outputTok, model, ts) {
    this._resetCtxIfStale(ts);
    const output = Math.max(32, Math.round(outputTok));
    const cacheRatio = this._seenTurns === 0 ? 0 : 0.78;
    const cacheRead = Math.round(this._priorCtx * cacheRatio);
    const freshPrior = Math.max(0, this._priorCtx - cacheRead);
    const input = freshPrior + Math.max(80, Math.round(output * 0.18));
    this._priorCtx = Math.min(200_000, this._priorCtx + input + output);
    this._seenTurns += 1;
    this._lastTurnAt = ts;
    return {
      source: this.source,
      type: "token",
      ts,
      payload: {
        model,
        input,
        cacheRead,
        output,
        method: "estimated",
      },
    };
  }

  /** Antigravity 产生真实工作事件时立刻标记并清掉未闭合的 CPU 回合，防止主壳渲染误算 */
  noteAntigravityWork(ts = Date.now()) {
    if (ts > this._lastAgWorkAt) this._lastAgWorkAt = ts;
    this._burst = null;
  }

  /** Tier 1（ChatInfo2.store / tasks 目录）或外部插件已直接上报 token 时抑制兜底估算 */
  noteDirectToken(ts = Date.now()) {
    if (ts > this._lastDirectTokenAt) this._lastDirectTokenAt = ts;
    this._burst = null;
    this._pendingText = "";
    this._pendingTextAt = 0;
  }

  /** Tier 2：收到已授权的 gemini-desktop text 事件（AX 读屏 / 浏览器扩展） */
  onGeminiText(text, ts = Date.now()) {
    if (!text || typeof text !== "string") return;
    if (ts - this._lastDirectTokenAt < DIRECT_TOKEN_SUPPRESS_MS) return;
    this._pendingText = this._pendingText ? `${this._pendingText}\n${text}` : text;
    if (!this._pendingTextAt) this._pendingTextAt = ts;
    // 若已累积足够长或经过 8s，先结算一次
    if (this._pendingText.length >= 2400 || (ts - this._pendingTextAt >= 8_000)) {
      this._flushText(ts);
    }
  }

  _flushText(now) {
    if (!this._pendingText) return;
    const txt = this._pendingText;
    this._pendingText = "";
    this._pendingTextAt = 0;
    if (now - this._lastDirectTokenAt < DIRECT_TOKEN_SUPPRESS_MS) return;
    const outTok = estimateTokensFromText(txt);
    if (outTok < 16) return;
    this._burst = null; // 已有文本估算，无需再触发 Tier 3 CPU 估算
    this.onEmit?.(this._buildTurn(outTok, "gemini-chat-text", now));
  }

  /** Tier 3：收到 ProcessActivityConnector 的 cpu 采样 thought */
  onGeminiCpuThought(cpu, ts = Date.now()) {
    const v = Number(cpu);
    if (!Number.isFinite(v) || v <= 0) return;

    // Antigravity 刚活跃过（20s 内）→ Gemini.app 正在渲染 Antigravity 界面，忽略
    if (ts - this._lastAgWorkAt < AG_QUIET_MS) {
      this._burst = null;
      return;
    }
    // Tier 1 刚直接记过账 → 不双计
    if (ts - this._lastDirectTokenAt < DIRECT_TOKEN_SUPPRESS_MS) {
      this._burst = null;
      return;
    }

    if (this._burst && ts - this._burst.lastTs > BURST_SETTLE_MS) {
      this._finalizeBurst(this._burst.lastTs + 1000);
    }
    if (!this._burst) {
      this._burst = { startTs: ts, lastTs: ts, samples: 1, sumCpu: v, maxCpu: v };
    } else {
      this._burst.lastTs = ts;
      this._burst.samples += 1;
      this._burst.sumCpu += v;
      if (v > this._burst.maxCpu) this._burst.maxCpu = v;
    }
  }

  /** Gemini 活动回落到空闲状态，尝试结算当前独立回合 */
  onGeminiIdle(ts = Date.now()) {
    this._flushText(ts);
    this._finalizeBurst(ts);
  }

  /** 周期性检查已沉降的独立回合 / 文本缓冲 */
  tick(now = Date.now()) {
    if (this._pendingText && now - this._pendingTextAt >= 4_500) {
      this._flushText(now);
    }
    if (this._burst && now - this._burst.lastTs >= BURST_SETTLE_MS) {
      this._finalizeBurst(now);
    }
  }

  _finalizeBurst(now) {
    const b = this._burst;
    this._burst = null;
    if (!b) return;
    if (now - this._lastAgWorkAt < AG_QUIET_MS || b.startTs - this._lastAgWorkAt < AG_QUIET_MS) return;
    if (this._lastDirectTokenAt >= b.startTs - 5_000) return;

    const durationMs = Math.max(0, b.lastTs - b.startTs);
    const avgCpu = b.sumCpu / Math.max(1, b.samples);
    // 严格门控：至少 3 次连续活跃采样、持续 >=3s、峰值 >=12%、均值 >=8.5%
    if (b.samples < 3 || durationMs < 3_000 || b.maxCpu < 12 || avgCpu < 8.5) return;

    const activeSec = Math.max(2, Math.min(100, durationMs / 1000));
    const outputTok = Math.max(180, Math.min(4500, Math.round(activeSec * 45)));
    this.onEmit?.(this._buildTurn(outputTok, "gemini-chat-activity", now));
  }
}
