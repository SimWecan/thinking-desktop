# Thinking Desktop 架构（v2，2026-11 重写）

> 目标：底层健壮、模块化、规范化；消灭巨型文件与散装重复；每一层只依赖下一层。
> 前端效果与 HTTP 契约对 v1 保持完全兼容（壁纸/托盘/配置页/e2e 无感切换）。

## 分层与依赖方向

```
hosts/mac, hosts/win          原生宿主（壁纸窗口 / 托盘 / 控制台 / axread）
        │  HTTP + SSE
        ▼
server/routes/*    ← 唯一接触 HTTP 的层；每个域名一个模块，只声明「路径 → 处理」
        │  调用
        ▼
server/core/*      store（状态+持久化）· stream-hub（SSE）· security（令牌/源校验）· http（路由器）
        ▲  被装配
server/app.mjs     组合根：创建 core → 装配 connectors → 注册 routes → listen
server/index.mjs   入口：读环境变量 → app.start()（<20 行，不含任何业务）
```

依赖只允许向下；`core` 不知道 HTTP 存在（`pushEvent` 通过注入的监听器外发），
`routes` 之间不互相 import，共享状态一律经组合根注入的 `ctx`。

## 模块契约

| 模块 | 职责 | 不做什么 |
|---|---|---|
| `core/store.mjs` | 事件入栈、速率/来源/工具/token 统计、文本 backlog、今日统计落盘、快照缓冲、`state()` 派生 | 不做任何网络 I/O |
| `core/stream-hub.mjs` | SSE 客户端集：hello / broadcast / 心跳清理死连接 | 不构造事件 payload |
| `core/security.mjs` | 主令牌（`data/.token`）与只写作用域令牌（`data/.ingest-token`）签发校验、Host（防 DNS rebinding）/Origin（仅对上报端点放行 `chrome-extension://`）校验 | 不读请求体 |
| `core/http.mjs` | 微型路由器（method + 精确路径 + 前缀通配）、流式限长 JSON 体读取 | 不含任何业务路由 |
| `routes/*.mjs` | 一个域名一组端点（agents/debug/events/icons/ingest/pages/snapshot/state/stats/stream/system/test/texts/ui/update） | 不持有可变状态 |
| `usage-analyzer.mjs` | 多客户端输出文件精确/逆向 Token 消耗分析（今日/自然周/近 7 日）、文件级 `(mtimeMs, size)` 缓存与实时账本融合去重 | 绝不留存或透出对话正文 |
| `platform/index.mjs` | 跨平台进程采样（macOS `ps` / Windows `Get-Process` 增量换算）、重启与白名单外链唤起 | 不含业务逻辑 |
| `tools/thinking-desktop-tools/` | 零依赖 MCP Server（9 Tools + 3 Resources）、Hook CLI、Agent Skill、客户端配置合并器、Browser Companion（MV3）与 VS Code 扩展 | 独立进程运行，通过回环 HTTP 通信 |
| `connectors.mjs` | 按本机授权绑定装配 connector（Antigravity/DSH/Kimi/Codex/Claude Code/Cline/Ollama/进程/活动度）；活跃结构化通道自动去重被动 CPU 探测 | 连接器实现仍在 `connectors/` |

## 前端结构（v2，已落地）

```
web/
  index.html         壁纸宿主页外壳（style + DOM + 脚本引用，165 行）
  wall/              壁纸编排层（经典脚本，共享全局作用域，按加载顺序）
    text.js          思考文本缓冲、上环扁平化、滚动区渲染（81 行）
    panel.js         右侧看板：曲线/agent/工具/上下文/迷你仪表 + 截图自检（217 行）
    main.js          halo iframe 接线、待机·动态静默、SSE、1s 主循环、调试 HUD（384 行）
  haloflux/          光环渲染器（上游 HALOFLUX 个人非商业二创，许可声明保留）
    index.html       外壳：核心 CSS + stage DOM（46 行）
    halo.js          光环本体：环带/网格/粒子/彗尾/节拍/自适应分辨率（1237 行）
    td-bridge.js     TD 客制化桥：待机全停/动态静默/文本上环/多厂商光源/冲击波/悬停（566 行）
    wp.js            Wallpaper Engine 兼容 shim（上游原样）
  tray.html          托盘外壳（透明悬浮样式 + DOM，216 行）
  tray/              托盘脚本
    icons.js         厂商商标 + 内容层动效构建（鲸鱼腾跃/流星/四芒星…）（114 行）
    main.js          形态切换 / 宿主高度上报 / 自检截图 / 1.5s 轮询（141 行）
  config.html        配置页（外壳 + 页面级样式）
  console.html       控制台窗口外壳（style + DOM + 脚本引用）
  console/           控制台脚本（i18n.js / preview.js / clients.js / main.js）
  ui/terafin.css     TerraFin 黑白设计系统：色卡 + .svc/.ver/h2.sec/.btn 窗口件
  lib/               纯函数共享逻辑：td-logic.js（风洞曲线/摘要）、panel.js（曲线绘制）、
                     ring-geom.js（控制台预览的圆环几何换算）、color.js（调色盘 HSV/HEX 换算），
                     服务端测试直接引用
  icon/              软件商标 + 厂商商标缓存回退
```

前端模块化约定：
- 外壳只留 style + DOM + `<script src>`；业务脚本一律外置。
- 页面脚本按经典脚本加载（非 ES module），顶层 `let/const/function` 跨脚本共享——
  加载顺序即依赖顺序（lib → 页面模块 → main），函数体内引用运行时解析。
- `__DEBUG__` 只由服务端在 `/wall` HTML 里替换；外部 js 经外壳内联脚本透传
  `window.__TD_DEBUG__`。
- 页面差异样式（尺寸/间距）通过 CSS 变量覆盖，共享样式只有 `ui/terafin.css` 一份。

## 圆环几何与悬停视图

- `config/ui.json` 的 `ring {x,y,scale}` 是唯一事实来源：圆心为归一化坐标（0–1），
  半径为 `max(H*0.78, W*0.30) * scale`（与原 halo 公式一致）。
- 链路：控制台预览拖拽/缩放 → `POST /ui` → 壁纸页 1s 主循环发现变化 →
  `postMessage({td:'ring'})` → halo `__tdSetRing()` → `resizeStage()` 重建几何。
  `__tdSetRing` 是幂等入口，宿主/页面任意时刻都可调用。
- 悬停视图：原生宿主做环带命中（`hitRing`），进入 → `showHoverPanel()`；
  离开 → 2s 倒计时（每 100ms 经 `evaluateJavaScript` 推剩余秒数给弹窗页的
  `__tdHoverCountdown()`），到点 `hideHoverPanel()`；回到环带取消倒计时。
- 粒子角度范围：内环完整可见（`R ≤ min(cx, W-cx, cy, H-cy)+24`）时 `thV/thS` 放开到 2π，
  否则沿用原「可见扇区」近似；整圆时按比例收 strand/haze 数量保持帧率。

## 控制台（/console）数据流

| 区块 | 数据来源 | 写入 |
|---|---|---|
| 桌面预览 | `/ui` 的 ring + `/haloflux/?preview=1` iframe | `POST /ui`（拖动/缩放，400ms 防抖） |
| 绑定客户端 | `/agents`（含 installed/enabled/color/path/iconUrl/custom） | `POST /agents`（颜色/路径/图标；`action:create` 新增自定义、`action:remove` 删除，path 返回 `pathOk`） |
| 自定义动图 | `/icon/custom/<source>.<png\|gif\|webp\|jpg>?v=…`，托盘订阅 `/agents/changes` | `POST /agents/icon`（source、dataUrl，原图 ≤8MB，可选 iconCrop 保存非破坏性裁切与缩放） |
| 文件夹选择 | `GET /fs?path=`（仅 home 下、只列目录） | — |
| 运行状态 | `/health`（cpuPct/rssMb/load/cores/perf） | —（60s 环形缓冲画 CPU 曲线） |
| 通道表 | `/health.connectors` | — |
| 系统集成 | `/ax` | —（AX 授权状态） |

## 硬约束（任何改动不得破坏）

1. **安全**：监听仅 127.0.0.1；Host 必须回环；写接口要令牌（Cookie / `x-td-token`）；
   SSE 与 JSON 一律不加 CORS 头（事件流里有本机 AI 真实思考文本）。
2. **零依赖**：服务端只准用 Node 标准库。
3. **测试隔离**：`THINKING_DESKTOP_CONNECTORS=off` 必须切断全部真实连接器；
   `POST /ingest?test=1` 的事件在暂停期间仍放行（e2e 依赖）。
4. **契约**：`/state`、`/stream` 消息形状、`/debug` 遥测字段、页面别名（/tray /config /console /wall）
   保持兼容——e2e 与两个原生宿主是这些契约的活测试。
