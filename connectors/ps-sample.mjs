/**
 * 共享的进程快照：一次 `ps` 采样给所有需要进程信息的连接器用。
 *
 * 之前「活动度」和「进程守护」各自 spawn：2 个活动度 × 2s + 2 个守护 × 3s
 * ≈ 每秒 1.7 次进程创建，纯浪费。这里按 2s 缓存合并成每秒最多 1 次。
 */

import { sampleProcessListRaw, sampleProcessListAsync, formatPlatformRows } from "../server/platform/index.mjs";

let cache = { at: 0, list: null };
let inflight = null;
let spawns = 0, hits = 0;
let idleBackoff = false;

/** 待机动态退避：全员空闲超过 60s 时把 ps 缓存窗口拉长到 8.5s，减少 ~70% 后台子进程唤醒 */
export function setIdleBackoff(idle) {
  idleBackoff = !!idle;
}

/** 采样统计：spawns = 真正执行进程采样的次数，hits = 命中缓存省掉的次数 */
export function psStats() {
  return { spawns, hits, idleBackoff };
}

/** 异步共享进程快照：并发请求合并为一次子进程调用，且不阻塞 HTTP/SSE 事件循环 */
export async function getProcessesAsync(maxAgeMs = 2000) {
  const effectiveMaxAge = idleBackoff ? Math.max(maxAgeMs, 8500) : maxAgeMs;
  const now = Date.now();
  if (cache.list && now - cache.at < effectiveMaxAge) { hits++; return cache.list; }
  if (inflight) { hits++; return inflight; }
  spawns++;
  inflight = sampleProcessListAsync().then((list) => {
    inflight = null;
    if (list != null) {
      cache = { at: Date.now(), list };
      return list;
    }
    return cache.list;
  });
  return inflight;
}

/** @returns {Array<{pid:number, cpu:number, comm:string}> | null} */
export function getProcesses(maxAgeMs = 2000) {
  const now = Date.now();
  if (cache.list && now - cache.at < maxAgeMs) { hits++; return cache.list; }
  spawns++;
  const stdout = sampleProcessListRaw();
  if (stdout == null) return cache.list;
  const list = formatPlatformRows(stdout);
  cache = { at: now, list };
  return list;
}

/** 按 comm 子串/正则汇总 CPU（纯函数，便于单测） */
export function sumByMatch(list, match) {
  const re = match instanceof RegExp ? match : null;
  let cpu = 0, procs = 0;
  for (const p of list || []) {
    if (re ? !re.test(p.comm) : !String(p.comm).includes(match)) continue;
    cpu += p.cpu;
    procs += 1;
  }
  return { cpu: Math.round(cpu * 10) / 10, procs };
}

/** 进程名精确匹配（等价 pgrep -x，取 comm 的 basename；兼容 Windows 反斜杠路径与 .exe） */
export function hasProcess(list, name) {
  const target = String(name || "");
  if (!target) return false;
  const targetNorm = target.toLowerCase().replace(/\.exe$/, "");
  return (list || []).some((p) => {
    const comm = String(p.comm || "");
    const base = comm.split(/[/\\]/).pop() || "";
    if (base === target) return true;
    if (comm.includes("\\") || base.toLowerCase().endsWith(".exe")) {
      return base.toLowerCase().replace(/\.exe$/, "") === targetNorm;
    }
    return false;
  });
}
