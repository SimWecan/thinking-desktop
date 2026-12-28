/**
 * Token 单价表与多币种（USD $ / CNY ¥）用量成本估算（每百万 Token 单价）。
 * 可通过 config/pricing.json 覆盖全局结算币种、参考汇率及各客户端/模型的输入/缓存/输出单价。
 *
 * 兼容两种 config/pricing.json 形态：
 * 1) 新版结构化配置：
 *    {
 *      "currency": "CNY" | "USD",
 *      "usdToCny": 7.25,
 *      "rates": {
 *        "deepseek-harness": { "input": 2.0, "cacheRead": 0.2, "output": 3.0, "currency": "CNY" }
 *      }
 *    }
 * 2) 历史扁平配置（向后兼容）：
 *    { "deepseek-flash": { "input": 0.2, "cacheRead": 0.05, "output": 1.0 } }
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CURRENCY_SYMBOL = { USD: "$", CNY: "¥" };
export const DEFAULT_USD_TO_CNY = 7.25;

/** 内置兜底单价（USD / 1M tokens）：input / cacheRead / output */
export const DEFAULT_PRICING = [
  { match: /ollama/i, input: 0, cacheRead: 0, output: 0, currency: "USD" },
  { match: /deepseek.*(?:reasoner|r1)/i, input: 0.55, cacheRead: 0.14, output: 2.19, currency: "USD" },
  { match: /deepseek/i, input: 0.27, cacheRead: 0.07, output: 1.10, currency: "USD" },
  { match: /claude.*opus/i, input: 15.0, cacheRead: 1.50, output: 75.0, currency: "USD" },
  { match: /claude.*haiku/i, input: 0.80, cacheRead: 0.08, output: 4.0, currency: "USD" },
  { match: /claude|anthropic/i, input: 3.0, cacheRead: 0.30, output: 15.0, currency: "USD" },
  { match: /kimi|moonshot|k[23]d/i, input: 0.60, cacheRead: 0.15, output: 2.50, currency: "USD" },
  { match: /gemini.*flash/i, input: 0.30, cacheRead: 0.075, output: 2.50, currency: "USD" },
  { match: /gemini|antigravity/i, input: 1.25, cacheRead: 0.31, output: 5.0, currency: "USD" },
  { match: /mimo.*flash/i, input: 0.40, cacheRead: 0.10, output: 2.00, currency: "USD" },
  { match: /mimo/i, input: 1.00, cacheRead: 0.20, output: 3.00, currency: "USD" },
  { match: /glm.*(?:flash|air)/i, input: 0.11, cacheRead: 0.02, output: 0.28, currency: "USD" },
  { match: /glm|chatglm|z\.ai/i, input: 0.60, cacheRead: 0.15, output: 2.20, currency: "USD" },
  { match: /grok.*(?:fast|mini)/i, input: 0.20, cacheRead: 0.02, output: 0.50, currency: "USD" },
  { match: /grok-4\.3/i, input: 1.25, cacheRead: 0.20, output: 2.50, currency: "USD" },
  { match: /grok/i, input: 3.00, cacheRead: 0.30, output: 15.00, currency: "USD" },
  { match: /doubao.*code/i, input: 0.17, cacheRead: 0.03, output: 1.10, currency: "USD" },
  { match: /doubao.*(?:turbo|lite|flash)/i, input: 0.41, cacheRead: 0.08, output: 2.07, currency: "USD" },
  { match: /doubao/i, input: 0.83, cacheRead: 0.17, output: 4.14, currency: "USD" },
  { match: /gpt-5|gpt|codex|o[134]/i, input: 2.50, cacheRead: 1.25, output: 10.0, currency: "USD" },
];
const FALLBACK_RATE = { input: 1.0, cacheRead: 0.25, output: 4.0, currency: "USD" };

export function normalizeCurrency(cur, fallback = "USD") {
  const s = String(cur || "").trim().toUpperCase();
  if (s === "CNY" || s === "RMB" || s === "¥" || s === "￥") return "CNY";
  if (s === "USD" || s === "$") return "USD";
  return fallback === "CNY" ? "CNY" : "USD";
}

export function currencySymbol(cur) {
  return CURRENCY_SYMBOL[normalizeCurrency(cur)] || "$";
}

export function normalizeRateEntry(entry, defaultCurrency = "USD") {
  if (!entry || typeof entry !== "object") return null;
  const hasAny = entry.input != null || entry.output != null || entry.cacheRead != null;
  if (!hasAny) return null;
  const input = Math.max(0, Math.min(100_000, Number(entry.input) || 0));
  const output = Math.max(0, Math.min(100_000, Number(entry.output) || 0));
  const cacheRead = entry.cacheRead != null && entry.cacheRead !== ""
    ? Math.max(0, Math.min(100_000, Number(entry.cacheRead) || 0))
    : Math.round(input * 0.25 * 10000) / 10000;
  return {
    input: Math.round(input * 10000) / 10000,
    cacheRead: Math.round(cacheRead * 10000) / 10000,
    output: Math.round(output * 10000) / 10000,
    currency: normalizeCurrency(entry.currency, defaultCurrency),
  };
}

/** 最早的兜底生效日期：首次按计划调价时用于锚定旧单价，保护全部历史日期 */
export const BASELINE_EFFECTIVE_DATE = "1970-01-01";

export function normalizeEffectiveDate(value) {
  const s = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return "";
  const t = Date.parse(`${s}T00:00:00Z`);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== s) return "";
  return s;
}

function localTodayDateKey(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

function normalizeRatesMap(sourceMap, defaultCurrency = "USD") {
  const rates = {};
  if (!sourceMap || typeof sourceMap !== "object" || Array.isArray(sourceMap)) return rates;
  for (const [k, v] of Object.entries(sourceMap)) {
    const key = String(k || "").trim();
    if (!key) continue;
    const norm = normalizeRateEntry(v, defaultCurrency);
    if (norm) rates[key] = norm;
  }
  return rates;
}

/** 归一化分段定价计划：[{ effectiveFrom: "YYYY-MM-DD", rates: { [key]: rateEntry } }]，按日期升序且同日唯一 */
export function normalizeRateSchedule(rawSchedule, defaultCurrency = "USD") {
  if (!Array.isArray(rawSchedule)) return [];
  const byDate = new Map();
  for (const item of rawSchedule) {
    if (!item || typeof item !== "object") continue;
    const effectiveFrom = normalizeEffectiveDate(item.effectiveFrom);
    if (!effectiveFrom) continue;
    byDate.set(effectiveFrom, { effectiveFrom, rates: normalizeRatesMap(item.rates, defaultCurrency) });
  }
  return [...byDate.values()].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
}

/**
 * 归一化定价配置：
 * - 新版 { currency, usdToCny, rates, rateSchedule }
 * - 旧版扁平 { [key]: { input, cacheRead, output } }
 * rateSchedule 采用快照语义：某日期 D 的生效单价 = 最后一个 effectiveFrom <= D 的快照 rates。
 */
export function normalizePricingConfig(raw) {
  if (!raw || typeof raw !== "object") {
    return { currency: "USD", usdToCny: DEFAULT_USD_TO_CNY, rates: {}, rateSchedule: [] };
  }
  const currency = normalizeCurrency(raw.currency, "USD");
  const rawFx = Number(raw.usdToCny);
  const usdToCny = Number.isFinite(rawFx) && rawFx >= 1 && rawFx <= 100
    ? Math.round(rawFx * 10000) / 10000
    : DEFAULT_USD_TO_CNY;

  let rates = {};
  const sourceMap = (raw.rates && typeof raw.rates === "object" && !Array.isArray(raw.rates))
    ? raw.rates
    : null;

  if (sourceMap) {
    rates = normalizeRatesMap(sourceMap, currency);
  } else if (!Array.isArray(raw.rateSchedule)) {
    // 向后兼容旧版扁平 config/pricing.json：{ "deepseek-flash": { input, cacheRead, output } }
    rates = normalizeRatesMap(
      Object.fromEntries(Object.entries(raw).filter(([k]) => !["currency", "usdToCny", "rates", "rateSchedule"].includes(k))),
      "USD",
    );
  }

  const rateSchedule = normalizeRateSchedule(raw.rateSchedule, currency);
  if (!sourceMap && rateSchedule.length) {
    const latest = rateSchedule[rateSchedule.length - 1];
    rates = { ...latest.rates };
  }

  return { currency, usdToCny, rates, rateSchedule };
}

/** 返回归一化配置在指定日期（YYYY-MM-DD）生效的自定义单价表 */
export function resolveRatesForDate(normalizedCfg, date = "") {
  const schedule = normalizedCfg?.rateSchedule;
  if (!Array.isArray(schedule) || !schedule.length) return normalizedCfg?.rates || {};
  const dateKey = normalizeEffectiveDate(date) || localTodayDateKey();
  let matched = null;
  for (const snap of schedule) {
    if (snap.effectiveFrom <= dateKey) matched = snap;
    else break;
  }
  return matched ? matched.rates : {};
}

/** 对外便捷接口：解析任意配置在指定日期的 { currency, usdToCny, rates } */
export function pricingForDate(customPricing = {}, date = "") {
  const cfg = normalizePricingConfig(customPricing);
  return { currency: cfg.currency, usdToCny: cfg.usdToCny, rates: resolveRatesForDate(cfg, date) };
}

export function loadPricingConfig(root) {
  if (!root) return normalizePricingConfig(null);
  try {
    const raw = JSON.parse(readFileSync(join(root, "config", "pricing.json"), "utf8"));
    return normalizePricingConfig(raw);
  } catch {
    return normalizePricingConfig(null);
  }
}

export function savePricingConfig(root, input) {
  const cfg = normalizePricingConfig(input);
  if (root) {
    mkdirSync(join(root, "config"), { recursive: true });
    const payload = cfg.rateSchedule.length ? cfg : { currency: cfg.currency, usdToCny: cfg.usdToCny, rates: cfg.rates };
    writeFileSync(join(root, "config", "pricing.json"), JSON.stringify(payload, null, 2) + "\n");
  }
  return cfg;
}

/** 保持旧导出名兼容：返回归一化后的配置对象 */
export function loadCustomPricing(root) {
  return loadPricingConfig(root);
}

/** 货币换算（仅在 USD 与 CNY 之间转换） */
export function convertCurrency(amount, fromCurrency, toCurrency, usdToCny = DEFAULT_USD_TO_CNY) {
  const val = Number(amount) || 0;
  const from = normalizeCurrency(fromCurrency);
  const to = normalizeCurrency(toCurrency);
  if (from === to) return val;
  const fx = Number.isFinite(Number(usdToCny)) && Number(usdToCny) > 0 ? Number(usdToCny) : DEFAULT_USD_TO_CNY;
  return from === "USD" ? val * fx : val / fx;
}

/** 获取指定模型/来源的内置默认单价（始终为 USD / 1M） */
export function defaultRateFor(model, source) {
  const m = String(model || "");
  const s = String(source || "");
  for (const row of DEFAULT_PRICING) {
    if (row.match.test(m) || row.match.test(s)) {
      return { input: row.input, cacheRead: row.cacheRead, output: row.output, currency: row.currency || "USD" };
    }
  }
  return { ...FALLBACK_RATE };
}

/**
 * 解析最终生效单价（优先级：自定义精确模型 > 自定义客户端来源 > 内置模型/来源默认表 > 通用兜底）
 */
export function rateFor(model, source, custom = {}, dateOrOpts = "") {
  const cfg = normalizePricingConfig(custom);
  const rawDate = typeof dateOrOpts === "string" ? dateOrOpts : dateOrOpts?.date;
  const rates = Array.isArray(cfg.rateSchedule) && cfg.rateSchedule.length
    ? resolveRatesForDate(cfg, rawDate || localTodayDateKey())
    : cfg.rates;
  const m = String(model || "");
  const s = String(source || "");
  if (m && rates[m]) return { ...rates[m], isCustom: true };
  if (s && rates[s]) return { ...rates[s], isCustom: true };
  return { ...defaultRateFor(m, s), isCustom: false };
}

/**
 * 汇总各来源累计用量与多币种估算费用
 * @param {Map<string, {input:number, cacheRead:number, output:number, turns?:number, model?:string}> | Record<string, any>} usageMap
 * @param {Record<string, any>} [customPricing]
 * @param {{ date?: string }} [options] 指定账单所属日期（YYYY-MM-DD）以应用对应生效日期的单价
 */
export function summarizeUsage(usageMap, customPricing = {}, options = {}) {
  const rawCfg = normalizePricingConfig(customPricing);
  const dateKey = normalizeEffectiveDate(options?.date) || (rawCfg.rateSchedule.length ? localTodayDateKey() : "");
  const cfg = dateKey
    ? { ...rawCfg, rates: resolveRatesForDate(rawCfg, dateKey), rateSchedule: [] }
    : rawCfg;
  const displayCurrency = cfg.currency;
  const symbol = currencySymbol(displayCurrency);
  const fx = cfg.usdToCny;

  const entries = usageMap instanceof Map ? [...usageMap.entries()] : Object.entries(usageMap || {});
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let estCostUsd = 0;
  let estCost = 0;
  const bySource = {};

  for (const [source, u] of entries) {
    if (!u || typeof u !== "object") continue;
    const input = Math.max(0, Number(u.input) || 0);
    const cacheRead = Math.max(0, Number(u.cacheRead) || 0);
    const output = Math.max(0, Number(u.output) || 0);
    const turns = Math.max(0, Number(u.turns) || 0);
    const rate = rateFor(u.model, source, cfg);
    const nativeCost = (input * rate.input + cacheRead * rate.cacheRead + output * rate.output) / 1_000_000;
    const costUsd = convertCurrency(nativeCost, rate.currency, "USD", fx);
    const costDisp = convertCurrency(nativeCost, rate.currency, displayCurrency, fx);

    totalInput += input;
    totalCacheRead += cacheRead;
    totalOutput += output;
    estCostUsd += costUsd;
    estCost += costDisp;
    bySource[source] = {
      model: u.model || null,
      input,
      cacheRead,
      output,
      total: input + cacheRead + output,
      turns,
      estCost: Math.round(costDisp * 10000) / 10000,
      estCostUsd: Math.round(costUsd * 10000) / 10000,
      currency: displayCurrency,
      currencySymbol: symbol,
      appliedRate: {
        input: rate.input,
        cacheRead: rate.cacheRead,
        output: rate.output,
        currency: rate.currency,
        currencySymbol: currencySymbol(rate.currency),
        isCustom: !!rate.isCustom,
      },
      ...(u.method ? { method: u.method } : {}),
      ...(u.exactTurns != null ? { exactTurns: Math.max(0, Number(u.exactTurns) || 0) } : {}),
      ...(u.estimatedTurns != null ? { estimatedTurns: Math.max(0, Number(u.estimatedTurns) || 0) } : {}),
      ...(u.filesScanned != null ? { filesScanned: Math.max(0, Number(u.filesScanned) || 0) } : {}),
      ...(u.origin ? { origin: u.origin } : {}),
    };
  }

  const promptTotal = totalInput + totalCacheRead;
  const totalTokens = promptTotal + totalOutput;
  return {
    currency: displayCurrency,
    currencySymbol: symbol,
    usdToCny: fx,
    totalInput,
    totalCacheRead,
    totalOutput,
    totalTokens,
    cacheHitRate: promptTotal > 0 ? Math.round((totalCacheRead / promptTotal) * 1000) / 1000 : 0,
    estCost: Math.round(estCost * 10000) / 10000,
    estCostUsd: Math.round(estCostUsd * 10000) / 10000,
    bySource,
  };
}
