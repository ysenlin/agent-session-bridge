# 多智能体会话通信与跨机联邦安装指南（Agent 可直接执行）

> 适用对象：另一台电脑（**Windows 10/11** 或 **macOS**）上的 AI Agent 或用户。按本文从上到下逐步执行，即可完成单机多智能体打通 + VPN 局域网跨机双向配对。

---

## 0. 给执行配置 Agent 的硬性约束

1. **先备份再改宿主配置**：修改任何用户级配置（`mcp_config.json`、`~/.codex/config.toml`、`~/.workbuddy/mcp.json`、`~/.dsh/profiles/desktop/*`）前，先备份原文件到 `~/.local/state/agent-session/install-backups/<timestamp>/`（POSIX 目录 `0700`、文件 `0600`），保留全部其他已有配置。
2. **绝不暴露凭据**：不得打印、日志记录或提交任何 CSRF token、`peers.json` / `paired-clients.json` 密钥、6 位配对码（配对后即作废）或真实聊天标题/正文。
3. **只安装当前机器实际存在的宿主**：先探测本机有哪些桌面端（Antigravity / Codex / DeepSeek Harness / WorkBuddy），没有安装的跳过对应小节。
4. **单点 Skill 原则（防重复）**：所有 Skill 统一只安装到 `~/.agents/skills/`（macOS 用 symlink，Windows 用免管理员权限的 Directory Junction），不再重复拷贝进各插件目录。
5. **跨主机属于可选叠加层（严格故障隔离）**：第 1–3 节是**单机跨 Agent 通信基础层**，完全独立运行；第 4–5 节的跨主机 Gateway 与模式 B 配对是**可选叠加项**，不要因为尚未启动 Gateway、未配对或 VPN 未连通就阻断或判定本地跨 Agent 安装失败。本地四端驱动与跨机层零反向依赖。

---

## 1. 环境准备与项目自检

下文 `<REPO_DIR>` 表示本仓库在当前机器上的绝对路径（如 macOS `/path/to/agent-session-bridge`，Windows `D:\projects\agent-session-bridge`）。

### 前置依赖
- **必需**：Node.js **20+**（推荐 22/24 LTS）、npm。
- **可选**：
  - `sqlite3` CLI：仅在使用 `codex-session` 或 `workbuddy-session` 的本地只读 SQLite 查询时需要（macOS 自带；Windows 可通过 `winget install SQLite.SQLite` 安装）。
  - `openssl`：仅 `npm test` 中的临时合成 TLS 测试需要（Windows 可使用 Git for Windows 自带的 `openssl.exe`，若 `PATH` 中无 `openssl`，跳过 `test/rpc.test.js` 即可，不影响运行时）。
  - Antigravity MCP 与跨机 Gateway 本身**仅依赖 `@modelcontextprotocol/sdk` 与 Node 标准库**，不依赖 `sqlite3` 或 `openssl`。

### 安装依赖并验证基线

**macOS（zsh/bash）：**
```bash
cd "<REPO_DIR>"
npm ci --ignore-scripts
npm test
npm run probe
```

**Windows（PowerShell）：**
```powershell
Set-Location "<REPO_DIR>"
npm ci --ignore-scripts
npm test
npm run probe
```

**预期验收标准**：
- `npm test` 全部通过（若 Windows 缺少 `openssl`，仅 `rpc.test.js` 合成证书用例可能失败，其余应全通过）。
- 当本机运行着 Antigravity 桌面端时，`npm run probe` 输出 JSON 包含 `"authentication": "verified"`、`"mcp_tools": 10`、`"mutations": 0`。
- 若 `npm run probe` 失败，先停下来排查第 6 节常见故障，不要盲目继续写宿主配置。

---

## 2. 安装技能层（跨宿主单点，统一放 `~/.agents/skills/`）

本项目提供 5 个按需加载的极薄 Skill（均位于 `<REPO_DIR>/skills/`）：
- `antigravity-session`：消费 Antigravity Session MCP
- `codex-session`：极薄 Codex 会话通信（官方 `codex queue` / `codex exec resume` + 只读 SQLite）
- `dsh-session`：极薄 DeepSeek Harness 会话通信（消费 `dsh-session-bridge`）
- `workbuddy-session`：WorkBuddy 只读探针与 SQLite 检查
- `remote-session`：跨机联邦通信（模式 B：6 位短码配对 + HMAC-SHA256）

### macOS（建立软链）
```bash
REPO_DIR="<REPO_DIR>"
mkdir -p "$HOME/.agents/skills"
for name in antigravity-session codex-session dsh-session workbuddy-session remote-session; do
  if [ ! -e "$HOME/.agents/skills/$name" ] && [ ! -L "$HOME/.agents/skills/$name" ]; then
    ln -s "$REPO_DIR/skills/$name" "$HOME/.agents/skills/$name"
  fi
done
ls -la "$HOME/.agents/skills"
```

### Windows（PowerShell，使用 Directory Junction 免管理员权限）
```powershell
$RepoDir = "<REPO_DIR>"
$SkillRoot = Join-Path $HOME ".agents\skills"
New-Item -ItemType Directory -Force -Path $SkillRoot | Out-Null

foreach ($name in @("antigravity-session", "codex-session", "dsh-session", "workbuddy-session", "remote-session")) {
  $link = Join-Path $SkillRoot $name
  $target = Join-Path $RepoDir "skills\$name"
  if (-not (Test-Path $link)) {
    New-Item -ItemType Junction -Path $link -Target $target | Out-Null
  }
}
Get-ChildItem $SkillRoot | Select-Object Name, LinkType, Target
```

---

## 3. 按本机已有宿主接入 MCP 与本地薄插件

先获取**稳定的 `node` 绝对路径**（避免使用 `fnm` / `nvm` 临时 shell 目录）：
- macOS：`node -p 'process.execPath'`（若在 `fnm_multishells` 下，请改取实际版本目录中的 `bin/node`）
- Windows PowerShell：`(Get-Command node).Source`（如 `C:\Program Files\nodejs\node.exe`）

下文记为 `<NODE_BIN>`。按本机实际安装的客户端按需执行对应小节：

### 3.1 Antigravity 桌面端接入 `antigravity-session` MCP
- **方式 A（推荐，官方 CLI）**：
  ```bash
  agy mcp add antigravity-session -- "<NODE_BIN>" "<REPO_DIR>/src/server.js" --allow-writes
  ```
- **方式 B（手动合并 JSON）**：先备份 `~/.gemini/config/mcp_config.json`（Windows 为 `%USERPROFILE%\.gemini\config\mcp_config.json`），在 `mcpServers` 下保留其他条目并新增：
  ```json
  "antigravity-session": {
    "command": "<NODE_BIN>",
    "args": ["<REPO_DIR>/src/server.js", "--allow-writes"]
  }
  ```
- **生效**：在 Antigravity 桌面端刷新 MCP Servers 或重启 Antigravity。
- **验收**：调用 `antigravity_list_sessions`（`limit: 1`）确认返回当前版本号与会话总数。

### 3.2 Codex（CLI / 桌面端）接入 `antigravity-session` MCP
- 运行官方注册命令（先备份 `~/.codex/config.toml`）：
  ```bash
  codex mcp add antigravity-session -- "<NODE_BIN>" "<REPO_DIR>/src/server.js" --allow-writes
  ```
- **验收**：新开 Codex 会话确认工具清单包含 `antigravity_*`；本机只读验证 `codex-session`：
  ```bash
  node "<REPO_DIR>/skills/codex-session/scripts/codex-session.mjs" list --limit 3
  ```

### 3.3 DeepSeek Harness（DSH）接入双向薄插件 + 免沙箱 MCP（可选）
1. **备份**：备份 `~/.dsh/profiles/desktop/package.json` 与 `~/.dsh/profiles/desktop/cordis.patch.yml`。
2. **挂接零依赖 Cordis 薄插件**（无需改动 `pnpm-lock.yaml` 或触碰现有锁步包）：
   - macOS：`ln -s "<REPO_DIR>/bridges/dsh-session-bridge" "$HOME/.dsh/profiles/desktop/node_modules/dsh-session-bridge"`
   - Windows PowerShell：`New-Item -ItemType Junction -Path "$HOME\.dsh\profiles\desktop\node_modules\dsh-session-bridge" -Target "<REPO_DIR>\bridges\dsh-session-bridge"`
   - 在 `~/.dsh/profiles/desktop/package.json` 的 `dependencies` 加入 `"dsh-session-bridge": "link:<REPO_DIR>/bridges/dsh-session-bridge"`，在 `dsh.profile.bundles` 末尾加入 `"dsh-session-bridge"`。
3. **启用插件写门禁 + 接入 DSH Host 侧 `antigravity-session` MCP**（避免 DSH Agent 的 bash 沙箱拦截 `/bin/ps`）：
   在 `~/.dsh/profiles/desktop/cordis.patch.yml` 末尾追加（若已有 `id: mcp-manager` 条目，请合并到其 `config.servers` 下而非重复新建）：
   ```yaml
   - id: dsh-session-bridge
     name: dsh-session-bridge
     config:
       allowWrites: true

   - id: mcp-manager
     name: "@deepseek-ai/dsh-mcp-manager"
     config:
       servers:
         antigravity-session:
           transport: stdio
           command: "<NODE_BIN>"
           args:
             - "<REPO_DIR>/src/server.js"
             - "--allow-writes"
           enabled: true
   ```
4. **生效与验收**：重启 DeepSeek Harness 后执行：
   ```bash
   node "<REPO_DIR>/skills/dsh-session/scripts/dsh-session.mjs" ping
   node "<REPO_DIR>/skills/dsh-session/scripts/dsh-session.mjs" list --limit 3
   ```
   确认 `ok: true`、`allow_writes: true`（Windows 自动通过 `\\.\pipe\dsh-session-bridge-<user>` 通信）。

### 3.4 WorkBuddy 接入出站 MCP（可选）
- WorkBuddy 仅支持外部只读（`probe` / `list` / `inspect`）与出站调用外部 MCP。
- 先备份 `~/.workbuddy/mcp.json`，保留已有 `mcpServers` 条目并添加与 3.1 相同的 `antigravity-session` 条目，重启/刷新 WorkBuddy 即可。

---

## 4. 【可选叠加层】启动跨机 Session Gateway 与模式 B 双向配对（VPN 局域网）

> **非必选项**：如果当前只需要本机内 Antigravity / Codex / DSH / WorkBuddy 互发，可**完全跳过第 4–5 节**，本地通信已完整可用。即使后续跨机 Gateway 未启动或 VPN 临时断开，本机所有通信链路也完全不受影响。随时可用 `node "$HOME/.agents/skills/remote-session/scripts/remote-session.mjs" status` 非阻塞查看跨机状态。
>
> 安全前提：仅在 VPN 私有局域网内互联，**显式绑定本机 VPN 网卡 IP（不要绑 `0.0.0.0`）**。

假设两台机器通过 VPN 互通：
- **macOS 节点**：别名 `mac-pro`，VPN IP 为 `<MAC_VPN_IP>`（如 `100.64.0.10`）
- **Windows 节点**：别名 `win-dev`，VPN IP 为 `<WIN_VPN_IP>`（如 `100.64.0.20`）

### 步骤 4.1：在 Windows 上放行 VPN 端口并启动 Gateway（带 `--pair`）
Windows 防火墙可能默认拦截入站 TCP `19400`，建议仅允许 VPN 网段入站（以实际 VPN 子网为准，如 `100.64.0.0/10` 或 `10.0.0.0/8`）：
```powershell
# 可选（需管理员 PowerShell，仅放行私有/VPN 网段）
New-NetFirewallRule -DisplayName "AgentSessionGateway-VPN" -Direction Inbound -Protocol TCP -LocalPort 19400 -RemoteAddress 100.64.0.0/10 -Action Allow
```

启动 Windows 端 Gateway 并颁发一次性 6 位配对码（5 分钟有效、单次消费、错 5 次锁定）：
```powershell
Set-Location "<REPO_DIR>"
npm run gateway -- --host <WIN_VPN_IP> --port 19400 --name win-dev --allow-writes --pair
```
记下终端 stderr 打印的 6 位数字码 `<WIN_CODE>`。

### 步骤 4.2：在 macOS 上配对 Windows 节点
```bash
node "$HOME/.agents/skills/remote-session/scripts/remote-session.mjs" \
  pair win-dev "http://<WIN_VPN_IP>:19400" --code <WIN_CODE> --label mac-pro
```
验证 macOS → Windows 只读连通：
```bash
node "$HOME/.agents/skills/remote-session/scripts/remote-session.mjs" health win-dev
node "$HOME/.agents/skills/remote-session/scripts/remote-session.mjs" list win-dev antigravity --limit 5
```

### 步骤 4.3：反向配对（实现 Windows → macOS 双向零轮询回调）
1. 在 **macOS** 启动 Gateway 并生成一次性 6 位码 `<MAC_CODE>`：
   ```bash
   cd "<REPO_DIR>"
   npm run gateway -- --host <MAC_VPN_IP> --port 19400 --name mac-pro --allow-writes --pair
   ```
2. 在 **Windows** 执行配对：
   ```powershell
   node "$HOME\.agents\skills\remote-session\scripts\remote-session.mjs" `
     pair mac-pro "http://<MAC_VPN_IP>:19400" --code <MAC_CODE> --label win-dev
   ```
3. 验证 Windows → macOS 连通：
   ```powershell
   node "$HOME\.agents\skills\remote-session\scripts\remote-session.mjs" health mac-pro
   node "$HOME\.agents\skills\remote-session\scripts\remote-session.mjs" list mac-pro antigravity --limit 5
   ```

配对完成后，双方密钥已持久化在 `~/.local/state/agent-session/gateway/`（`0600`），以后重开 Gateway 时**不再需要加 `--pair`**，直接启动即可永久免输验证码、全自动 HMAC-SHA256 互通：
```bash
npm run gateway -- --host <SELF_VPN_IP> --port 19400 --name <SELF_ALIAS> --allow-writes
```

---

## 5. 跨机双向回调端到端测试

拿到 Windows 上一个测试会话 ID `<WIN_SESSION_ID>` 和 macOS 上当前会话 ID `<MAC_SESSION_ID>`，在 macOS 执行：
```bash
node "$HOME/.agents/skills/remote-session/scripts/remote-session.mjs" send \
  "agent://win-dev/antigravity/<WIN_SESSION_ID>" \
  --message "这是一条跨机双向回调测试消息，请不要修改任何文件，直接按回调指引回复：收到，Windows Antigravity 已跨机回调 macOS。" \
  --reply-to "agent://mac-pro/antigravity/<MAC_SESSION_ID>"
```
看到 `"status": "accepted"` 后无需轮询，等待 Windows 会话通过它本机的 `remote-session` 自动把回复推送并唤醒 macOS 当前会话。

> **投递模式区分**：`send` 默认 `--delivery when_idle`（普通消息，目标运行中时排队等待空闲后处理）；若需要目标会话**马上处理/中途即时引导纠偏**（如 Antigravity 即时纠正或 DSH `steer`），显式传入 `--delivery interrupt`。

---

## 6. 常见问题速查

| 现象 / 错误码 | 常见原因 | 处理方式 |
| --- | --- | --- |
| `DISCOVERY_AMBIGUOUS` / `DISCOVERY_FAILED`（Windows `probe`） | Antigravity 未启动、多实例运行、或 PowerShell 冷启动偏慢 | 确认仅运行一个 Antigravity 桌面实例（多实例用 `--pid <PID>`）；检查 `%USERPROFILE%\.gemini\antigravity\daemon\hub_*.json` 是否存在 |
| `REMOTE_UNAVAILABLE` | 对端未启 Gateway、VPN 未通、或 Windows 防火墙拦截 19400 | 先在客户端测 `curl http://<IP>:19400/health`；核对 Gateway `--host` 绑定的是 VPN IP 且防火墙已放行 VPN 网段 |
| `PAIRING_LOCKED` / `PAIRING_EXPIRED` / `PAIRING_INACTIVE` | 6 位码输错 5 次、超时 5 分钟、或已被消费 | 在目标机器重启 Gateway 带 `--pair` 重新生成新 6 位码 |
| `AUTH_EXPIRED` | 两台机器系统时钟偏差超过 ±60 秒 | 同步两台机器的 NTP 系统时间 |
| `WRITES_DISABLED` | 目标机器启动 Gateway 时未加 `--allow-writes` | 仅在用户授权后为目标 Gateway 加上 `--allow-writes` 重启 |
| `DEPENDENCY_MISSING` (`sqlite3`) | Windows 未安装 `sqlite3` CLI（仅影响 `codex-session`/`workbuddy-session`） | 运行 `winget install SQLite.SQLite` 并重开终端 |
| Codex 新建会话未显示在桌面侧栏 | `create` 底层走官方无头 `codex exec`（`source=exec`），桌面侧栏仅展示交互式会话 | 需要桌面版 UI 实时可见消费时，请对 `list` 出的已有桌面会话（`source=vscode` 等）使用 `send`（`codex queue`） |
| DSH `send` 未消费或 `create` 报 `Bridge operation failed` | DSH 刚更新模型配置后尚未重载，或 `dsh-session-bridge` 插件未加载最新版 | 在 DSH 桌面端重载模型或重启 DSH，随后用 `dsh-session.mjs ping` 确认 `ok: true`、`allow_writes: true` |
