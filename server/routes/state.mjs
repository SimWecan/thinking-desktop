/** /state 与 SSE hello 共用快照。只有展开看板才按本次视图汇总明细。 */
import { collectPresence } from "../agents.mjs";

export function panelSnapshot(s, { store, usageAnalyzer, connectorsOff }) {
  const agents = s.agents.filter((a) => a.enabled && (s.view === "all" || a.source === s.view));
  const selected = new Set(agents.map((a) => a.source));
  const inView = (item) => selected.has(item.source);
  const test = !!(s.testPaused || s.hasTestData || connectorsOff);

  const series = new Array(60).fill(0);
  let recent = 0, events = 0;
  for (const a of agents) {
    events += a.events;
    recent += s.bySource[a.source] || 0;
    const counts = s.agentSeries[a.source];
    if (counts) for (let i = 0; i < series.length; i++) series[i] += counts[i] || 0;
  }

  // 先按来源统计全部调用，再取前五。旧版只有全局次数，不能归到任何一个客户端。
  let toolCalls = 0, incomplete = false;
  const tools = [];
  for (const tool of store.toolCounts.values()) {
    let count = 0, attributed = 0;
    for (const [source, n] of Object.entries(tool.bySource || {})) {
      attributed += n;
      if (selected.has(source)) count += n;
    }
    if (attributed < tool.count) incomplete = true;
    toolCalls += count;
    if (count) tools.push({ name: tool.name, count });
  }
  tools.sort((a, b) => b.count - a.count);

  // 与控制台今日账本使用同一分析器和文件缓存。扫描失败只展示采集值，并标注口径。
  let ledger = s.usage;
  if (!test && agents.length && usageAnalyzer) {
    try {
      ledger = usageAnalyzer.analyze({ date: s.date, scope: "bound", liveUsage: s.usage.bySource });
    } catch { /* 保留采集值 */ }
  }
  const rows = agents.map((a) => ledger.bySource[a.source]).filter((r) => r?.total > 0);
  const sum = (key) => rows.reduce((n, r) => n + r[key], 0);
  const prompt = sum("input") + sum("cacheRead");
  // 账本先汇总再舍入。全量视图直接取其结果，避免分项舍入后再相加产生偏差。
  const complete = Object.keys(ledger.bySource).every((source) => selected.has(source));
  const usage = rows.length ? {
    total: complete ? ledger.totalTokens : sum("total"), measured: rows.length,
    estimated: rows.some((r) => r.method === "estimated" || r.method === "hybrid" || r.estimatedTurns > 0),
    cacheRate: prompt > 0 ? (complete ? ledger.cacheHitRate : Math.round(sum("cacheRead") / prompt * 1000) / 1000) : null,
    symbol: ledger.currencySymbol, cost: complete ? ledger.estCost : sum("estCost"),
    analyzedAt: ledger.analyzedAt || null,
  } : null;

  // 仅取当日、同视图的最近记录。独立弹窗隐藏期间也可能换视图、断开 SSE 或恢复测试前的快照。
  const midnight = new Date(s.now).setHours(0, 0, 0, 0);
  const textSources = new Set(agents.filter((a) => a.captureText).map((a) => a.source));
  const texts = store.textBacklog.filter((t) => textSources.has(t.source) && t.ts >= midnight && t.ts <= s.now && (!t.test || test))
    .sort((a, b) => a.ts - b.ts).slice(-12)
    .map(({ source, ts, text, workspace }) => ({ source, ts, text: String(text).slice(-800), workspace }));
  return {
    test, events, rate: recent / s.rateWindowSec, series, toolCalls, incomplete, tools: tools.slice(0, 5),
    usage, texts, captureText: textSources.size > 0, waiting: s.waitingInputs.filter(inView), sessions: s.activeSessions.filter(inView).slice(0, 8),
  };
}

export function register(router, ctx) {
  router.add("GET", "/state", ({ res, query }) => {
    const panel = query.get("panel") === "1";
    const s = ctx.store.state({ agents: ctx.agents, ui: ctx.ui.get(), presence: collectPresence(ctx.connectors), panel });
    if (panel) {
      s.panel = panelSnapshot(s, ctx);
      s.activeSessions = s.activeSessions.slice(0, 16);
    }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(s));
  });
}
