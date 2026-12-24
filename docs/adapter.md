# 桌面适配依据与验收

## 当前依据（2026-10-03）

从本机运行中的 Antigravity 2.19.1 前端及其 FileDescriptorProto 定向确认接口，未使用假定的窗口全局 API。临时逆向资料不作为运行时依赖，也未复制第三方前端源码或整份 schema 进项目。

- 桌面 Language Server 的 HTTPS 端口由 `lsof` 确认，进程参数中的 `--https_server_port` 当前为 0。只选择 `/Applications/Antigravity.app` 的直接子 language server，且只访问其拥有的 `127.0.0.1` 监听端口。
- 根 HTML 中 `window.__APP_CONFIG__` 的 `productName` 当前为小写 `antigravity`。版本必须与当前进程参数 `--override_ide_version` 一致。token 只在内存中使用，不打印、保存或传给 MCP 消费者：
  - 旧版（如 2.19.1 / 2.22.0）：进程参数含 `--csrf_token`，须与根 HTML `window.__APP_CONFIG__.csrfToken` 一致。
  - 新版（2.36.0 起）：桌面主进程改为通过子进程环境变量 `ANTIGRAVITY_SERVER_CSRF_TOKEN` 传入 admin CSRF token，并启用 `AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP=1` 使根 HTML `window.__APP_CONFIG__.csrfToken` 为空字符串；`language_server` 同时在 `~/.gemini/<app_data_dir>/daemon/`（`0700`/`0600`）写入发现文件（`hub_<httpPort>.json`，含 `pid`、`httpsPort`、`httpPort`、`lsVersion`、`csrfToken`）。发现时严格核对 `pid`、`lsVersion`、`httpsPort`/`httpPort` 均归属当前进程监听列表且恰好唯一，并向目标端口根 HTML 核对 `productName`、`appVersion` 与非空 `csrfToken` 一致性。
  - 新版（2.42.0 / 2.43.0 起）：daemon 发现文件中 `httpsPort` 变为 `0`，仅通过 `httpPort` 在 `127.0.0.1` 提供本地 HTTP 端点。发现层保留原有非零 `httpsPort` 强校验；仅当 `httpsPort === 0` 且 `httpPort` 存在于当前进程监听端口列表时回退为本地 HTTP 传输，其余不匹配情形仍 fail-closed。
- Connect JSON 路径为 `/exa.language_server_pb.LanguageServerService/<Method>`；请求使用 `x-codeium-csrf-token`、`Content-Type: application/json`、`Connect-Protocol-Version: 1`。
- 只在这次 loopback 请求上处理本地自签名 TLS。没有重定向、代理、系统信任修改、全局 TLS 关闭或新 HTTP Bridge；同一用户权限下的本地进程属于信任边界。
- `StartCascade` 返回 `cascadeId`；普通客户端 source 为 `CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT`（1）。本工具不传父会话、工具来源或 subagent 描述。
- 前端 `startConversation` 创建后会写乐观摘要；摘要写入适配到 `JetboxWriteSummary`。`UpdateConversationAnnotations` 使用 `cascadeIds`、`annotations.title` 和 `mergeAnnotations:true`。这些步骤不是发送用户模型消息。
- 模型用户消息入口为 `SendUserCascadeMessage`，`items:[{text:...}]`，不是 Agent 间的 `SendAgentMessage`。`GetCascadeModelConfigData` 提供当前模型 ID；ID 允许版本点号。运行中默认保留原配置，显式参数可请求变更。
- 前端将 `MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE` 映射为 Queue，将 `MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION` 映射为 Send Immediately/Interrupt，即下一次模型调用纠正，不保证立即杀进程。
- `GetCascadeTrajectory` 使用 `CLIENT_TRAJECTORY_VERBOSITY_PROD_UI`，必须匹配目标 cascadeId 且完整步骤数一致。发送前记录起点与消息 SHA-256；按用户消息内容匹配，只读取其后的模型公开 response，不返回 thinking/rawThinking。旧回合可能在起点之后完成，必须排除；匹配消息后再出现用户指令时报告归属不确定。
- 停止使用 `CancelCascadeInvocation`，可选 `killBackgroundTasks`、`notifyParent:false`，不调用整树停止。接受取消请求及模型 Idle 都不能证明后台进程全部停止。
- 项目环境使用已有 `projectId` 与 `defaultProjectEnvironment:{}`，不传 `newEnvironmentArgs`。返回的项目环境工作区需与核对过的已有文件夹一致，否则保留已创建状态并报告 partial，不制造已验证的项目归属。
- `GetAllCascadeTrajectories` 返回 `trajectorySummaries` map；请求排除 subtrajectories 后仍需要前端顶级过滤。原始 protobuf JSON 中 sourceMetadata 的 oneof 表现为 `tool`/`sidecar` 字段，不是 Buf JS 的 `payload.case`。
- Antigravity `2.36.0` 中 `GetAllCascadeTrajectories` 仅返回重启后已加载到内存的热会话；同端口、同 `x-codeium-csrf-token` 下的 `product.v1.ConversationService/ListConversations`（分页）与 `GetConversation` 可读取磁盘上的全部冷/热顶层会话。列表与项目汇总合并热摘要（优先）与 `ListConversations`；按 ID 查询/操作时先查热摘要，未命中再按需回退 `GetConversation`；旧版桌面不支持 `ConversationService` 返回 `RPC_REJECTED` 时保持向后兼容，结构漂移则 fail-closed。

顶级过滤排除 `parentConversationId`、`isBattleModeFork`、SIDE_QUESTION、COMMIT_MESSAGE_GENERATION 和 tool 来源。前端还把 UNSPECIFIED/JETBOX/CIDER 放入 local summaries，其余放入 external summaries；只用顶级过滤就声称实际侧栏可见是错误的。

## 验收层级

| 项目 | 当前证据 |
| --- | --- |
| 动态发现、版本/身份/凭据核对 | 当前桌面真实只读通过 |
| 获取摘要、读取被摘要引用的项目 | 当前真实只读通过：284 条摘要、9 个未归档侧栏候选、9 个已读项目 |
| 官方 MCP SDK、stdio 握手、工具调用 | 自动测试通过；探针通过真实 MCP 只读调用 |
| 双宿主安装 | 两边配置指向同一项目，按实际配置启动均发现 8 工具并只读查询成功；Antigravity GUI 刷新后显示 8 个工具启用及新 Skill 描述 |
| 超时、认证错误、响应超限、结构变化、防止重试 | 合成 RPC 与真实临时 HTTPS 测试通过 |
| 创建及注释写入顺序、项目参数、重命名合并 | 合成服务测试通过 |
| 真实空顶级创建 | 经真实 stdio MCP 创建与摘要回读通过；初始 Idle、0 步 |
| 侧栏与回复 UI | 外部 GUI 核对看到测试顶级聊天、目标目录标签、普通/纠正回复及取消提示；MCP 本身仍不读取 UI |
| 真实重命名 | 未独立验收 |
| 项目归属 | 真实 MCP 在已有 antigravity2-cn 默认环境创建成功；摘要 project_id 一致、工作区为项目目录，GUI 项目下面出现测试会话 |
| 模型发送及回复查询 | 真实 MCP 完整流程通过，Gemini 3.8 Flash (Low) 返回测试标记；未打开 UI 预热 |
| 运行中即时纠正 | 发送前观察 Running，interrupt 接受并保留配置，查询匹配纠正指令的新回复通过 |
| 请求停止 | 停止前 Running，取消请求通过，回读和后续查询观察 Idle；未测试杀后台命令 |
| 工具执行、运行中模型/工具配置变更 | 请求路径及合成回归覆盖，未真实执行文件操作或配置切换验收 |

计数是当次快照，不是固定参数。`npm test` 不写真实桌面；真实 MCP 写入验证在用户授权的独立测试会话中完成，含真实 ID 的记录保存在用户级私有运行目录，不复制进项目。UI 验收不会改变 `ui_visible`：服务没有 UI 读取能力。

## 升级与未知结果

2026-10-12：移除版本白名单后，本机 Antigravity 2.22.0 的身份与凭据核对、摘要、引用项目读取和真实 stdio MCP 列表查询通过，写入次数为 0。该次证据不覆盖 2.22.0 的真实写入和 UI 验收。

2026-11-30：适配 Antigravity 2.36.0 的认证变更（移除命令行 `--csrf_token` 与根 HTML 明文 `csrfToken`，改为匹配 `~/.gemini/<app_data_dir>/daemon/` 发现文件并继续核对进程 PID、监听端口、版本号与根 HTML 身份）。本机 2.36.0 只读探针与全量只读 RPC（摘要、项目、模型配置、会话轨迹）通过，写入次数为 0；随后在授权测试会话中通过 2.36.0 冷会话发送与跨顶层会话双向回调实测。

2026-12-01：补齐 Windows（`win32`）进程/端口发现分支（PowerShell `Get-CimInstance Win32_Process` + `Get-NetTCPConnection`，复用同一套 daemon 发现文件与根 HTML 身份校验）以及 DSH 薄插件 Windows Named Pipe（`\\.\pipe\dsh-session-bridge-<user>`）。

2026-12-17：Windows 实机 Antigravity `2.41.2` 只读探针与 MCP 校验通过（兼容 `Get-NetTCPConnection` 返回 `State == 0` 且 `RemoteAddress == 0.0.0.0 && RemotePort == 0` 的监听端口，并为 CLI/服务入口补齐 `realpathSync`）。从本机 `2.41.2` 定向核实 `LanguageServerService/ListProjects`、`LanguageServerService/CreateProject`（请求体 `{ project: { id, name, projectResources: { resources }, isWorkspaceOnly: false, settings: {} } }`，Git 目录使用 `gitFolder`，普通目录使用 `folderUri`）与 `GetCascadeModelConfigData` 只读枚举；新增 `antigravity_list_models`、`antigravity_create_project` 与跨 Agent 可复用的本地任务空间准备模块 `src/workspace.js`（支持 `existing`、`create_dir`、`git_worktree`），并按顺序接入 Antigravity、Codex、DSH 与 WorkBuddy（WorkBuddy 仍保持只读+本地空间准备边界）。上述新增写入路径已由合成及临时 Git 仓库单测覆盖，真实 Antigravity `CreateProject` 与 UI 侧栏显示仍需在用户授权下单独实机验收。

2026-12-23：适配 Antigravity `2.42.0` / `2.43.0` 的 daemon 本地端点变更（`hub_<httpPort>.json` 中 `httpsPort` 为 `0`，本地服务改为监听 `httpPort` 的 HTTP loopback 端点）。`src/discovery.js` 在 `httpsPort === 0` 且 `httpPort` 归属当前进程监听端口时回退返回 `protocol: 'http'`；`src/rpc.js` 新增受控的 `protocol: 'http' | 'https'` 分支（默认 `'https'`，向后兼容旧版），非法协议继续 fail-closed。Windows 实机 Antigravity `2.43.0` 上已实测通过 `antigravity_list_sessions` 与 **Antigravity ↔ Codex** 跨智能体双向回调闭环，`npm test` 全量 51 项测试通过。

2026-12-24：修复 Windows / macOS 重启后 PID 复用撞上 `~/.gemini/<app_data_dir>/daemon/` 中历史残留 `hub_*.json` 导致误报 `DISCOVERY_AMBIGUOUS` 的问题。`src/discovery.js` 的 `daemonRecord()` 先按当前运行进程实际监听的 loopback 端口过滤掉已失效的残留记录；若同一 PID 存在多条**活跃监听**记录仍严格 fail-closed 报 `DISCOVERY_AMBIGUOUS`。全量 `npm test`（52/52）、本机只读 `npm run probe` 以及 **Windows ↔ macOS（均为 Antigravity `2.43.0`）** 跨机双向实时回调闭环均已验证通过。

不设置桌面版本白名单，版本号变化本身不拦截操作。每次连接仍核对进程与 loopback 端点的身份、版本元数据和凭据一致性；操作仍检查实际响应结构。升级后用只读探针确认当前接口可用；若实际字段、枚举或调用发生变化，再针对变化补适配及回归。真实写入和 UI 验收仍须处于用户授权的运行时任务范围内；只读通过不提高未验收写入能力的验证等级。

创建未知时使用工具返回的恢复 ID 做只读查询。找到摘要也要检查顶级过滤、标题和项目归属，之后检查实际侧栏；找不到不等于没有创建，StartCascade 与 summary store 可能出现部分成功。本版本不提供补写、删除或事务恢复工具。

客户端超时应大于适配操作的完整时间预算：每次 RPC 默认 5 秒，发现子命令各 3 秒、候选 HTTPS 根页面各 2 秒。多个步骤累加，不承诺固定低延迟；宿主若取消/断开，写入仍可能完成，须按未知结果核对。进程内一次仅执行一个写操作，多服务进程和 UI 并发修改不受该锁保护。

MCP 协议层使用 [官方 TypeScript SDK v1.x](https://github.com/modelcontextprotocol/typescript-sdk/tree/v1.x)，stdio 行协议遵循 [MCP 2025-11-25 transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)。这些官方资料支持 MCP 部分，不为 Antigravity 私有 RPC 的稳定性作保证。
