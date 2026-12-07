/** routes/stats.mjs — 今日统计导出/导入（e2e 测试前后备份还原用）+ 历史用量账本 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { summarizeUsage, loadCustomPricing } from "../pricing.mjs";

export function register(router, ctx) {
  const { store, root } = ctx;

  router.add("GET", "/stats", ({ res }) => {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(store.statsSnapshot()));
  });

  router.add("GET", "/stats/history", ({ res, query }) => {
    const days = Math.min(30, Math.max(1, parseInt(query.get("days") || "7", 10) || 7));
    const custom = loadCustomPricing(root);
    const today = store.statsSnapshot();
    const out = [];
    const map = new Map();
    try {
      for (const f of readdirSync(join(root, "data"))) {
        const m = f.match(/^stats-(\d{4}-\d{2}-\d{2})\.json$/);
        if (!m) continue;
        try {
          const d = JSON.parse(readFileSync(join(root, "data", f), "utf8"));
          map.set(m[1], d);
        } catch {}
      }
    } catch {}
    map.set(today.date, today);
    const dates = [...map.keys()].sort().slice(-days);
    for (const date of dates) {
      const d = map.get(date) || {};
      const sum = summarizeUsage(d.usage || {}, custom);
      out.push({
        date,
        totalEvents: Number(d.totalEvents) || 0,
        ...sum,
      });
    }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ days: out }));
  });

  router.add("POST", "/stats", async ({ res, readJson }) => {
    const d = await readJson();
    if (!d || (d.date && d.date !== store.statsSnapshot().date)) { res.writeHead(400).end("date mismatch"); return; }
    // 直接经 loadStats 的逆操作回填各 Map（与 v1 行为一致：合并而非清零校验）
    const snap = {
      date: d.date,
      totalEvents: Number(d.totalEvents) || 0,
      tools: d.tools || {},
      sources: d.sources || {},
      tokens: d.tokens || {},
      usage: d.usage || {},
    };
    store.restoreStats(snap);
    store.saveStats();
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
}
