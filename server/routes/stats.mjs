/** routes/stats.mjs — 今日统计导出/导入 + 客户端输出文件逆向 Token 用量分析（今日/本周/近7日/本月）+ 热力图历史账本 */
import { readdirSync, readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import {
  summarizeUsage,
  loadCustomPricing,
  loadPricingConfig,
  savePricingConfig,
  defaultRateFor,
  rateFor,
  currencySymbol,
  normalizePricingConfig,
  normalizeEffectiveDate,
  pricingForDate,
  BASELINE_EFFECTIVE_DATE,
} from "../pricing.mjs";
import { recentDateKeys, weekStartDayKey, monthDateKeys, localDayKey, aggregateDaySummaries } from "../usage-analyzer.mjs";

function loadDayStatsFile(root, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) return null;
  try {
    return JSON.parse(readFileSync(join(root, "data", `stats-${date}.json`), "utf8"));
  } catch {
    return null;
  }
}

/**
 * 将逆向分析出的每日用量非破坏性同步回 data/stats-YYYY-MM-DD.json，
 * 若为当日统计则同步合并回填 store 内存，避免后续 store.saveStats() 空内存覆盖冲空当日账本。
 */
function syncStatsLedger(root, dayResults = [], store = null) {
  const syncedDates = [];
  const todayKey = store?.statsSnapshot?.()?.date || localDayKey();
  for (const day of dayResults) {
    if (!day || !day.date || !(day.totalTokens > 0)) continue;
    const existing = loadDayStatsFile(root, day.date) || {
      date: day.date,
      totalEvents: 0,
      tools: {},
      sources: {},
      tokens: {},
      usage: {},
    };
    const nextUsage = { ...(existing.usage || {}) };
    let changed = false;
    // 若已切换为独立 antigravity 通道，清理旧 stats 文件中重复归在 gemini-desktop 下的 gemini-antigravity 历史项
    if (day.bySource?.antigravity && nextUsage["gemini-desktop"]?.model === "gemini-antigravity" && !day.bySource["gemini-desktop"]) {
      delete nextUsage["gemini-desktop"];
      changed = true;
    }
    for (const [src, u] of Object.entries(day.bySource || {})) {
      const prev = nextUsage[src];
      const prevTot = prev ? ((Number(prev.input) || 0) + (Number(prev.cacheRead) || 0) + (Number(prev.output) || 0)) : 0;
      const newTot = (Number(u.input) || 0) + (Number(u.cacheRead) || 0) + (Number(u.output) || 0);
      if (u.origin === "file" || u.origin === "merged" || newTot > prevTot || (newTot > 0 && newTot === prevTot && !prev?.method && u.method)) {
        const same = prev
          && prev.input === Math.max(0, Number(u.input) || 0)
          && prev.cacheRead === Math.max(0, Number(u.cacheRead) || 0)
          && prev.output === Math.max(0, Number(u.output) || 0)
          && prev.turns === Math.max(0, Number(u.turns) || 0)
          && prev.method === u.method;
        if (!same) {
          nextUsage[src] = {
            input: Math.max(0, Number(u.input) || 0),
            cacheRead: Math.max(0, Number(u.cacheRead) || 0),
            output: Math.max(0, Number(u.output) || 0),
            turns: Math.max(0, Number(u.turns) || 0),
            model: u.model || prev?.model || null,
            ...(u.method ? { method: u.method } : {}),
            ...(u.exactTurns != null ? { exactTurns: u.exactTurns } : {}),
            ...(u.estimatedTurns != null ? { estimatedTurns: u.estimatedTurns } : {}),
            ...(u.filesScanned != null ? { filesScanned: u.filesScanned } : {}),
          };
          changed = true;
        }
      }
    }
    if (day.date === todayKey) {
      store?.mergeUsage?.(day.date, nextUsage);
    }
    if (changed) {
      try {
        const dataDir = join(root, "data");
        mkdirSync(dataDir, { recursive: true });
        const target = join(dataDir, `stats-${day.date}.json`);
        const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
        writeFileSync(tmp, JSON.stringify({ ...existing, usage: nextUsage }));
        renameSync(tmp, target);
        syncedDates.push(day.date);
      } catch { /* 写盘失败不影响响应 */ }
    }
  }
  return syncedDates;
}

export function register(router, ctx) {
  const { store, root, usageAnalyzer, agents } = ctx;

  // 客户端热力图显示账号服务的日汇总。人工录入的显示值独立保存，禁止混入本机用量或费用。
  const referenceFile = join(root, "data", "codex-heatmap.json");
  function references() {
    try {
      const rows = JSON.parse(readFileSync(referenceFile, "utf8"));
      if (!rows || typeof rows !== "object" || Array.isArray(rows)) throw Error("invalid reference file");
      return rows;
    } catch (err) {
      if (err.code === "ENOENT") return {};
      throw err;
    }
  }
  router.add("POST", "/stats/codex-heatmap", async ({ res, readJson }) => {
    const { date, tokens } = await readJson() || {};
    const parsed = new Date(date + "T00:00:00Z");
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(+parsed)
        || parsed.toISOString().slice(0, 10) !== date || date > localDayKey()
        || (tokens !== null && (!Number.isSafeInteger(tokens) || tokens < 0))) {
      res.writeHead(400).end("invalid date or token count");
      return;
    }
    try {
      const rows = references();
      if (tokens === null) delete rows[date];
      else rows[date] = tokens;
      mkdirSync(join(root, "data"), { recursive: true });
      writeFileSync(referenceFile + ".tmp", JSON.stringify(rows), { mode: 0o600 });
      renameSync(referenceFile + ".tmp", referenceFile);
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
    } catch { res.writeHead(500).end("cannot save reference"); }
  });

  function buildPricingPayload() {
    const cfg = loadPricingConfig(root);
    const seen = new Set();
    const clients = [];
    const agentList = agents?.agents ? agents.agents(store.sourceStats, Date.now(), {}, store.isBusy) : [];

    // 优先列出所有已启用/已连接/自定义的 AI 客户端
    for (const a of agentList) {
      if (!a?.source) continue;
      if (!a.enabled && !a.connected && !a.custom && !cfg.rates[a.source]) continue;
      seen.add(a.source);
      const def = defaultRateFor(a.name || "", a.source);
      const eff = cfg.rates[a.source]
        ? { ...cfg.rates[a.source], isCustom: true }
        : { ...def, isCustom: false };
      clients.push({
        source: a.source,
        name: a.name || a.source,
        color: a.color || "#93c5fd",
        enabled: !!a.enabled,
        connected: !!a.connected,
        custom: !!a.custom,
        defaultRate: def,
        effectiveRate: eff,
      });
    }

    // 补充今日已出现用量或已有自定义定价但未在预设表中的来源（如 MCP / 浏览器扩展来源）
    const todaySnap = store.statsSnapshot();
    const extraSources = new Set([
      ...Object.keys(cfg.rates || {}),
      ...Object.keys(todaySnap.usage || {}),
    ]);
    for (const src of extraSources) {
      if (seen.has(src)) continue;
      seen.add(src);
      const def = defaultRateFor("", src);
      const eff = rateFor("", src, cfg);
      clients.push({
        source: src,
        name: src,
        color: "#93c5fd",
        enabled: true,
        connected: false,
        custom: true,
        defaultRate: def,
        effectiveRate: eff,
      });
    }

    return {
      currency: cfg.currency,
      currencySymbol: currencySymbol(cfg.currency),
      usdToCny: cfg.usdToCny,
      rates: cfg.rates,
      rateSchedule: cfg.rateSchedule || [],
      clients,
    };
  }

  function loadAllStatsMap() {
    const today = store.statsSnapshot();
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
    return { today, map };
  }

  function computeUsage({ date = "", scope = "bound", refresh = false } = {}) {
    const today = store.statsSnapshot();
    const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || "")) ? String(date) : today.date;
    const saved = targetDate === today.date ? today : (loadDayStatsFile(root, targetDate) || {});
    const liveUsage = saved.usage || {};
    if (usageAnalyzer) {
      return usageAnalyzer.analyze({ date: targetDate, scope, refresh, liveUsage });
    }
    const custom = loadCustomPricing(root);
    return {
      date: targetDate,
      scope: scope === "all" ? "all" : "bound",
      analyzedAt: Date.now(),
      durationMs: 0,
      totalFilesScanned: 0,
      ...summarizeUsage(liveUsage, custom, { date: targetDate }),
    };
  }

  async function computeWindow({ days = 7, scope = "bound", refresh = false, sync = false, includeMonth = false, month = "" } = {}) {
    const { today, map } = loadAllStatsMap();
    const liveUsageByDate = {};
    for (const [d, doc] of map.entries()) liveUsageByDate[d] = doc?.usage || {};
    const normScope = scope === "all" ? "all" : "bound";
    const wantMonth = !!includeMonth || /^\d{4}-\d{2}$/.test(String(month || "").trim());

    let result;
    if (typeof usageAnalyzer?.analyzeWindowAsync === "function") {
      result = await usageAnalyzer.analyzeWindowAsync({ days, scope: normScope, refresh, liveUsageByDate, includeMonth: wantMonth, month });
    } else if (typeof usageAnalyzer?.analyzeWindow === "function") {
      result = usageAnalyzer.analyzeWindow({ days, scope: normScope, refresh, liveUsageByDate, includeMonth: wantMonth, month });
    } else {
      const custom = loadCustomPricing(root);
      const dates = recentDateKeys(days);
      const weekStart = weekStartDayKey();
      const todayKey = localDayKey();
      const dayItems = dates.map((d) => ({
        date: d,
        ...summarizeUsage(liveUsageByDate[d] || {}, custom, { date: d }),
      }));
      const weekItems = dayItems.filter((x) => x.date >= weekStart);
      result = {
        scope: normScope,
        days: dayItems,
        today: dayItems[dayItems.length - 1],
        week: aggregateDaySummaries(weekItems, custom),
        summary7d: aggregateDaySummaries(dayItems, custom),
      };
      if (wantMonth) {
        const { monthKey, dates: mDates } = monthDateKeys(month);
        const monthDays = mDates.map((d) => ({
          date: d,
          scope: normScope,
          future: d > todayKey,
          ...summarizeUsage(d <= todayKey ? (liveUsageByDate[d] || {}) : {}, custom, { date: d }),
        }));
        const activeMonth = monthDays.filter((x) => !x.future);
        const monthAgg = aggregateDaySummaries(activeMonth, custom);
        result.monthKey = monthKey;
        result.month = {
          ...monthAgg,
          monthKey,
          startDate: monthAgg.startDate || mDates[0] || "",
          endDate: monthAgg.endDate || mDates[mDates.length - 1] || "",
        };
        result.monthDays = monthDays;
      }
    }

    const enrichedDays = result.days.map((d) => ({
      ...d,
      totalEvents: Number(map.get(d.date)?.totalEvents) || 0,
    }));
    const enrichedMonthDays = Array.isArray(result.monthDays)
      ? result.monthDays.map((d) => ({ ...d, totalEvents: Number(map.get(d.date)?.totalEvents) || 0 }))
      : undefined;
    const syncedDates = (sync && !usageAnalyzer?.connectorsOff) ? syncStatsLedger(root, enrichedDays, store) : [];
    let codexHeatmap = {};
    if (enrichedMonthDays) {
      try {
        const refs = references();
        for (const { date } of enrichedMonthDays) {
          if (Number.isSafeInteger(refs[date]) && refs[date] >= 0) codexHeatmap[date] = refs[date];
        }
      } catch { codexHeatmap = null; }
    }
    return {
      ...result,
      days: enrichedDays,
      ...(enrichedMonthDays ? { monthDays: enrichedMonthDays, codexHeatmap } : {}),
      today: enrichedDays[enrichedDays.length - 1] || result.today,
      syncedDates,
    };
  }

  router.add("GET", "/stats", ({ res }) => {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(store.statsSnapshot()));
  });

  router.add("GET", "/stats/usage", ({ res, query }) => {
    const date = query.get("date") || "";
    const scope = query.get("scope") === "all" ? "all" : "bound";
    const refresh = query.get("refresh") === "1" || query.get("refresh") === "true";
    const result = computeUsage({ date, scope, refresh });
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(result));
  });

  router.add("POST", "/stats/analyze", async ({ res, readJson }) => {
    const body = (await readJson()) || {};
    const scope = body.scope === "all" ? "all" : "bound";
    const days = Math.min(31, Math.max(1, parseInt(body.days || "7", 10) || 7));
    const sync = body.sync !== false;
    const includeMonth = body.includeMonth === true || body.includeMonth === 1 || body.includeMonth === "1";
    const month = typeof body.month === "string" ? body.month.trim() : "";
    const win = await computeWindow({ days, scope, refresh: true, sync, includeMonth, month });
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, ...win.today, ...win }));
  });

  router.add("GET", "/stats/pricing", ({ res }) => {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(buildPricingPayload()));
  });

  router.add("POST", "/stats/pricing", async ({ res, readJson }) => {
    const body = (await readJson()) || {};
    const current = loadPricingConfig(root);
    const currency = body.currency ?? current.currency;
    const usdToCny = body.usdToCny ?? current.usdToCny;
    const hasRates = Boolean(body.rates && typeof body.rates === "object" && !Array.isArray(body.rates));
    const rawEffective = String(body.effectiveFrom ?? "").trim();
    const effectiveFrom = normalizeEffectiveDate(rawEffective);
    if (rawEffective && !effectiveFrom) {
      res.writeHead(400, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: false, error: "effectiveFrom must be a valid YYYY-MM-DD date" }));
      return;
    }
    const rawDeleteEffective = String(body.deleteEffectiveFrom ?? "").trim();
    const deleteEffectiveFrom = normalizeEffectiveDate(rawDeleteEffective);
    if (rawDeleteEffective && !deleteEffectiveFrom) {
      res.writeHead(400, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: false, error: "deleteEffectiveFrom must be a valid YYYY-MM-DD date" }));
      return;
    }

    let nextInput;
    let appliedEffectiveFrom = "";
    if (body.reset === true) {
      nextInput = { currency, usdToCny, rates: {}, rateSchedule: [] };
    } else if (deleteEffectiveFrom) {
      if (deleteEffectiveFrom === BASELINE_EFFECTIVE_DATE) {
        res.writeHead(400, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: false, error: "cannot delete baseline pricing schedule entry" }));
        return;
      }
      const remaining = (current.rateSchedule || []).filter((s) => s.effectiveFrom !== deleteEffectiveFrom);
      const onlyBaseline = remaining.length === 1 && remaining[0].effectiveFrom === BASELINE_EFFECTIVE_DATE;
      if (onlyBaseline) {
        nextInput = { currency, usdToCny, rates: remaining[0].rates, rateSchedule: [] };
      } else {
        const draft = normalizePricingConfig({ currency, usdToCny, rates: current.rates, rateSchedule: remaining });
        nextInput = { ...draft, rates: pricingForDate(draft, localDayKey()).rates };
      }
    } else if (hasRates && effectiveFrom) {
      // 分段调价：保留 effectiveFrom 之前的旧单价快照与之后的既有未来快照，仅自 effectiveFrom 起应用新价
      const kept = (current.rateSchedule || []).filter((s) => s.effectiveFrom < effectiveFrom);
      const later = (current.rateSchedule || []).filter((s) => s.effectiveFrom > effectiveFrom);
      if (!kept.length || kept[0].effectiveFrom !== BASELINE_EFFECTIVE_DATE) {
        const initialRates = kept.length
          ? pricingForDate(current, kept[0].effectiveFrom).rates
          : current.rates;
        kept.unshift({ effectiveFrom: BASELINE_EFFECTIVE_DATE, rates: initialRates });
      }
      const nextRates = normalizePricingConfig({ currency, usdToCny, rates: body.rates }).rates;
      const rateSchedule = [...kept, { effectiveFrom, rates: nextRates }, ...later];
      const draft = normalizePricingConfig({ currency, usdToCny, rates: nextRates, rateSchedule });
      // cfg.rates 保存「今天」生效的价格，便于设置面板与旧版读取方展示当前价
      nextInput = { ...draft, rates: pricingForDate(draft, localDayKey()).rates };
      appliedEffectiveFrom = effectiveFrom;
    } else {
      const nextRates = hasRates ? body.rates : current.rates;
      nextInput = {
        currency,
        usdToCny,
        rates: nextRates,
        // 仅切换币种/汇率时保留分段定价计划；显式全量保存单价时清空旧计划
        rateSchedule: hasRates ? [] : (current.rateSchedule || []),
      };
    }
    const saved = savePricingConfig(root, normalizePricingConfig(nextInput));
    store.reloadPricing?.();
    usageAnalyzer?.clearCache?.();
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, effectiveFrom: appliedEffectiveFrom, saved, ...buildPricingPayload() }));
  });

  router.add("GET", "/stats/history", async ({ res, query }) => {
    const days = Math.min(31, Math.max(1, parseInt(query.get("days") || "7", 10) || 7));
    const scope = query.get("scope") === "all" ? "all" : "bound";
    const refresh = query.get("refresh") === "1" || query.get("refresh") === "true";
    const includeMonth = query.get("includeMonth") === "1" || query.get("includeMonth") === "true";
    const month = query.get("month") || "";
    const win = await computeWindow({ days, scope, refresh, sync: false, includeMonth, month });
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(win));
  });

  router.add("POST", "/stats", async ({ res, readJson }) => {
    const d = await readJson();
    if (!d || (d.date && d.date !== store.statsSnapshot().date)) { res.writeHead(400).end("date mismatch"); return; }
    // 直接经 loadStats 的逆操作回填各 Map（与 v1 行为一致：合并而非清零校验）
    const snap = {
      date: d.date,
      hasTestData: !!d.hasTestData,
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
