/**
 * Token 单价表与今日用量/成本估算（每百万 Token 美元单价）。
 * 可通过 config/pricing.json 覆盖或补充模型单价。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** 内置兜底单价（USD / 1M tokens）：input / cacheRead / output */
export const DEFAULT_PRICING = [
  { match: /ollama/i, input: 0, cacheRead: 0, output: 0 },
  { match: /deepseek.*(?:reasoner|r1)/i, input: 0.55, cacheRead: 0.14, output: 2.19 },
  { match: /deepseek/i, input: 0.27, cacheRead: 0.07, output: 1.10 },
  { match: /claude.*opus/i, input: 15.0, cacheRead: 1.50, output: 75.0 },
  { match: /claude.*haiku/i, input: 0.80, cacheRead: 0.08, output: 4.0 },
  { match: /claude|anthropic/i, input: 3.0, cacheRead: 0.30, output: 15.0 },
  { match: /kimi|moonshot|k[23]d/i, input: 0.60, cacheRead: 0.15, output: 2.50 },
  { match: /gemini.*flash/i, input: 0.30, cacheRead: 0.075, output: 2.50 },
  { match: /gemini/i, input: 1.25, cacheRead: 0.31, output: 5.0 },
  { match: /gpt-5|gpt|codex|o[134]/i, input: 2.50, cacheRead: 1.25, output: 10.0 },
];
const FALLBACK_RATE = { input: 1.0, cacheRead: 0.25, output: 4.0 };

export function loadCustomPricing(root) {
  if (!root) return {};
  try {
    const raw = JSON.parse(readFileSync(join(root, "config", "pricing.json"), "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

export function rateFor(model, source, custom = {}) {
  const m = String(model || "");
  const s = String(source || "");
  if (m && custom[m]) return { ...FALLBACK_RATE, ...custom[m] };
  if (s && custom[s]) return { ...FALLBACK_RATE, ...custom[s] };
  for (const row of DEFAULT_PRICING) {
    if (row.match.test(m) || row.match.test(s)) return row;
  }
  return FALLBACK_RATE;
}

/**
 * 汇总各来源累计用量与估算费用
 * @param {Map<string, {input:number, cacheRead:number, output:number, turns?:number, model?:string}> | Record<string, any>} usageMap
 * @param {Record<string, any>} [customPricing]
 */
export function summarizeUsage(usageMap, customPricing = {}) {
  const entries = usageMap instanceof Map ? [...usageMap.entries()] : Object.entries(usageMap || {});
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let estCostUsd = 0;
  const bySource = {};

  for (const [source, u] of entries) {
    if (!u || typeof u !== "object") continue;
    const input = Math.max(0, Number(u.input) || 0);
    const cacheRead = Math.max(0, Number(u.cacheRead) || 0);
    const output = Math.max(0, Number(u.output) || 0);
    const turns = Math.max(0, Number(u.turns) || 0);
    const rate = rateFor(u.model, source, customPricing);
    const cost = (input * rate.input + cacheRead * rate.cacheRead + output * rate.output) / 1_000_000;

    totalInput += input;
    totalCacheRead += cacheRead;
    totalOutput += output;
    estCostUsd += cost;
    bySource[source] = {
      model: u.model || null,
      input,
      cacheRead,
      output,
      total: input + cacheRead + output,
      turns,
      estCostUsd: Math.round(cost * 10000) / 10000,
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
    totalInput,
    totalCacheRead,
    totalOutput,
    totalTokens,
    cacheHitRate: promptTotal > 0 ? Math.round((totalCacheRead / promptTotal) * 1000) / 1000 : 0,
    estCostUsd: Math.round(estCostUsd * 10000) / 10000,
    bySource,
  };
}
