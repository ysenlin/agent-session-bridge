# DeepSeek Harness（DSH）会话桥接薄插件规划

> 状态：规划中（基于 2026-12-01 本机 DeepSeek Harness 桌面端只读摸底，尚未实施代码写入）。

## 1. 架构定位

在本项目的**两层架构（技能层 + MCP / 桥接驱动层）**中，三端采用各自最薄、最抗升级的接入形态：

| 端 | 寻址 URI | 驱动层 | 技能层 |
| --- | --- | --- | --- |
| Antigravity | `antigravity://<session_id>` | 本地 stdio MCP（`src/server.js`） | `skills/antigravity-session` |
| Codex | `codex://threads/<thread_id>` | 官方 CLI + 只读 SQLite（无需重型 MCP） | `skills/codex-session` |
| DeepSeek Harness | `dsh://<session_id>` | **Cordis 本地薄插件 `dsh-session-bridge`**（本规划） | 后续新增 `skills/dsh-session` 或归入统一技能入口 |

## 2. 本机一手摸底结论（不逆向私有认证）

1. **进程与框架**：`DeepSeek Harness.app` 启动 `@deepseek-ai/dsh-desktop-host`，以 Cordis 插件框架加载 `~/.dsh/profiles/desktop`（包含 `cordis.yml`、`cordis.patch.yml`）与 `~/.dsh/local-plugins/`。
2. **认证边界**：桌面端内嵌 Web 服务监听本地随机端口，未认证访问返回 `401 (dsh web authentication required)`；其 Web auth token 仅经由 Node IPC（`process.send`）传给 Electron 主进程，不暴露在进程参数或明文发现文件中。
3. **官方进程内服务**：DSH 启动后的应用上下文（`ctx`）内部直接提供 `ctx.get("sessions")`、`ctx.get("sessionPersistence")` 与 `workspace/session-activity` 扩展点，会话持久化在 `~/.dsh/sessions/`。
4. **核心决策**：**不逆向抓取 DSH Web token，不修改已安装应用包**；改为通过 DSH 官方 Cordis 本地插件体系挂载一个极薄的 `dsh-session-bridge` 插件，直接在进程内受控调用官方 `sessions` 服务。

## 3. 薄插件设计（`dsh-session-bridge`）

### 3.1 传输与权限边界
- **监听端点**：用户独占本地 Unix Domain Socket（如 `~/.dsh/session-bridge.sock`，目录 `0700`，socket 文件 `0600`），仅本机同用户进程可访问，不开放 TCP 端口。
- **写门禁**：默认只读；写入能力（`send` / `stop`）需显式配置开关（如 `allowWrites: true`）且须处于用户授权的任务范围内。
- **生命周期**：随 Cordis 插件上下文启动创建、退出清理（处理陈旧 socket 残留检查，避免误删活跃实例）。

### 3.2 统一最小协议（NDJSON / JSON-RPC over Unix Socket）
对齐本项目的跨智能体 5 个最小原语：

| 方法 | 类型 | 说明 |
| --- | --- | --- |
| `list` | 只读 | 通过 `sessions` + `sessionPersistence` 枚举顶层会话（分页、过滤），返回统一 `uri: "dsh://<id>"`、标题、工作目录、状态与更新时间 |
| `inspect` | 只读 | 读取指定 `dsh://<id>` 的运行状态、活跃任务与最近公开回复（不暴露私有思考与凭据） |
| `send` | 写入 | 向指定顶层会话投递用户消息，支持可选 `reply_to`（如 `antigravity://<id>` 或 `codex://threads/<id>`）以触发零轮询双向回调；返回 `retry_allowed: false` |
| `reply` | 只读 | 按发送起点回读该次消息对应的完成回复（作为非回调场景的兜底查询） |
| `stop` | 写入 | 请求取消指定会话的当前执行，不删除会话或回滚文件 |

### 3.3 双向互通（DSH 作为发起方 / 回调方）
- DSH 桌面端配置同一份 `antigravity-session` MCP（用于回调 Antigravity）及 `skills/codex-session`（用于回调 Codex），即可形成 **Antigravity ↔ Codex ↔ DeepSeek Harness** 三角双向实时回调闭环。

## 4. 风险与升级兼容约束
- **桌面升级静默禁用风险**：DeepSeek Harness 桌面端升级时可能重置或禁用非官方锁步插件（参考本机 `dsh-upgrade-doctor` 经验）。因此插件应保持**零第三方重依赖**，并在安装脚本中保留独立备份与状态探针（`dsh-bridge probe`）。
- **数据脱敏**：探针与日志绝不记录 token、完整消息正文或真实项目凭据；自动测试全部使用合成 Cordis 上下文与临时目录 socket。

## 5. 分阶段实施路线
1. **Milestone 1（只读探针）**：核对 `~/.dsh/local-plugins/` 插件 manifest 与 `ctx.get("sessions")` / `sessionPersistence` 真实方法签名，落地只读 `list` / `inspect` + Unix Socket 探针与单元测试。
2. **Milestone 2（受控写入与双向回调）**：补齐 `send` / `reply` / `stop` 与 `allowWrites` 门禁，在用户授权的独立测试会话中验收 **Antigravity ↔ DSH** 与 **Codex ↔ DSH** 双向回调。
3. **Milestone 3（技能层收口）**：补充 `skills/dsh-session`（或归入统一多智能体会话技能的 `references/`），纳入仓库统一测试与文档。
