// 页面整体切换端口，确保 API、Cookie、iframe 和 SSE 始终同源。
(() => {
  const port = Number(location.port || 80);
  const isLocal = location.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  let instanceId, epoch = -1, changing = false, probing;
  const streams = new Set();

  const decode = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));

  async function accept(record, bootstrap = false) {
    const { activePort, preferredPort, fallbackReason, migratedAt, migrationEpoch, previousPort,
      instanceId: id, instanceSignature } = record || {};
    if (!isLocal || changing || !Number.isInteger(activePort) || activePort < 1 || activePort > 65535 ||
        !Number.isSafeInteger(migrationEpoch) || migrationEpoch <= epoch ||
        !id || !instanceSignature || (!bootstrap && !instanceId)) return;
    const message = JSON.stringify(["thinking-desktop/runtime/v1", id, activePort, preferredPort,
      fallbackReason, migratedAt, migrationEpoch, previousPort]);
    try {
      const key = await crypto.subtle.importKey("spki", decode(id), "Ed25519", false, ["verify"]);
      if (!await crypto.subtle.verify("Ed25519", key, decode(instanceSignature), new TextEncoder().encode(message))) return;
    } catch { return; }
    // 只允许同源 API 建立实例信任。异步验签期间可能已有更新的公告到达。
    if (changing || migrationEpoch <= epoch || (instanceId && id !== instanceId)) return;
    if (!instanceId && activePort !== port && previousPort !== port) return;
    instanceId = id;
    epoch = migrationEpoch;
    if (activePort === port) return;
    changing = true;
    for (const stream of streams) stream.close();
    const next = new URL(location.href);
    next.hostname = "127.0.0.1";
    next.port = String(activePort);
    location.replace(next.href);
  }

  function probe() {
    if (!isLocal || changing || probing) return probing;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    probing = fetch("/api/runtime/endpoint", {
      cache: "no-store", redirect: "error", signal: controller.signal,
    }).then(async res => {
      if (res.ok) await accept(await res.json(), true);
    }).catch(() => {}).finally(() => { clearTimeout(timer); probing = null; });
    return probing;
  }

  function subscribe(path, onMessage) {
    let delay = 500;
    function connect() {
      if (changing) return;
      const stream = new EventSource(path);
      streams.add(stream);
      stream.onopen = () => {
        if (delay > 500 || !instanceId) probe();
        delay = 500;
      };
      function receive(event) {
        if (!streams.has(stream)) return;
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (event.type === "runtime.port_migrated" || msg?.type === "runtime.port_migrated") {
          const record = msg?.payload ?? msg;
          Promise.resolve(probing).then(() => accept(record));
        } else if (msg) onMessage?.(msg);
      }
      stream.onmessage = receive;
      stream.addEventListener("runtime.port_migrated", receive);
      stream.onerror = () => {
        if (!streams.delete(stream) || changing) return;
        stream.close();
        probe();
        setTimeout(connect, delay);
        delay = Math.min(delay * 2, 10000);
      };
    }
    connect();
  }

  window.TDRuntime = { subscribe };
  probe();
})();
