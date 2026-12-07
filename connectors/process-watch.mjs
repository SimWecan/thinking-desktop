/**
 * 进程守护连接器：定期检查某个 AI 桌面端是否在运行，状态变化即上报。
 * 适用于活动数据不落盘（或落盘为二进制库）的桌面应用，如 Gemini / ChatGPT 桌面版。
 */

import { Connector } from "./base.mjs";
import { getProcessesAsync, hasProcess } from "./ps-sample.mjs";

export class ProcessWatchConnector extends Connector {
  /**
   * @param {object} opts
   * @param {string} opts.source       来源标识
   * @param {string|string[]} opts.processName  进程名或候选进程名数组（如 "Gemini" 或 ["Gemini", "Antigravity", "agy"]）
   * @param {number} [opts.intervalMs] 默认 3000
   */
  constructor({ source, processName, intervalMs = 3000 }) {
    super(source, "process");
    this.processNames = Array.isArray(processName) ? processName : [processName];
    this.processName = this.processNames.join(" | ");
    this.intervalMs = intervalMs;
    this._running = null; // null=未知
    this._timer = null;
  }

  /** 进程是否在运行（null=尚未探测到）；UI 据此区分「没在思考」和「软件没开」 */
  get running() { return this._running; }

  start() {
    this._timer = setInterval(() => { this._check(); }, this.intervalMs);
    this._timer.unref?.();
    this._check();
    console.log(`[${this.source}] watching process "${this.processName}"`);
  }

  stop() { if (this._timer) clearInterval(this._timer); this._timer = null; }

  async _check() {
    // 复用共享进程快照（异步不阻塞事件循环）：进程名取 comm 的 basename
    const list = await getProcessesAsync();
    if (!this._timer && this._running !== null) return;
    const running = this.processNames.some((n) => hasProcess(list, n));
    try {
      if (this._running === null) {
        this._running = running;
        this.emit({ type: "status", payload: { running, note: "initial" } });
        return;
      }
      if (running !== this._running) {
        this._running = running;
        this.emit({
          type: "status",
          payload: { running, note: running ? "app launched" : "app quit" },
        });
      }
    } catch { /* 忽略瞬时错误 */ }
  }
}
