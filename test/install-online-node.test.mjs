/**
 * install-online.sh Node 解析回归测试：
 * 复现「AI 终端包装脚本在交互 shell 可执行、写入 launchd plist 后因干净环境缺变量而启动失败」，
 * 验证 td_node_ok / td_resolve_node 在干净环境校验下优先选出真实 Node 22.5+ 二进制。
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  chmodSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const macTest = (name, fn) => test(name, { skip: process.platform !== "darwin" ? "macOS install-online.sh 专属测试" : false }, fn);
const SCRIPT_PATH = join(ROOT, "scripts/install-online.sh");
const PLIST_PATH = join(ROOT, "macos/com.simwecan.thinking-desktop.plist");
const VERSION_PROBE = 'const [M,m]=process.versions.node.split(".").map(Number); process.exit(M>22||(M===22&&m>=5)?0:1)';

const scriptSrc = readFileSync(SCRIPT_PATH, "utf8");
const blockMatch = scriptSrc.match(/# >>> TD_NODE_RESOLVE_START\n([\s\S]*?)# <<< TD_NODE_RESOLVE_END/);

function findRealNode() {
  for (const cand of ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node", process.execPath]) {
    if (!cand || !existsSync(cand)) continue;
    const first2 = readFileSync(cand).subarray(0, 2).toString("latin1");
    if (first2 === "#!") continue; // 跳过 shell 包装脚本
    const r = spawnSync(cand, ["-e", VERSION_PROBE], { encoding: "utf8" });
    if (r.status === 0) return cand;
  }
  return null;
}

const realNode = findRealNode();
let tmp;
let fnFile;
let wrapDir;
let wrapperNode;
let failingNode;
let spacedNode;

before(() => {
  tmp = mkdtempSync(join(tmpdir(), "td-node-resolve-"));
  fnFile = join(tmp, "resolve-node.sh");
  writeFileSync(fnFile, blockMatch ? blockMatch[1] : "", "utf8");

  // 模拟 Kimi command-process-owner/bin/node：依赖外部 FAKE_REAL_NODE 环境变量，路径与文件名均为 node 且目录含空格
  wrapDir = join(tmp, "fake agent wrapper bin");
  mkdirSync(wrapDir, { recursive: true });
  wrapperNode = join(wrapDir, "node");
  writeFileSync(wrapperNode, '#!/bin/sh\nexec "$FAKE_REAL_NODE" "$@"\n', "utf8");
  chmodSync(wrapperNode, 0o755);

  // 模拟版本不满足 22.5（-e 探测退出非 0）或已损坏的二进制
  failingNode = join(tmp, "old-or-broken-node");
  writeFileSync(failingNode, "#!/bin/sh\nexit 1\n", "utf8");
  chmodSync(failingNode, 0o755);

  if (realNode) {
    const spaceDir = join(tmp, "real node space dir");
    mkdirSync(spaceDir, { recursive: true });
    spacedNode = join(spaceDir, "node");
    symlinkSync(realNode, spacedNode);
  }
});

after(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

function runResolve(body, env = {}) {
  const baseEnv = {
    PATH: "/usr/bin:/bin",
    HOME: tmp || tmpdir(),
    FN_FILE: fnFile,
    WRAP: wrapperNode,
    REAL: realNode || "",
    FAILING: failingNode,
    SPACED: spacedNode || "",
    FAKE_REAL_NODE: realNode || "",
  };
  return spawnSync(
    "/bin/bash",
    ["-c", `set -euo pipefail\nsource "$FN_FILE"\n${body}`],
    { env: { ...baseEnv, ...env }, encoding: "utf8" },
  );
}

macTest("脚本语法与静态契约：bash -n 通过、写 plist 路径不再裸用 command -v node、探测 PATH 与 plist 一致", (t) => {
  assert.ok(blockMatch, "TD_NODE_RESOLVE 标记块必须存在");
  const syntax = spawnSync("bash", ["-n", SCRIPT_PATH], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  assert.ok(!scriptSrc.includes('NODE_BIN="$(command -v node || true)"'), "不应再把未校验的 command -v node 写入 NODE_BIN");
  const uses = scriptSrc.match(/NODE_BIN="\$\(td_resolve_node \|\| true\)"/g) || [];
  assert.ok(uses.length >= 3, "首次安装、brew 安装后与 --configure-only 回退均应使用 td_resolve_node");

  // td_node_ok 干净环境 PATH 必须与 LaunchAgent plist 中实际写入的 PATH 完全一致
  const plistSrc = readFileSync(PLIST_PATH, "utf8");
  const pathMatch = plistSrc.match(/<key>PATH<\/key>\s*<string>([^<]+)<\/string>/);
  assert.ok(pathMatch, "plist 必须声明 EnvironmentVariables.PATH");
  assert.equal(pathMatch[1], "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin");
  assert.ok(scriptSrc.includes(`env -i PATH="${pathMatch[1]}"`), "干净环境校验 PATH 必须与 plist 同步");
});

macTest("故障复现：包装脚本在宿主环境下通过版本检查，在 launchd 干净环境下失败并被 td_node_ok 拦截", (t) => {
  if (!realNode) return t.skip("本机未找到真实 Node 22.5+ 二进制，跳过行为测试");
  // 1. 在宿主环境下（有 FAKE_REAL_NODE）包装脚本能通过旧版检查 —— 旧逻辑正是因此误判
  const hostRun = spawnSync(wrapperNode, ["-e", VERSION_PROBE], {
    env: { PATH: `${wrapDir}:/usr/bin:/bin`, FAKE_REAL_NODE: realNode },
  });
  assert.equal(hostRun.status, 0, "包装脚本在宿主环境必须能通过旧检查，确保回归场景真实成立");

  // 2. 在 launchd 干净环境下执行失败 —— 复现线上 server.err.log 的 exec: : not found
  const cleanRun = spawnSync(
    "/usr/bin/env",
    ["-i", "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", wrapperNode, "-e", VERSION_PROBE],
  );
  assert.notEqual(cleanRun.status, 0, "包装脚本在干净环境下必须失败");

  // 3. td_node_ok 拒绝包装脚本/旧版本/相对路径/空值/shell 函数，放行真实二进制与真实二进制符号链接
  const r = runResolve(`
    ! td_node_ok "$WRAP"
    ! td_node_ok "$FAILING"
    ! td_node_ok ""
    ! td_node_ok "node"
    ! td_node_ok "/nonexistent/node"
    td_node_ok "$REAL"
    td_node_ok "$SPACED"
  `);
  assert.equal(r.status, 0, r.stderr);
});

macTest("核心回归：PATH 首位是包装 node 时，td_resolve_node 优先返回真实固定路径而非包装脚本", (t) => {
  if (!realNode) return t.skip("本机未找到真实 Node 22.5+ 二进制，跳过行为测试");
  const env = { PATH: `${wrapDir}:/usr/bin:/bin` };
  const r = runResolve(`
    # 确认当前 PATH 下 command -v node 解析到的正是包装脚本（证明若用旧逻辑必踩坑）
    [ "$(command -v node)" = "$WRAP" ]
    # 候选列表覆盖时选真实二进制
    out="$(td_resolve_node)"
    [ "$out" = "$REAL" ]
    printf '%s' "$out"
  `, { ...env, TD_NODE_CANDIDATES: realNode });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, realNode);

  // 不传 TD_NODE_CANDIDATES 时默认候选含 /opt/homebrew/bin/node，同样避开 PATH 包装脚本
  const rDefault = runResolve('td_resolve_node', env);
  assert.equal(rDefault.status, 0, rDefault.stderr);
  assert.notEqual(rDefault.stdout.trim(), wrapperNode);
  assert.ok(rDefault.stdout.trim().startsWith("/"), "返回值必须是绝对路径");
});

macTest("优先级与回退：TD_NODE_BIN 显式指定、无效候选跳过、PATH 符号链接回退、拒绝 shell 函数与全坏返回非 0", (t) => {
  if (!realNode) return t.skip("本机未找到真实 Node 22.5+ 二进制，跳过行为测试");
  // 1. 显式 TD_NODE_BIN 优先于候选列表
  const r1 = runResolve('td_resolve_node', {
    TD_NODE_BIN: spacedNode,
    TD_NODE_CANDIDATES: wrapperNode,
  });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r1.stdout.trim(), spacedNode);

  // 2. 显式 TD_NODE_BIN 为包装脚本时告警并回退到后续可用真实候选（候选间以空格分隔，含空格路径用单候选验证）
  const r2 = runResolve('td_resolve_node', {
    TD_NODE_BIN: wrapperNode,
    TD_NODE_CANDIDATES: `${failingNode}:${realNode}`,
  });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r2.stdout.trim(), realNode);
  assert.match(r2.stderr, /TD_NODE_BIN=.*忽略并继续自动探测/);

  // 2b. 冒号分隔的多候选中包含空格路径时不得被空格分词切碎
  const r2b = runResolve('td_resolve_node', {
    TD_NODE_CANDIDATES: `${failingNode}:${spacedNode}:${realNode}`,
  });
  assert.equal(r2b.status, 0, r2b.stderr);
  assert.equal(r2b.stdout.trim(), spacedNode);

  // 3. 候选全不可用时回退到 PATH 中的真实二进制符号链接（返回绝对路径）
  const linkDir = join(tmp, "path fallback bin");
  mkdirSync(linkDir, { recursive: true });
  const linkNode = join(linkDir, "node");
  symlinkSync(realNode, linkNode);
  const r3 = runResolve('td_resolve_node', {
    PATH: `${linkDir}:/usr/bin:/bin`,
    TD_NODE_CANDIDATES: "/nonexistent/one/node:/nonexistent/two/node",
  });
  assert.equal(r3.status, 0, r3.stderr);
  assert.equal(r3.stdout.trim(), linkNode);

  // 4. command -v 命中 shell 函数时（返回裸字符串 "node"）不能写入 plist，且无候选可用时整体返回非 0
  const r4 = runResolve(`
    node() { "$REAL" "$@"; }
    export -f node
    [ "$(command -v node)" = "node" ]
    out="$(td_resolve_node)" && rc=0 || rc=$?
    [ "$rc" -ne 0 ]
    [ -z "$out" ]
  `, {
    PATH: "/usr/bin:/bin",
    TD_NODE_CANDIDATES: "/nonexistent/only/node",
    TD_NODE_BIN: "",
  });
  assert.equal(r4.status, 0, r4.stderr);
});

macTest("端到端替换：含空格的真实 NODE_BIN 经 sed 写入 LaunchAgent plist 后结构合法且无包装脚本残留", (t) => {
  if (!realNode) return t.skip("本机未找到真实 Node 22.5+ 二进制，跳过行为测试");
  const outPlist = join(tmp, "com.simwecan.thinking-desktop.plist");
  const installDir = join(tmp, "Install Root");
  const r = spawnSync(
    "/bin/bash",
    [
      "-c",
      `set -euo pipefail
source "$FN_FILE"
NODE_BIN="$(TD_NODE_CANDIDATES="$SPACED" td_resolve_node)"
sed -e "s|__ROOT__|$INSTALL_DIR|g" -e "s|/opt/homebrew/bin/node|$NODE_BIN|g" "$PLIST" > "$OUT_PLIST"
`,
    ],
    {
      env: {
        PATH: `${wrapDir}:/usr/bin:/bin`,
        FN_FILE: fnFile,
        INSTALL_DIR: installDir,
        PLIST: PLIST_PATH,
        OUT_PLIST: outPlist,
        SPACED: spacedNode,
        FAKE_REAL_NODE: realNode,
      },
      encoding: "utf8",
    },
  );
  assert.equal(r.status, 0, r.stderr);
  const content = readFileSync(outPlist, "utf8");
  assert.ok(content.includes(`<string>${spacedNode}</string>`), "plist ProgramArguments 必须写入解析出的真实 node");
  assert.ok(content.includes(`<string>${installDir}/server/index.mjs</string>`), "plist 服务入口路径正确");
  assert.ok(!content.includes("__ROOT__"), "不得残留 __ROOT__ 占位符");
  assert.ok(!content.includes(wrapDir), "不得把 PATH 中的包装脚本目录写入 plist");

  if (process.platform === "darwin") {
    const lint = spawnSync("plutil", ["-lint", outPlist], { encoding: "utf8" });
    assert.equal(lint.status, 0, `生成的 plist 必须是合法 plist：${lint.stdout}${lint.stderr}`);
  }
});
