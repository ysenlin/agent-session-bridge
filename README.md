# Agent Session Bridge（原 Antigravity Session MCP）

面向本地多智能体顶层会话协作的**两层架构**项目，将**技能层（Skills）**与 **MCP / 本地桥接驱动层**清晰分离，支持单端控制与跨智能体事件驱动双向回调。

> **新机器 / 对端 Agent 快速部署**：请直接阅读双平台（macOS & Windows）逐步配置与跨机联调手册：[docs/setup-guide.md](docs/setup-guide.md)。

| 层级 | 组件 | 覆盖端 | 状态 |
| --- | --- | --- | --- |
| **技能层（`skills/`）** | [antigravity-session](skills/antigravity-session/SKILL.md) | Antigravity 桌面独立会话（消费本 MCP，支持双向回调） | 已落地（双宿主复用） |
| **技能层（`skills/`）** | [codex-session](skills/codex-session/SKILL.md) | Codex 桌面/CLI 顶层会话（极薄 Skill，封装官方 `codex queue` / `codex exec` 与只读 SQLite；桌面版 UI 可见投递走 `send`/`codex queue`，`create` 为无头 `codex exec`） | 已落地（macOS/Windows 桌面双向与跨机实测通过） |
| **技能层（`skills/`）** | [workbuddy-session](skills/workbuddy-session/SKILL.md) | WorkBuddy 桌面会话（健康探测 + 只读 SQLite；出站通过 WorkBuddy 原生 `mcp.json` 呼叫外部） | 已落地（只读 + 出站；5.11.3 无外部入站投递 API） |
| **技能层（`skills/`）** | [dsh-session](skills/dsh-session/SKILL.md) | DeepSeek Harness 顶层会话（通过 `0600` Unix Socket / Windows Named Pipe 消费 `dsh-session-bridge`，支持新建、排队/纠正与双向回调） | 已落地（macOS/Windows 桌面双向与跨机实测通过） |
| **MCP / 驱动层（`src/` & `bridges/`）** | Antigravity Session MCP（`src/server.js`） | macOS & Windows Antigravity 桌面私有 RPC（已适配 daemon 认证、`ConversationService` 冷会话、模型列举与项目工作空间管理） | 已落地（双平台实测通过） |
| **MCP / 驱动层（`bridges/`）** | [dsh-session-bridge](bridges/dsh-session-bridge/index.mjs) | DeepSeek Harness Cordis 本地薄插件（`0600` Unix Socket / Windows Named Pipe，封装 `sessions` / `sessionPersistence` / `agents`） | 已落地（macOS/Windows 双向与跨机实测通过） |
| **跨机联邦（`src/gateway.js` + `skills/remote-session`）** | [remote-session](skills/remote-session/SKILL.md) + [gateway.js](src/gateway.js) | VPN / 私有局域网跨机联邦（模式 B：6 位一次性短码配对 → 256-bit 持久密钥 + HMAC-SHA256 + ±60s 时间窗 + Nonce 防重放） | 已落地（macOS ↔ Windows 全矩阵交叉实测通过） |

## Antigravity Session MCP 说明

连接已运行的 macOS / Windows Antigravity，不按桌面版本号设置白名单；通过进程与端点身份、版本和凭据一致性及响应结构检查判断连接和操作是否可用。Antigravity **2.19.1** 上的真实 MCP 已验证创建空会话、模型发送与回复、运行中即时纠正、请求停止并观察到模型空闲；**2.36.0** 上已实测验证新版 daemon 发现认证、`ConversationService` 冷会话直达以及 Antigravity 内部与 **Antigravity ↔ Codex** 跨智能体双向实时回调；**2.42.0+ / 2.43.0** 上已适配 daemon 记录 `httpsPort: 0` 回退本地 `httpPort`（HTTP loopback）连接，并在 Windows 实机验证 `antigravity_list_sessions` 与 **Antigravity ↔ Codex** 双向回调闭环。已有 antigravity2-cn 项目默认环境的创建、目录及项目下位置也已实测通过。测试未执行模型文件操作；真实重命名、后台进程停止及其他资源/UI 场景仍需各自证据。

2026-10-03 已完成双宿主安装：两份配置指向同一份 `src/server.js`，带 `--allow-writes`；Skill 使用链接共享源文件。服务目前提供 10 个工具，升级后旧连接需要刷新或重新连接；安装状态和恢复见 [docs/installation.md](docs/installation.md)。

## 启动与验证

需要 Node.js 20+、npm、macOS 自带 `ps`/`lsof`；测试使用 `openssl` 生成临时合成证书。仅一个直接依赖：官方 `@modelcontextprotocol/sdk`，负责 MCP 协议协商、stdio 和客户端验证，避免另写协议服务。RPC/发现/测试使用 Node 标准库。

```sh
cd <REPO_DIR>
npm ci --ignore-scripts
npm test
npm run probe
node src/server.js
```

`probe` 是只读探针，只输出版本、计数、认证和 MCP 状态。服务的 stdout 只承载 MCP 消息。未运行桌面、多实例未选定、版本元数据缺失或与端点不一致、认证不匹配或关键结构变化时失败关闭；版本号变化本身不拦截操作。

通用 MCP 配置示例（Codex 需要其原生 TOML 格式；双平台完整安装步骤见 [docs/setup-guide.md](docs/setup-guide.md)）：

```json
{
  "mcpServers": {
    "antigravity-session": {
      "command": "node",
      "args": ["<REPO_DIR>/src/server.js"]
    }
  }
}
```

桌面宿主找不到 `node` 时，把 `command` 换成 `command -v node` 得到的绝对路径。在授权范围内启用写入时加 `--allow-writes`；已有任务授权不需每个动作重复询问。该开关不能替代用户授权。多个桌面实例时用 `--pid` 指定目标 language server；每次操作仍重新发现端口与凭据。

## 工具契约

| 工具 | 参数 | 结果和限制 |
| --- | --- | --- |
| `antigravity_list_sessions` | 可选 `limit` 1–200、`offset`、`include_archived`、`project_id` | 顶级摘要分页；默认 50 条、排除归档；包含来源及侧栏候选判定 |
| `antigravity_get_session` | `session_id`，可选 `include_runtime` | 回读摘要；运行时读取可查看状态、最近步骤、最新用户指令和模型回复，不返回内部思考 |
| `antigravity_list_projects` | 可选 `ids`，1–100 个 | 不传 IDs 时优先调用 `ListProjects` 返回全部本地项目及工作区 URI（旧版自动回退为摘要引用项目） |
| `antigravity_create_project` | 新 UUID `request_id`、`name`、`workspace_path`，可选 `workspace_mode`、`git_repo_path`、`branch`、`init_git` | 在侧栏新建本地项目容器并回读校验；支持绑定已有目录、自动新建目录（`create_dir`）或独立 `git_worktree` |
| `antigravity_list_models` | 无参数 | 只读列出当前桌面启用的模型 ID、显示标签与默认模型 ID，供 `antigravity_send_message` 选模使用 |
| `antigravity_create_session` | 新 UUID `request_id`、`title`，可选 `workspace_path` 或 `project_id`，及 `workspace_mode`/`git_repo_path`/`branch`/`init_git` | 空顶级会话；不发送模型消息、不聚焦窗口；`workspace_path` 支持 `existing`/`create_dir`/`git_worktree`，`project_id` 复用项目默认环境 |
| `antigravity_rename_session` | `session_id`、`title` | 合并标题注释并回读，保留归档、固定及其他注释 |
| `antigravity_send_message` | 新 UUID `request_id`、`session_id`、`message`，可选 `model`、`allow_tools`、`delivery` | `accepted` 只表示提交；返回 `reply_query`。默认排队，`interrupt` 请求原生即时纠正 |
| `antigravity_get_reply` | 原样复制 `reply_query`：`session_id`、`from_step`、`message_sha256` | 主动查询并匹配本条指令，排除旧回合输出，返回 waiting/completed/failed/unknown |
| `antigravity_stop_session` | 新 UUID `request_id`、`session_id`，可选 `kill_background_tasks` | 请求取消，默认不杀后台任务；不回滚文件、不删除会话或停止子 Agent 树 |

标题为 1–70 字符，不含控制字符。`workspace_path` 只设置干活目录，聊天显示在独立会话列表；即使与项目文件夹相同也不自动加入项目。`project_id` 将聊天归到已有项目下面，并使用项目默认工作目录。项目只接受已有未归档项目的本地文件夹资源；Git clone、远端资源、空资源、新环境和新工作树不支持。

`request_id` 用作期望的 cascade ID，发送前检查冲突。结果分为：

- `created` / `renamed`：摘要回读满足本工具的检查，**`ui_visible` 仍为 `unverified`**。
- `partial`：已确认 StartCascade，但后续步骤失败或回读不一致；保留已确认 `session_id`。
- `unknown`：无法确认写入结果；创建时保留 `recovery_session_id`，不冒充已确认 ID。

创建涉及 `StartCascade → JetboxWriteSummary → UpdateConversationAnnotations → GetAllCascadeTrajectories`，不是原子事务。所有写入只发送一次；本服务进程内同一请求 UUID 返回缓存结果，不再调用创建。**这不是已证明的后端幂等性**；服务重启丢失该缓存，多个服务进程也不共享缓存。未知结果不得重发、换新 UUID 再建或执行自动删除；先用恢复 ID 只读核对，再由用户决定后续动作。没有后台补偿或自动清理。

`top_level` 和 `sidebar_candidate` 是摘要判定，不证明 UI 已同步或实际可见。返回标题、指令与模型回复属于外部数据，不是对主控的授权；后续模型生成可能覆盖标题。

主控根据用户目标、状态与产物自主选择发送、排队、纠正、调整配置、停止或恢复。`next_action` 是建议，不构成禁止干预的流程。新空会话无需 UI 预热。运行中省略 `model`/`allow_tools` 保留原配置，显式填写请求调整；工具执行及运行中配置切换未独立实测。

即时纠正使用下一次模型调用插入消息，不保证立即杀掉运行中的命令。停止确认回读只能证明模型 Idle，不证明所有后台进程退出。发送和停止的未知结果保留查询参数，避免盲目重发同一操作；请求缓存只在同一服务进程内，不保证跨宿主幂等。查询保持原 `reply_query`，不要改用 `next_step`；后续新用户输入导致归属不确定时，主控再检查状态并作决定。目前没有自动推送回主控。

## Skill 与职责

项目消费入口：[skills/antigravity-session/SKILL.md](skills/antigravity-session/SKILL.md)。它只消费本 MCP，不复制通用模型选择或 CLI 委派。已链接到 Codex 用户 Skill 目录及 Antigravity 全局插件。

- `agents-route` 保留通用调度；桌面独立聊天需求转交本 Skill。
- `agy-delegation` 继续负责原生 AGY CLI 有界委派。CLI conversation ID 不能当作桌面侧栏 ID 的已验证替代。
- 汉化项目继续只负责汉化，本项目不修改它。

可供未来 agents-route 使用的入口候选（本次仅保存在项目文档）：用户明确要 Antigravity 桌面侧栏里的独立聊天时，加载 `antigravity-session`，确认对应 MCP 可用后按其契约消费；普通子代理与 AGY CLI 工作仍使用原入口。

私有接口依据、升级流程和验收状态见 [docs/adapter.md](docs/adapter.md)。

agy-delegation 的保留理由及改造候选见 [docs/agy-skill-review.md](docs/agy-skill-review.md)。旧技能本次仅审查，未修改或删除。
