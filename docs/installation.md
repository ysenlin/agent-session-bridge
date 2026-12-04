# 本机安装与维护

2026-10-03，用户同意“一份实现、两边接入”后完成以下本地安装，没有重启或修改 Antigravity 应用包，没有改动旧个人 Skill 或通用调度入口。

## 实际入口

| 宿主 | 入口 | 维护方式 |
| --- | --- | --- |
| Codex MCP | `~/.codex/config.toml` 中 `mcp_servers.antigravity-session` | 原生 `codex mcp add` 注册，指向项目服务 |
| Antigravity MCP | `~/.gemini/config/mcp_config.json` 中 `mcpServers.antigravity-session` | 原生 `agy mcp add` 注册，指向同一服务 |
| Codex Skill | `~/.agents/skills/antigravity-session` | 目录链接到项目 `skills/antigravity-session` |
| Antigravity Skill | `~/.gemini/config/plugins/antigravity-session/skills/antigravity-session/SKILL.md` | 实际插件/技能目录，SKILL.md 文件链接到同一项目源文件 |
| Antigravity manifest | 插件目录 `plugin.json` | 文件链接到项目 `adapters/antigravity/plugin.json` |
| Codex Session Skill（跨宿主单点） | `~/.agents/skills/codex-session` | 目录软链到项目 `skills/codex-session`（Antigravity 与 Codex 均扫描 `~/.agents/skills/`，不再重复安装到插件目录） |
| WorkBuddy Session Skill（跨宿主单点） | `~/.agents/skills/workbuddy-session` | 目录软链到项目 `skills/workbuddy-session`（只读探针 + SQLite；支持 WorkBuddy 5.11.3） |
| DSH Session Skill（跨宿主单点） | `~/.agents/skills/dsh-session` | 目录软链到项目 `skills/dsh-session`（通过 `0600` Unix Socket 消费 `dsh-session-bridge`） |
| Remote Session Skill（跨宿主单点，可选叠加层） | `~/.agents/skills/remote-session` | 目录软链到项目 `skills/remote-session`（模式 B 短码配对 + HMAC-SHA256 跨机联邦） |
| WorkBuddy MCP（出站） | `~/.workbuddy/mcp.json` 中 `mcpServers.antigravity-session` | 指向同一项目 `src/server.js --allow-writes`，保留其他已有 MCP 条目与 `0600` 备份 |
| DSH 薄插件（入站/双向） | `~/.dsh/profiles/desktop/node_modules/dsh-session-bridge` + `package.json` + `cordis.patch.yml` | 目录软链到项目 `bridges/dsh-session-bridge`（零外部依赖，不修改 `pnpm-lock.yaml`），重启 DSH 后监听 `~/.dsh/session-bridge.sock` |
| DSH MCP（出站免沙箱） | `~/.dsh/profiles/desktop/cordis.patch.yml` 中 `mcp-manager` → `servers.antigravity-session` | 在 DSH Host 侧直接拉起同一份 `src/server.js --allow-writes`，避免 Agent bash 沙箱拦截 `/bin/ps`，保留 `0600` 备份 |

没有复制服务源码、依赖或 Skill 的正文到宿主；两个 stdio 进程独立，写锁和请求缓存不跨宿主共享。项目目录移动、删除或源文件失效会破坏两边入口。

本次注册使用 Node 的实际稳定安装路径，而非 `fnm_multishells` 临时路径。两份参数均为项目 `src/server.js` 和 `--allow-writes`。具体创建、发送或停止应在用户任务授权范围内；已有授权不重复询问。安装阶段没有写真实会话，随后授权的运行时验证使用独立测试聊天。

示例命令（首次安装前检查同名条目，更新已有条目时先核对差异）：

```sh
node_path="$(node -p 'process.execPath')"
codex mcp add antigravity-session -- "$node_path" \
  /Users/ysl/projects/agent-session-bridge/src/server.js --allow-writes
agy mcp add antigravity-session -- "$node_path" \
  /Users/ysl/projects/agent-session-bridge/src/server.js --allow-writes
```

`agy mcp add` 的 `--` 确保服务参数不会被 CLI 当成自身参数。不要重复添加插件中的 MCP 配置，避免同一服务被多处注册。Codex 用户 Skill 目录与 symlink 支持依据 [官方 Build skills](https://learn.chatgpt.com/docs/build-skills)；Codex 配置依据 [官方 MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)；Antigravity 原生目录及 manifest 依据 [官方 Plugins](https://antigravity.google/docs/plugins)，服务注册依据 [官方 MCP](https://antigravity.google/docs/mcp)。

## 当前验证

最初安装时下面的 5 工具快照有效。随后服务扩展为 8 个工具，真实 stdio MCP 完整创建、发送、回复、运行中纠正和停止测试通过。旧进程需刷新或重新连接；两边 Skill 链接仍读取同一源文件。

本次已再次按两份实际配置启动服务：各发现 8 个工具、只读查询通过。Antigravity GUI 已刷新并显示 8 个工具启用，更新后的 Skill 描述也已加载；测试会话、目标目录标签、两条测试回复和取消执行提示在 UI 可见。Codex 当前聊天仍未自动加载新工具，需要新聊天或宿主刷新；没有绕过电脑操作工具对 Codex UI 的限制。

- 原有 Codex MCP 条目与 Antigravity MCP 条目在内存中前后比较保持一致，未把完整配置或凭据写入项目。
- `agy plugin validate` 通过已安装插件，包含链接的 SKILL.md。
- 从两份实际宿主配置独立启动服务：各发现 5 个工具，只读查询成功，当前返回 9 个未归档顶级会话；写入次数为 0。
- Antigravity 设置 → 个性化 → Refresh MCP servers 后，GUI 显示新服务 5 个工具启用，新 Skill 来自 `Plugin: antigravity-session`，Skill 数量由 19 变为 20。这确认当前版本支持此文件链接布局和刷新。
- 最初安装阶段没有发送模型任务。后续真实执行验证已在明确授权的测试会话中完成；Codex 当前聊天的工具目录依然没有自动更新。

维护项目 Skill 后无需手工同步副本；两边都读取同一源文件。Antigravity 使用界面 Refresh MCP servers 刷新当前自定义资源；服务代码改变后重新启动对应 MCP 进程。若 Node 版本路径变化，重新核对并更新两个 command。无需建立额外常驻 Bridge。

## 恢复

本次安装前的两份配置备份保存在 `~/.local/state/antigravity-session/install-backups/` 的时间戳目录，目录权限 0700，备份文件 0600，不在仓库。恢复时先检查安装后的其他配置修改；不要直接以整份旧备份覆盖后来新增的配置。

如用户明确要求卸载本能力，可用两个宿主原生 MCP remove 命令移除 `antigravity-session` 条目，再仅移除已核对的本 Skill 链接及本插件的三个文件入口；保留项目源码、其他插件、旧 agy-delegation 和备份。不要按不受限制的递归删除或整体配置回滚处理卸载。
