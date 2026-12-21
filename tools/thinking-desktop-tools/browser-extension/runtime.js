"use strict";

// MV3 无法按绝对路径打开文件。仅保存用户授权的单文件句柄，每次 getFile() 读取最新公告。
function runtimeHandle(value) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("td-runtime", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("files");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("files", value === undefined ? "readonly" : "readwrite");
      const files = tx.objectStore("files");
      const req = value === undefined ? files.get("runtime") :
        value === null ? files.delete("runtime") : files.put(value, "runtime");
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  });
}

async function readRuntime(handle) {
  if (handle.name !== "runtime.json") throw new Error("请选择 data/runtime.json");
  if (await handle.queryPermission({ mode: "read" }) !== "granted") throw new Error("请重新授权 runtime.json");
  const file = await handle.getFile();
  if (file.size > 16384) throw new Error("端口公告过大");
  const { activePort, pid, epoch } = JSON.parse(await file.text());
  if (!Number.isInteger(activePort) || activePort < 1 || activePort > 65535 ||
      !Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(epoch) || epoch < 0) {
    throw new Error("端口公告无效");
  }
  return { activePort, pid, epoch };
}

async function discoverRuntime(configured) {
  const handle = await runtimeHandle();
  if (handle) return readRuntime(handle);
  // 未选文件时兼容旧安装。只使用回环端口号，绝不复用配置里的主机、路径或查询串。
  try {
    const u = new URL(configured);
    if (u.protocol === "http:" && u.hostname === "127.0.0.1" && Number(u.port) > 0) {
      return { activePort: Number(u.port) };
    }
  } catch {}
  return { activePort: 7799 };
}

async function postToRuntime(cfg, body, test) {
  let target = await discoverRuntime(cfg.endpoint);
  for (let attempt = 0; ; attempt++) {
    const origin = "http://127.0.0.1:" + target.activePort;
    const options = { credentials: "omit", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(1800) };
    let response;
    try {
      const probe = await fetch(origin + "/health", options);
      const h = probe.ok && await probe.json();
      const matches = h.activePort == null && h.migrationEpoch == null
        ? typeof h.wallpaper?.enabled === "boolean"
        : h.activePort === target.activePort && (target.epoch == null || h.migrationEpoch === target.epoch);
      if (!h.ok || !matches) throw new Error("端口校验失败");
      response = await fetch(origin + "/api/v1/events" + (test ? "?test=1" : ""), {
        ...options, method: "POST", body,
        headers: { "Content-Type": "application/json", "X-TD-Token": cfg.ingestToken },
      });
      if (response.status < 500) return response;
    } catch (error) {
      if (attempt) throw error;
    }
    if (attempt) return response;
    const next = await discoverRuntime(cfg.endpoint);
    if (target.activePort === next.activePort && target.epoch === next.epoch && target.pid === next.pid) {
      if (response) return response;
      throw new Error("服务不可用");
    }
    target = next;
  }
}
