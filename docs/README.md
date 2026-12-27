# z9t 文档目录

首次运行请先[准备源码](workflow-agent-delivery.md#准备与启动)，再运行 `bun run z9t --gui --demo`。用本地模拟回答熟悉界面后，去掉 `--demo` 登录自己的模型服务。已有源码和依赖时，运行 `bun run z9t --help` 查看启动选项。

## 按任务查找

| 我想做什么 | 从哪里开始 |
| --- | --- |
| 准备环境、试跑、在任意目录启动 | [便携 Bun 与源码启动](workflow-agent-delivery.md) · [全局命令](../packages/workflow-agent/README.md#把-z9t-装成全局命令) · [Windows 沙箱](workflow-agent-windows.md) |
| 登录订阅、切换模型或使用自己的接口 | [原生登录与旧配置](../packages/workflow-agent/README.md#配置真实服务) · [显式连接示例](workflow-agent-daily-use.md#模型连接) |
| 查命令、引导运行中的任务、管理草稿 | [终端与浏览器对照](workflow-agent-daily-use.md) · [终端命令表](../packages/workflow-agent/README.md#常用操作) · [目标与旁问](workflow-agent-goal-btw.md) |
| 找回旧聊天、换预设、迁移项目路径 | [恢复会话](workflow-agent-resume.md) · [预设与默认绑定](workflow-agent-presets.md) · [目录改名](../packages/workflow-agent/README.md#工作目录改名后继续使用旧会话) |
| 控制谁能读写、运行命令和联网 | [审批与撤销范围](../packages/workflow-agent/README.md#权限后台和恢复边界) · [资源开关](workflow-agent-resource-switches.md) · [临时授权](workflow-agent-presets.md#临时使用预设未启用的工具) |
| 对照 Git 差异、请求只读审查 | [差异与审查](workflow-agent-daily-use.md#查看和审查差异) · [撤销与重试](../packages/workflow-agent/README.md#常用操作) |
| 让工作台记住项目决策、个人偏好和聊天风格 | [项目规则、记忆与模型授权](workflow-agent-memory.md) · [当前工作台协作](workflow-agent-collaboration.md) |
| 使用智能回答卡片或批量查代码 | [卡片试算](../packages/workflow-agent/README.md#浏览器智能回答卡片) · [Code Mode 的用法和限制](verification/code-mode-2026-12-05.md) |
| 管理技能、接入 MCP、核对研究来源 | [技能导入与请求轨迹](workflow-agent-zcode-reuse.md) · [MCP 配置与边界](../packages/workflow-agent/README.md#连接-mcp-外部工具) · [导入研究来源](workflow-agent-daily-use.md#mcp-结果成为研究来源) |
| 排查启动、断流、限流或压缩失败 | [本地诊断](../packages/workflow-agent/README.md#本地诊断) · [会话恢复](workflow-agent-resume.md) · [移植记录](workflow-agent-upstream-backports.md) |

## 遇到问题时

| 情况 | 先检查什么 |
| --- | --- |
| 工作台打不开 | 查看启动终端里的端口和地址。端口冲突时可用 `--gui-port 0`，访问新打印的网址。 [启动说明](workflow-agent-delivery.md#准备与启动) |
| 看不到已登录的模型或历史会话 | 核对 `--home`、`--cwd` 和预设。用 `bun run z9t doctor` 查看本机状态。 [模型连接](workflow-agent-daily-use.md) |
| 项目规则未生效 | 终端用 `/rules`，浏览器到设置中核对所选目录直属的 `AGENTS.md`。 [记忆与规则](workflow-agent-memory.md) |
| 工具读完后一直等 | 先核实工具是否已返回，再对照请求的响应头、首个事件和重试次数。 [消息计时](../packages/workflow-agent/README.md#本地诊断) · [停顿记录](workflow-agent-read-stall.md) · [中断验证](workflow-agent-interrupt-verification.md) |

## 一次离线检查

准备完依赖后，在仓库根目录执行。`--demo` 只使用模拟回答。`doctor` 和 `diagnose` 都可以在离线环境下运行。

```sh
bun run z9t --help
bun run z9t doctor
bun run z9t --demo --print --prompt "你好"
bun run z9t preset list
bun run z9t diagnose
```

应能看到命令帮助、环境状态、一条明确标为本地演示的回答、可用预设和脱敏 JSON。如果 `doctor` 报没有本机凭据，演示仍能继续。想把工作台改用实际登录的模型，先退出演示再运行 `bun run z9t --gui`。

## 开发与验收

- [TUI 与 GUI 修复交接（2026-12-28）](verification/tui-gui-handoff-2026-12-28.md) 列出 13 个场景的复查结果、14 项后续工作、分批顺序与复测方法。
- [交接与待验证事项](../HANDOFF.md) 记录当前实现、测试范围和开发约束。[产品更新记录](../packages/workflow-agent/CHANGELOG.md) 按版本列出用户能感知的变化。
- 工作台代码分布在 [产品入口与本地服务](../packages/workflow-agent/src)、[浏览器界面](../packages/workflow-web/src) 和 [共享消息协议](../packages/workflow-ui-protocol/src)。界面改动先读 [GUI 规范](../AGENTS.md)，再按[自动化检查](verification/local-gui-automated-checks.md)和[人工清单](verification/local-gui-manual-checklist.md)验证。
- [智能卡片设计](workflow-agent-intelligent-ui.md) 和 [两轮修复记录](superpowers/plans/2026-12-22-intelligent-ui-repairs.md) 保留设计及复测依据。协议实现见 [v1 类型与上限](../packages/workflow-ui-protocol/src/intelligent-ui/contract.ts)。
- [任务验收](workflow-agent-acceptance.md) 单列真人试用情况。带日期的评审、计划和 `verification/` 记录用于复查当时的版本，历史命令可能仍使用兼容入口 `agent`。

## 早期设计和专项调查

- [协作对比](workflow-agent-collaboration-comparison-2026-10-19.md)、[首轮界面评审](workflow-agent-ui-review-2026-12-12.md)、[第二轮评审](workflow-agent-ui-review-2026-12-13.md)保留问题编号和复现条件。定位时请同时记录当前提交号。
- [中断恢复记录](workflow-agent-interrupt-verification.md)、[受控 MCP](workflow-agent-mcp.md)和[模型请求头](workflow-agent-opencode-go.md)分别说明实验测了什么。

## OMP 底层参考

z9t 和上游 OMP 各有自己的启动命令、数据目录与工具清单。z9t 用户以两端的 `/help` 为准。开发底层能力时可查 [OMP 命令行](cli-reference.md)、[模型](models.md)、[会话压缩](compaction.md)、[断流与重试](non-compaction-retry-policy.md)、[SDK](sdk.md) 和[工作区包清单](../README.md#monorepo-packages)。
