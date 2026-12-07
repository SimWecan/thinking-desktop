/**
 * SQLite 轮询连接器：定期查询只增日志表，新行映射为事件。
 * 适用于 Codex (logs_2.sqlite) 等以 sqlite/WAL 落盘的 AI 软件。
 */

import { DatabaseSync } from "node:sqlite";
import { existsSync, statSync } from "node:fs";
import { Connector } from "./base.mjs";

export class SqlitePollConnector extends Connector {
  /**
   * @param {object} opts
   * @param {string} opts.source    来源标识
   * @param {string} opts.path      sqlite 文件路径
   * @param {string} opts.table     表名（需有自增 id 列）
   * @param {(row: object) => string|null} opts.mapType  行 → 事件类型；null 表示忽略
   * @param {(row: object) => object} [opts.payload]     行 → payload
   * @param {number} [opts.intervalMs]  轮询间隔，默认 2000
   * @param {number} [opts.maxBatch]    每轮最多上报条数，默认 20
   */
  constructor({ source, path, table, columns = "*", mapType, payload, intervalMs = 2000, maxBatch = 20 }) {
    super(source, "sqlite");
    this.path = path;
    this.table = table;
    if (!/^[a-zA-Z0-9_,\s*]+$/.test(columns)) throw new Error("invalid sqlite columns");
    this.columns = columns;
    this.mapType = mapType;
    this.payloadFn = payload ?? (() => ({}));
    this.intervalMs = intervalMs;
    this.maxBatch = maxBatch;
    this._lastId = 0;
    this._timer = null;
    this._db = null;
    this._stmt = null;
    this._ino = null;
  }

  _open() {
    this._close();
    this._ino = statSync(this.path).ino;
    this._db = new DatabaseSync(this.path, { readOnly: true });
    this._stmt = this._db.prepare(`SELECT ${this.columns} FROM ${this.table} WHERE id > ? ORDER BY id LIMIT ?`);
  }

  _close() {
    this._stmt = null;
    if (this._db) {
      try { this._db.close(); } catch {}
      this._db = null;
    }
  }

  start() {
    if (!existsSync(this.path)) {
      console.warn(`[${this.source}] db not found: ${this.path}`);
      return;
    }
    // 从最新位置开始，避免把历史日志全部 replay
    this._open();
    const r = this._db.prepare(`SELECT MAX(id) AS m FROM ${this.table}`).get();
    this._lastId = r?.m ?? 0;

    this._timer = setInterval(() => this._poll(), this.intervalMs);
    this._timer.unref?.();
    console.log(`[${this.source}] polling ${this.path} (from id=${this._lastId})`);
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this._close();
  }

  _poll() {
    try {
      const ino = statSync(this.path).ino;
      const rotated = this._ino !== null && ino !== this._ino;
      if (!this._db || !this._stmt || rotated) {
        this._open();
        if (rotated) this._lastId = 0;   // 日志库轮换后自增 id 重新起算，不能沿用旧库高水位
      }
      const rows = this._stmt.all(this._lastId, this.maxBatch);
      for (const row of rows) {
        this._lastId = Math.max(this._lastId, row.id);
        const type = this.mapType(row);
        if (type) this.emit({ type, payload: this.payloadFn(row) });
      }
    } catch (err) {
      if (!String(err.message).includes("busy")) {
        console.warn(`[${this.source}] poll error: ${err.message}`);
        this._close();
      }
    }
  }
}
