/**
 * SqlitePollConnector 单元测试：增量消费 + 文件轮换（inode 变化）后重置 _lastId。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SqlitePollConnector } from "../connectors/sqlite-poll.mjs";

function initDb(file, rows = []) {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, level TEXT, target TEXT)");
  const ins = db.prepare("INSERT INTO logs (level, target) VALUES (?, ?)");
  for (const [level, target] of rows) ins.run(level, target);
  db.close();
}

test("SqlitePollConnector：启动跳历史、增量消费，且日志轮换后重置 _lastId 不丢事件", () => {
  const dir = mkdtempSync(join(tmpdir(), "td-sqlite-"));
  const file = join(dir, "logs_2.sqlite");
  try {
    initDb(file, [
      ["INFO", "history-1"],
      ["INFO", "history-2"],
      ["INFO", "history-3"],
    ]);

    const got = [];
    const c = new SqlitePollConnector({
      source: "codex",
      path: file,
      table: "logs",
      columns: "id, level, target",
      mapType: (r) => (r.level === "ERROR" ? "error" : "thought"),
      payload: (r) => ({ target: r.target }),
    });
    c.onEvent = (e) => got.push(e);
    try {
      c.start();
      assert.equal(c._db, null, "start 完成后不得残留打开的数据库句柄（Windows 文件锁保护）");
      c._poll();
      assert.equal(c._db, null, "_poll 完成后必须释放数据库句柄");
      assert.equal(got.length, 0, "启动前历史行不应回放");

      // 正常追加第 4 行
      const db1 = new DatabaseSync(file);
      db1.prepare("INSERT INTO logs (level, target) VALUES (?, ?)").run("INFO", "live-4");
      db1.close();
      c._poll();
      assert.equal(got.length, 1);
      assert.equal(got[0].payload.target, "live-4");

      // 模拟真实日志轮换：旧库改名归档（rename 兼容 Windows 文件占用），原位建新库（新文件 ID，id 从 1 起算）
      renameSync(file, file + ".rotated-old");
      initDb(file, [["ERROR", "rotated-1"]]);
      c._poll();
    } finally {
      // 任何断言失败都先关闭数据库句柄，避免 Windows 目录删除 EPERM 掩盖真实断言结果
      try { c.stop(); } catch {}
    }

    assert.equal(got.length, 2, "轮换后 id=1 的新行不应被旧 _lastId=4 吞掉");
    assert.equal(got[1].type, "error");
    assert.equal(got[1].payload.target, "rotated-1");
  } finally {
    // Windows 上 SQLite 关闭/杀毒扫描后句柄释放有毫秒级延迟，允许有限重试防瞬时 EPERM
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
