# agy-delegation 与桌面会话 Skill 的职责检查

2026-10-03 检查本机 `agy-delegation`、配套 UI metadata 和当前 AGY CLI help。这里只给出审查及改造候选，没有修改、迁移或删除个人技能。

结论：保留 CLI 委派能力。后续 Session MCP 已扩展为发送、选择模型、查看运行状态、查询回复、运行中纠正及停止，并完成文字回复/纠正/停止实测。CLI 仍有独立执行、沙箱、工作目录与恢复流程；桌面工具执行、运行中配置更改未完整实测，尚无完整替代依据。主控按任务对象和条件选择入口，不由本技能固定所有调度。

| 用户目标 | 适用入口 |
| --- | --- |
| 在 Antigravity GUI 侧栏创建一个独立聊天、列出或改名 | antigravity-session Skill + Session MCP |
| 通过 AGY CLI 完成读取、分析、编码、测试、审查或生成草稿 | agy-delegation |
| 通用计划与任务调度 | agents-route；依实际对象转交上述入口 |
| 给 GUI 聊天发送任务、读取回复、纠正或停止 | antigravity-session 的 send/get_reply/get_session/stop 工具；桌面 ID 与 CLI ID 分开核对 |

建议对 agy-delegation 做三个小改动：

1. 将 description 中宽泛的 `external agents` 收窄到明确的 Antigravity CLI 委派；补充 GUI 独立聊天转交 antigravity-session。
2. 补充 ID 边界：CLI `conversation_id` 用于 CLI 恢复/核验，不是 GUI 侧栏会话可见性的证据。用户要求 GUI 时不能静默转成 CLI 执行。
3. 去掉入口中的旧模型快照和硬编码示例模型，用现有 `models` 实时查询选取确切 ID；保留目标工作区、沙箱、参数顺序、Windows pwsh 和主控核验规则。

本机当前 `agy --version` 为 1.2.14；现有 Skill 记录的是 1.1.28、2026-09-09 的模型盘点。该历史记录自己标注了需现场查询，因此不等于已证实运行故障，但继续放在主入口中容易造成误选，保留现场查询契约更清楚。

最小改造候选：

```text
description: 通过原生 Antigravity CLI 委派并核验有界任务；适用于明确的 AGY CLI 读取、分析、编码、测试、审查与草稿任务。Antigravity GUI 独立聊天的创建、查询、改名使用 antigravity-session。

Desktop sessions:
- 用户指定 GUI 侧栏独立聊天时转交 antigravity-session，不以 CLI 创建替代。
- CLI conversation_id 只作为 CLI 任务追踪与续聊依据；不据此宣称 GUI 可见。
- 模型 ID 和参数以当前工作区的 CLI help/models 为准。
```

新旧能力没有完整替代关系，因此没有下线依据。只有用户明确放弃 CLI 委派，或者新桌面工具在任务发送、结果读取、恢复与隔离方面形成经过验证的替代，才重新评估下线。
