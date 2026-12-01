# 跨机多宿主会话通信架构方案（macOS ↔ Windows 等多机联邦）

> 目标：让运行在不同机器（如 macOS 笔记本与 Windows 台式机/工作站）、不同智能体宿主（Antigravity / Codex / DeepSeek Harness / WorkBuddy）中的独立顶层会话，能够安全、低延迟地互相发现、派发任务与事件驱动回调。

---

## 1. 核心原则：绝不直接暴露本机私有 RPC

各桌面智能体的本地接口（Antigravity 的 `127.0.0.1` 自签名 HTTPS + CSRF token、Codex 的本地 SQLite/daemon、DSH 的 `0600` Unix Socket）均严格绑定在 **loopback / 本机用户权限边界** 内：

- **禁止**把 `language_server` 端口或未鉴权的本地 Socket 直接映射到局域网/公网。
- **正确做法**：每台机器在本机运行一个极薄的 **Session Gateway（单机统一会话网关）**，对外只通过零信任加密隧道暴露统一、最小权限的联邦协议；对内复用本机已有的两层驱动（Antigravity MCP 核心、Codex CLI、DSH Socket）。

```mermaid
flowchart LR
  subgraph MAC["macOS 节点 (host: mac-studio)"]
    M_AGY["Antigravity 会话"]
    M_CDX["Codex 会话"]
    M_GW["Session Gateway (mac-studio)"]
    M_AGY <--> M_GW
    M_CDX <--> M_GW
  end

  subgraph NET["零信任加密传输层 (Tailscale / WireGuard / SSH 隧道 + 双向令牌/mTLS)"]
    TUN(("加密隧道"))
  end

  subgraph WIN["Windows 节点 (host: win-dev)"]
    W_GW["Session Gateway (win-dev)"]
    W_AGY["Antigravity (Windows)"]
    W_CDX["Codex (Windows)"]
    W_DSH["DSH (Windows)"]
    W_GW <--> W_AGY
    W_GW <--> W_CDX
    W_GW <--> W_DSH
  end

  M_GW <--> TUN <--> W_GW
```

---

## 2. 统一联邦寻址（Host-Qualified URI）

把现有的单机 URI 无缝升级为带 `host` 的联邦 URI，单机调用时省略 `host`（默认 `local`）：

- 本机：`antigravity://<session_id>`、`codex://threads/<uuid>`、`dsh://<session_id>`
- 跨机：`agent://<host>/<runtime>/<session_id>`
  - 示例：`agent://win-dev/antigravity/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`
  - 示例：`agent://mac-pro/codex/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`

**最大收益**：**跨机事件驱动双向回调完全复用单机模式**！
- macOS 的 Antigravity 会话向 `agent://win-dev/antigravity/<win_id>` 发消息时，只需附带 `--reply-to agent://mac-pro/antigravity/<mac_id>`。
- Windows 会话完成后，直接通过本机网关把回调发回 `mac-pro` 网关，由 `mac-pro` 网关投递到 macOS 会话并自动唤醒——**跨机器依然零轮询**。

---

## 3. 传输与安全层设计（推荐分两档）

### 档位 A（个人多机最快落地，零公网暴露）：Tailscale + Gateway HTTP/JSON-RPC
1. 两台机器加入同一个 **Tailscale**（或 WireGuard）私有组网，节点间获得稳定内网域名（如 `win-dev.tailnet.ts.net`）。
2. 每台机器的 `Session Gateway` **只监听 Tailscale 接口或 `127.0.0.1`**（绝不 `0.0.0.0`），请求强制校验：
   - 节点级高熵 Bearer Token（存储在各自系统钥匙串 / Windows Credential Manager，绝不进仓库）；
   - `allowWrites` 独立开关 + 方法白名单（仅允许 `ping` / `list` / `inspect` / `send` / `reply` / `stop`，禁止任意 shell 执行与删除会话）；
   - 请求幂等键 `request_id`（UUID）与单节点写锁。
3. 备选免组网形态：通过 **SSH 端口转发**（`ssh -N -L 127.0.0.1:19401:127.0.0.1:19400 win-dev`）把远端 `win-dev` 网关映射到本地端口，零新增网络暴露面。

### 档位 B（跨公网 / 无内网直连）：私有轻量 Relay（可选演进）
- 仅在两台机器无法 P2P 组网时引入极薄中继（WebSocket 长连 + 端到端 HMAC/签名，Relay 只转发密文帧、不落地聊天内容）。

---

## 4. Windows 端 Antigravity 驱动适配要点

当前 [src/discovery.js](../src/discovery.js) 仅支持 `darwin`（依赖 `ps` 与 `lsof`）。要让 Windows 成为联邦节点，只需补一个约 60 行的 `win32` 发现分支：

1. **进程发现**：用 PowerShell `Get-CimInstance Win32_Process`（替代已弃用的 `wmic`）定位父进程为 `Antigravity.exe` 的子进程 `language_server.exe`，读取 `ProcessId` 与 `CommandLine` 中的 `--override_ide_version` 和 `--app_data_dir`。
2. **端口核对**：用 `Get-NetTCPConnection -OwningProcess <pid> -State Listen`（仅取 `127.0.0.1`）替代 `lsof`。
3. **凭据与身份校对**：与 macOS 共享同一套逻辑——读取 `%USERPROFILE%\.gemini\<app_data_dir>\daemon\hub_<port>.json`（`pid`、`httpsPort`、`httpPort`、`lsVersion`、`csrfToken`），并访问 `https://127.0.0.1:<httpsPort>/` 校对 `window.__APP_CONFIG__`。
4. **RPC 与冷会话**：`src/rpc.js` 与 `src/sessions.js` 已经是纯 Node 标准库，**无需改动即可在 Windows 上直接运行**！
5. **DSH 在 Windows**：`dsh-session-bridge` 只需把监听路径在 `win32` 切换为 Named Pipe（`\\.\pipe\dsh-session-bridge-<user>`），与 WorkBuddy 的 `wbipc` 做法完全一致。

---

## 5. 已落地的模式 B 实现（VPN 内网 IP + 6 位短码配对 + HMAC-SHA256）

已在本仓库完成零外部依赖实现，默认假设多机通过 VPN 隧道处于同一私有内网（不暴露公网）：

- **鉴权与配对状态机**：[src/gateway-auth.js](../src/gateway-auth.js)
  - 启动加 `--pair` 颁发一次性 6 位数字配对码（5 分钟有效、单次消费、连续输错 5 次锁定）；
  - 配对成功后签发 256-bit 高熵持久密钥，以 `0600` 存入 `~/.local/state/agent-session/gateway/`（不入库）；
  - 日常所有 `/rpc` 请求使用 `HMAC-SHA256(secret, timestamp.nonce.method.path.sha256(body))` + ±60 秒时钟窗口 + Nonce 重放保护 + `timingSafeEqual` 比对。
- **单机统一网关**：[src/gateway.js](../src/gateway.js)（`npm run gateway -- --host <VPN_IP> --port 19400 --name <host> --allow-writes --pair`），统一路由本机 `antigravity` / `codex` / `dsh` / `workbuddy` 四个驱动。
- **跨机消费端**：[skills/remote-session/scripts/remote-session.mjs](../skills/remote-session/scripts/remote-session.mjs) 与 [SKILL.md](../skills/remote-session/SKILL.md)。
- **Windows 适配**：[src/discovery.js](../src/discovery.js) 已补齐 `win32` 发现分支（合成测试覆盖，待在真实 Windows 桌面运行 `npm run probe` 验收）。
