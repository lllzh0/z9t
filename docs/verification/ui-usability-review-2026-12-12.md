# z9t TUI / GUI 只读审查报告

日期：2026-12-12

范围：`packages/workflow-agent`（产品控制层、TUI）、`packages/workflow-web`（本地浏览器工作台）、`packages/workflow-ui-protocol`（GUI 协议）、`packages/tui`（终端组件）。

审查方式：源码只读审查 + 本地演示实跑。GUI 使用 `bun run z9t --gui --demo`，在隔离的 `/tmp` 数据目录下走查 1280×720、700×800、390×780；TUI 使用 120×40 PTY 实际启动，检查首屏、F2、Ctrl+P、`/help`、Ctrl+G 和第二个只读窗口。未修改产品源码，仓库原有未提交改动保持原样。演示服务与临时进程已停止。

未覆盖：真实模型、真实工具审批、自动压缩、Windows 实机、中文输入法人工测试。标注“代码审查”的结论来自协议与实现，不应视为实机复现。

---

## 总体判断

TUI 的命令与安全控制明显更成熟：计划模式、授权档位、撤销、diff/review、usage/context、goal、trace、预设和 MCP 都有实际入口。GUI 的审批差异预览、草稿持久化、控制租约、断线恢复、排队/引导和项目任务也做得比较完整。

但两个界面目前更像“同一后端的两套不同产品”，而不是同一产品的两种视图：

1. GUI 的只读窗口不是一个可用的只读模式，会出现点击无反应、输入无法保存、审批按钮看似可点但静默失效。
2. GUI 缺少会话生命周期操作：撤销、重试、压缩、上下文/费用、goal 管理都没有，长任务用户被迫回终端。
3. 安全信息在 GUI 中被弱化：一键选择“完全访问”没有“无沙箱”警告；审批只展示原始 JSON，不展示风险/审核原因；拒绝不能说明理由。
4. TUI 的只读查看存在系统性回归：`/help`、`/diff`、`/review`、`/usage` 都通过可编辑的 `editor` 打开，实际视口停在文末，且底部显示不适用的编辑器快捷键。
5. TUI 与 GUI 的能力矩阵分裂：项目任务、记忆、个人人设、团队、会话整理只在 GUI；撤销、diff/review、usage/context、goal 只在 TUI。用户在两个窗口之间往返，且“任务”一词指向两个不同对象。

---

## P0：会误导用户或造成数据/安全风险

### 1. GUI 只读窗口不是可用的只读模式

**实测场景**：打开第二个标签页后，窗口显示“只读 / 接管控制”。此时：

- 点击左侧会话按钮，没有任何反应，也没有提示。
- “历史消息”“查找本会话”“文件”“搜索会话”要么被禁用，要么打开后无内容。
- 输入框仍可输入；输入后界面显示“草稿尚未保存”，但没有保存路径；关闭标签页后这段文字丢失。
- 如果主窗口有待审批操作，只读窗口仍会显示审批按钮；代码上点击后 `answer()` 因 `canSend()` 为 false 静默返回，用户会以为已批准。

**证据**：

- `packages/workflow-web/src/main.ts:3281`：`openPreview()` 在 `!control` 时直接 return。
- `packages/workflow-web/src/main.ts:1500`：输入框只对 `switchingSession` 设置 readonly，不检查只读状态。
- `packages/workflow-web/src/main.ts:768-780`：只读时 `flushDraft()` 拿不到命令，直接把状态置为 `failed`。
- `packages/workflow-web/src/main.ts:1537`：会话按钮本身没有 disabled。
- `packages/workflow-web/src/main.ts:840-846`：`answer()` 在 `!canSend()` 时静默返回。
- `packages/workflow-web/src/main.ts:2732-2753`：审批按钮没有根据控制权/连接状态禁用。

**影响**：只读窗口既不能安全阅读，也不能安全输入；最坏情况下用户输入长文后关闭窗口，丢失草稿。第二窗口的“只读”承诺与实际行为不一致。

**建议**：

- 只读模式允许只读命令（`sessions.read`、`sessions.search`、`files.list/preview`），只禁止写入和运行时命令；服务端已有这些 workspace 级命令，不需要新协议。
- 输入框在只读时明确 disabled，并显示“接管控制后可输入”，而不是接受输入后报“草稿尚未保存”。
- 所有 pending interaction 在 `!control` 或断线时 disabled，并显示“等待接管/连接恢复”。
- 给只读窗口一个统一的提示条，而不是让按钮静默失效。

### 2. GUI “完全访问”一键生效，没有“无沙箱”警告

**实测/代码**：顶栏下拉框选择“完全访问”后立即发送 `permissions.set`，没有二次确认，也没有说明它将关闭审批和命令沙箱。

**证据**：

- `packages/workflow-web/src/main.ts:1452-1455`：选项文案只有“完全访问”。
- `packages/workflow-web/src/main.ts:4042-4046`：`change` 事件直接发送命令。
- `packages/workflow-agent/src/tui/permissions.ts:7`：TUI 的同一档位显示为“完整授权 · 无沙箱”。

**影响**：这是安全边界最高的操作，却成为下拉框里最容易误触的一项。用户可能以为“完全访问”只是少弹审批，实际同时失去命令沙箱。

**建议**：

- 文案改为“完全访问（无审批、无沙箱）”，并在选择后弹出确认，展示当前工作区、联网能力和沙箱状态。
- 保留常驻红色徽标，而不是只在下拉框里显示。
- 更高风险的做法是把 full 从日常下拉框移到“高级/危险操作”入口，要求输入确认词。

### 3. 审批信息不足：GUI 只给原始 JSON，且拒绝不能说明理由

**场景**：自动审核把一条 bash 操作升级为人工审批。GUI 显示“允许 bash？”和最多 2000 字符的 JSON；用户看不到风险等级、审核器为什么要求人工确认、命令工作目录、是否联网、是否在沙箱中执行。选择“拒绝”后，模型只知道被拒绝，不知道应该怎么改。

**证据**：

- `packages/workflow-agent/src/gui/worker.ts:1132-1147`：非文件审批的 detail 是 `kind · target + truncateJson(parameters)`。
- `packages/workflow-ui-protocol/src/protocol.ts:209-219`：`PendingInteraction` 没有 risk/reviewReason 字段。
- `packages/workflow-agent/src/tui/operation-preview.ts:56`：TUI 至少把 `request.review.reason` 拼进了预览；GUI 没有使用这个信息。
- `packages/workflow-ui-protocol/src/protocol.ts:190-195`：驳回只有 `decision: "deny"`，没有理由字段。

**影响**：用户在不理解风险的情况下批准/拒绝；拒绝后模型容易重复尝试同一操作，形成来回审批。对命令类操作尤其明显。

**建议**：

- 给 `PendingInteraction` 增加 `risk`、`reviewReason`、`decisionSource`（manual/auto-escalated），并在 GUI 审批卡中显示。
- 命令类审批使用结构化摘要：命令、cwd、超时、联网、沙箱、是否后台、是否会写文件；JSON 作为可展开详情。
- 增加“拒绝并说明”输入框，把理由作为工具结果回传给模型。
- 同一套审批卡在 TUI 和 GUI 复用，避免两端信息不一致。

### 4. GUI 能看见文件变更，却没有撤销/回滚

**场景**：助手修改了三个文件，GUI 在“本轮文件变更”里展示文件清单和最近一次差异，但没有“撤销本轮”“恢复此文件”。用户只能回到 TUI 输入 `/undo`，或者手动编辑。

**证据**：

- `packages/workflow-ui-protocol/src/protocol.ts:442-502`：GUI 命令集合没有 undo/restore。
- `packages/workflow-web/src/transcript-tools.ts` 的 `renderTurnChanges()` 只提供预览和差异展开。
- `packages/workflow-agent/src/tui/commands.ts:44`：TUI 有 `/undo`，并绑定到 `restoreFromCommand`。

**影响**：这是编程 Agent 的核心安全网。GUI 用户看到“改了什么”却无法“改回去”，体验上比 TUI 倒退；误改时只能手工修复。

**建议**：

- 增加 `changes.read` / `changes.restore` 协议与 GUI 入口：按文件预览差异、整轮恢复、冲突预检。
- 在“本轮文件变更”卡片上直接提供“撤销本轮”；与审批差异共用 diff 组件。
- 明确不支持回滚的操作（shell、MCP、外部编辑器）并在 UI 中标注。

---

## P1：核心工作流缺失或行为不一致

### 5. GUI 在压缩/重试期间可能显示“空闲”

**场景**：一轮回答结束后触发自动压缩；GUI 的 `status()` 只看 `chatWorkRunning` 和 `isStreaming`，压缩时可能返回 `idle`。界面因此启用发送、新会话、切换等操作，但服务端实际在压缩。

**证据**：

- `packages/workflow-agent/src/gui/worker.ts:301-303`：`status()` 未检查 `session.isCompacting`、`isRetrying`、`isSessionTransitioning`。
- `packages/workflow-agent/src/gui/runtime-activity.ts`：没有处理 `auto_compaction_start/end`。
- `packages/workflow-ui-protocol/src/protocol.ts:246-262`：`RuntimeSnapshot` 没有 compacting 状态。
- `packages/workflow-agent/src/tui/ink-shell.ts:34`：TUI 明确把 `isCompacting` 显示为“整理上下文”。

**影响**：长会话中用户会看到“空闲”但操作失败，或者误以为可以切换会话。压缩过程完全没有反馈。

**建议**：

- 扩展 `RuntimeStatus` 或 `RuntimeActivity` 增加 `compacting`，订阅 `auto_compaction_start/end`，期间禁用变更操作。
- GUI 状态栏显示“正在整理上下文”，与 TUI 保持一致。
- 重试期间同样使用明确状态，不要让 `activity=retry` 与 `status=idle` 并存。

### 6. GUI 缺少重试、压缩、用量/上下文和 goal 管理

**场景**：

- 回答被停止或失败后，GUI 只显示“回答已停止”/错误文本，没有“重试”或“继续”。
- 长会话无法查看上下文占用或 token/费用，也无法手动压缩。
- 会话进入 goal 后，计划模式和预设选择被禁用，但界面没有 goal 状态、目标、预算、暂停/放弃入口。

**证据**：

- `packages/workflow-web/src/slash-commands.ts:1-18`：命令表没有 retry/compact/usage/context/goal。
- `packages/workflow-ui-protocol/src/protocol.ts:442-502`：没有对应命令。
- `packages/workflow-ui-protocol/src/protocol.ts:246-262`：运行时快照没有 usage/context 字段。
- `packages/workflow-web/src/main.ts:1449`、`:2384`、`:3353`：goal 只被用来禁用控件，没有渲染。
- 服务端其实已有 `goal.read/pause/drop` 命令，但前端从未调用。

**影响**：GUI 用户无法完成长任务的日常维护；被停止的任务只能重新输入；goal 状态下遇到“按钮为什么不能点”的死路。

**建议**：

- 在运行时面板/状态栏增加上下文占用、token、费用、压缩状态和“压缩”按钮。
- 错误/停止消息卡增加“重试上一轮”；与 TUI `/retry` 共用语义。
- 增加 goal 卡片：目标、状态、预算、暂停/恢复/放弃；至少在有 goal 时显示解释，而不是只禁用控件。
- 若产品决定这些能力只在 TUI，应在 GUI 中明确给出“在终端执行”的提示，而不是留空。

### 7. TUI 的长文档查看系统性停在文末，且显示错误快捷键

**实测**：在 TUI 输入 `/help`，打开后视口从 `/retry` 开始，前面的 `/help`、`/agent`、`/preset`、`/code-mode`、`/context`、`/btw`、`/model`、`/login`、`/logout`、`/effort` 全部看不到。`/diff`、`/review`、`/usage`、`/context` 走同一个入口，长内容同样会停在末尾。底部还显示“⌃Q/⌃⏎ submit / ⌃G external editor”，但这是只读文档，且产品已禁用外部编辑器。

**证据**：

- `packages/workflow-agent/src/tui/commands.ts:119-120`：`showProductData()` 直接调用 `ctx.ui.editor()`，这是可编辑编辑器。
- `packages/workflow-agent/src/tui/commands.ts:318-329`：`/help` 走这个入口；`/diff`、`/review`、`/usage`、`/context` 同样。
- `packages/tui/src/overlays/hook-editor.ts:172`：外部编辑器 key 为空时回退显示 `ctrl+g`。
- `packages/workflow-agent/src/tui/options.ts:11`：`app.editor.external` 被显式禁用。

**影响**：用户打开帮助/差异/用量，第一眼看到的是文末和不适用的快捷键；必须手动向上翻很久。对 `/help` 这种“第一次使用就要看”的入口影响最大。

**建议**：

- 所有只读数据改用 `InkDocument`（已有组件，支持顶部开始、PgUp/PgDn、只读）或为 `ctx.ui.editor` 增加“只读 + 光标置顶”模式。
- 文档覆盖层使用自己的底部提示（滚动/关闭），不要复用编辑器 footer。
- 修复 `hook-editor` 在外部编辑器被禁用时仍显示 Ctrl+G 的回退逻辑。

### 8. TUI 缺少项目任务、记忆审批、个人人设和团队入口

**场景**：GUI 有“项目任务 / 记忆 / 个人与人设 / 聊天窗 / 团队”；TUI 只有 `/todo`，而 `/todo` 展示的是 `state.workflow.tasks`（Agent 的 task_list 工具），不是 GUI 的项目任务。模型在 TUI 里可以调用 `project_memory`，默认记忆模式是 `review`，建议会进入待审列表，但 TUI 没有查看/批准入口。记忆建议会静默堆积。

**证据**：

- `packages/workflow-agent/src/tui/commands.ts:20-108`：命令表没有 memory/project/team。
- `packages/workflow-agent/src/tui/extension.ts:239-254`：主菜单也没有这些入口。
- `packages/workflow-agent/src/tui/commands.ts:417`：`/todo` 显示 `state.workflow.tasks`。
- `packages/workflow-agent/src/project/memory.ts:22`：默认 `mode: "review"`。
- `packages/workflow-agent/src/runtime/tools.ts:150`：`project_memory` 工具在普通主机可用。
- `packages/workflow-agent/src/gui/worker.ts:1197`：团队协作只在 GUI worker 中启用。

**影响**：TUI 用户会“产生”记忆建议但无法处理；项目任务在 TUI 完全不可见；“任务”一词在两端的含义不同，容易误操作。

**建议**：

- 至少增加 TUI 的 `/memory` 只读+审批入口和项目任务只读入口；或者在 TUI 明确提示“记忆/项目任务在浏览器工作台管理”。
- 统一命名：把 GUI 的“项目任务”和 TUI `/todo` 的“Agent 任务”区分成两个概念，避免都叫“任务”。
- 如果团队协作是 GUI 专属，TUI 不应展示相关提示或让模型产生无法处理的协作请求。

### 9. TUI 无法管理会话：不能重命名/置顶/归档/删除，归档会话也不会被过滤

**场景**：GUI 的会话行有“继续、重命名、置顶、归档、删除”；TUI 的 F2 只有“新建/切换”。在 GUI 归档的会话仍会出现在 TUI 的 `/resume` 和 F2 列表中，且没有归档标记。

**证据**：

- `packages/workflow-agent/src/runtime/sessions.ts:108-125`：TUI `list()` 只读会话目录和 manifest，不读取 pinned/archived 记录。
- `packages/workflow-agent/src/gui/history.ts:143`：GUI 读取 `loadPinnedSessionIds/loadArchivedSessionIds` 并过滤空会话/标记归档。
- `packages/workflow-agent/src/gui/worker.ts:853-895`：重命名、置顶、归档、删除都只在 GUI controller 中实现。

**影响**：两端的会话状态不一致；用户在 GUI 里整理过的会话在 TUI 里又全部出现，无法维持“收件箱”视图。TUI 用户也无法给长会话命名。

**建议**：

- 在 `ProductSessions.list()` 读取同一份 pin/archive 元数据，至少过滤归档并标记置顶。
- 为 TUI F2 增加重命名/置顶/归档/删除，或明确说明这些操作只在 GUI。
- 删除/归档的跨进程锁语义要与 GUI 一致，避免两端同时操作。

### 10. GUI 项目任务只能“完成”，不能删除或归档

**场景**：误建任务、重复任务、已放弃的任务只能标记完成并折叠在“已完成”里，无法删除或归档。任务积累后项目面板会越来越长。

**证据**：

- `packages/workflow-ui-protocol/src/protocol.ts:320-330`：`ProjectApplyCommandWire` 只有 create/update/stage/focus/waiting/startSession/linkSession/unlinkSession/attachFragment/detachFragment/accept。
- `packages/workflow-web/src/main.ts:2495-2535`：任务卡操作没有删除。
- `packages/workflow-agent/src/project/store.ts:110-244`：服务端也没有 delete 分支。

**影响**：项目任务不是“可维护的工作集”，而是只增不减的日志；与“关注最多三项”的设计冲突。

**建议**：

- 增加 `archive` 或 `delete`（带确认、保留被引用证据的处理），至少支持软删除。
- 在任务卡操作区提供“归档”；归档任务进入折叠分组，可恢复。

### 11. GUI 的“资源”面板不是真正的资源管理

**场景**：

- 面板把 18 个工具和所有技能平铺成一个列表，只显示“tool/skill”徽标，不显示 enabled 状态，也不能开关。
- 临时 MCP 授权不会出现在列表里；即使调用 `resources.revoke`，worker 会直接抛出“尚未接入本地 GUI”。
- 用户无法在 GUI 导入技能、切换资源；README 却把“资源管理”列为 GUI 能力。

**证据**：

- `packages/workflow-web/src/main.ts:2344-2405`：资源列表只渲染 label/kind，`ResourceSummary.enabled` 未被使用。
- `packages/workflow-ui-protocol/src/protocol.ts:100-107`：协议本身有 `enabled` 和 `temporary`。
- `packages/workflow-agent/src/gui/worker.ts:761-802`：`resources()` 只生成 tool/skill，不生成 MCP。
- `packages/workflow-agent/src/gui/worker.ts:1018-1021`：MCP 撤销直接抛错。

**影响**：用户看到“资源”却无法判断哪些真的可用；临时授权的 MCP 成了不可见、不可撤销的权限。对安全敏感用户尤其糟糕。

**建议**：

- 按技能/工具/MCP 分组，显示 enabled/active/temporary；提供开关（遵守“空闲时生效”的规则）。
- 增加临时 MCP 授权列表和撤销；如果暂不支持，至少从 UI 中移除不可用路径并说明去终端。
- 与 TUI 的 `/resources` 使用同一份状态模型，避免两端语义不同。

### 12. GUI 通知永久驻留、跨会话串台，且无法关闭

**实测**：在演示模式输入 `/agent` 后出现“工作台没有 /agent 命令”。之后打开设置、项目、记忆面板，再关闭，提示仍然留在聊天区上方；切换会话也不会清除。成功提示“草稿已保存”“任务已更新”同样永久保留。

**证据**：

- `packages/workflow-web/src/main.ts:502-508`：`pushNotice()` 只追加，最多保留 50 条。
- `packages/workflow-web/src/main.ts:1434-1436`：每次渲染显示最后 6 条。
- `packages/workflow-web/src/main.ts:140-230`：generation/project 切换时清理搜索、任务、面板等，但没有清理 `notices`。
- `#permission-notice` 有 6 秒自动清除，普通 notices 没有。

**影响**：旧错误会看起来像当前会话的错误；提示区被无意义内容占据；用户无法主动消除。长会话中会不断积累。

**建议**：

- 通知改成 toast：自动过期、可关闭、按会话/工作区隔离；错误可保留但提供“关闭/清空”。
- 成功类反馈（草稿已保存、任务已更新）使用短生命周期状态，而不是永久 notice。
- 切换会话/工作区时清空当前范围的通知。

### 13. GUI 没有图片输入，也不能查看历史图片

**场景**：TUI 编辑器支持粘贴图片（`pendingImages`）；GUI 输入框只有 textarea。历史里如果消息包含 image block，GUI 显示 `[图片]`；Markdown 里的图片也被转成 alt 文本。做前端/UI 任务时，截图无法进入对话，也无法回看。

**证据**：

- `packages/workflow-agent/src/gui/projection.ts:51`：`block.type === "image"` → `[图片]`。
- `packages/workflow-web/src/markdown.ts:26-28`：`image()` renderer 直接 escape 文本。
- `packages/workflow-web/src/main.ts:1500`：输入只有 textarea，没有文件/粘贴处理。
- `packages/workflow-agent/src/gui/history.ts:26` 注释提到预设级 image slice，但 GUI 未暴露读取。

**影响**：视觉类任务（UI 截图、设计稿、错误截图）在 GUI 中不可用；TUI 用户的图片历史在 GUI 里退化成占位文本。

**建议**：

- GUI 支持粘贴/选择图片，上传到本地服务并在消息中显示缩略图；权限与工作区隔离。
- 历史投影保留 image 引用（受控 URL），点击可预览；至少提供“图片不可在浏览器显示”的明确说明。
- 与 TUI 的图片能力对齐，或在产品文档中明确 GUI 不支持图片。

### 14. GUI 的“查找本会话”是只读预览跳转，不是就地查找

**实测**：点击“查找本会话”，输入关键词后只显示一个结果按钮；点击结果会打开只读预览覆盖层，而不是在当前聊天中高亮/滚动；没有“下一个/上一个匹配”、匹配数量或回车跳转。

**证据**：

- `packages/workflow-web/src/main.ts:3202-3206`：`findInSession()` 打开搜索面板。
- `packages/workflow-web/src/main.ts:3480-3490`：搜索结果点击调用 `openPreview()`。
- `packages/workflow-web/src/main.ts:1693-1715`：结果列表没有 next/prev 控件。

**影响**：用户需要“在上下文中定位”，得到的却是另一个只读副本；关闭预览后还要重新搜索。

**建议**：

- 在当前 transcript 中高亮所有匹配，提供 Enter/Shift+Enter 或“上一个/下一个”、匹配计数。
- 保留“在只读预览中打开”作为次级操作，而不是唯一操作。
- 搜索面板关闭时保留查询，支持再次打开。

### 15. 演示回复引导用户输入 GUI 不存在的 `/agent`

**实测**：演示模式助手回复“可输入 /agent 查看产品状态”。在 GUI 输入 `/agent`，客户端直接提示“工作台没有 /agent 命令”。这是演示内容与当前界面命令表不一致。

**证据**：

- `packages/workflow-agent/src/prompts/demo.md:1`。
- `packages/workflow-web/src/slash-commands.ts:1-18`：GUI 命令表没有 `/agent`。

**影响**：首次体验就把用户带到错误提示；演示回复的可信度下降。

**建议**：

- 演示回复按界面生成：TUI 说 `/agent`，GUI 说“打开设置/项目面板”或提供 GUI 的 `/help`。
- 或者给 GUI 增加一个等价的“产品状态”入口。

---

## 能力矩阵：同一后端，两套界面

| 能力 | TUI | GUI | 证据 |
|---|---|---|---|
| 会话新建/恢复 | ✅ | ✅ | 两端 |
| 会话重命名/置顶/归档/删除 | ❌ | ✅ | `gui/worker.ts:853-895`；TUI 无对应 |
| 项目任务面板 | ❌ | ✅ | `main.ts:2073`；TUI 无 |
| 项目记忆审批/个人人设 | ❌ | ✅ | `main.ts:1998-2072`；TUI 无 |
| 团队协作 | ❌ | ✅ | `gui/worker.ts:1197` |
| 侧聊 | `/btw`（原生） | 独立面板 | 语义不同 |
| 撤销文件修改 | ✅ `/undo` | ❌ | `tui/commands.ts:44`；协议无 |
| 项目 diff / review | ✅ `/diff` `/review` | ❌ | `tui/commands.ts:46-47`；协议无 |
| usage / context / compact | ✅ | ❌ | `tui/commands.ts:36-41`；协议无 |
| goal 管理 | ✅ | ❌（仅禁用控件） | `tui/commands.ts:67`；`main.ts:1449` |
| retry | ✅ | ❌ | `tui/commands.ts:39`；协议无 |
| 资源开关/导入技能 | ✅ | ❌（只读列表） | `tui/resources.ts`；`main.ts:2344` |
| MCP 配置/临时授权 | ✅ | ❌（撤销未接入） | `worker.ts:1018-1021` |
| 模型登录/换供应商 | ✅ | 仅首次登录 | `main.ts:2377` 明确要求终端 |
| 图片输入/查看 | ✅（编辑器图片） | ❌ | `projection.ts:51`；`markdown.ts:26` |
| 项目任务删除 | — | ❌ | `protocol.ts:320-330` |

这张表本身就是最大的产品问题：用户必须先记住“哪个功能在哪个窗口”，而两端对“任务”“记忆”“会话状态”的可见性不同。

---

## P2：易用性与一致性清单

| 问题 | 场景/影响 | 证据 |
|---|---|---|
| 流式回答是纯文本，结束后才渲染 Markdown | 流式时看到 `**`、代码围栏，结束后整段重排；代码块会闪跳 | `main.ts:2647` |
| 代码块无语法高亮，只有复制按钮 | 长代码难读；复制失败时只改按钮文字 | `markdown.ts:38-45` |
| 文件面板只支持 UTF-8 文本、64 KiB 预览，无搜索/路径跳转 | 大目录靠逐级点击；二进制/图片无法预览 | `gui/workspace-files.ts:12`、`:100` |
| 顶栏信息架构拥挤 | “项目 · 已完成…”胶囊与“项目”标签重复；390px 下顶栏占三行 | `main.ts:1445-1456`；实测 390×780 |
| 抽屉背景不可点击关闭 | 点击遮罩无反应，只能按 Esc/关闭按钮 | `main.ts:1525` 只渲染 div，无 click 监听 |
| 会话列表只能先预览再“在此继续”，不能直接切换/双击 | 每次切换多一步，且只读窗口直接失效 | `main.ts:4010-4025`、`:3281` |
| 禁用控件没有原因说明 | goal 激活时计划模式/预设/Code Mode 被禁用，无 tooltip/说明 | `main.ts:1449`、`:2384`、`:3353` |
| 问题卡自由输入按 Enter 不提交 | 用户输入后按 Enter 无反应，必须点“回答” | `main.ts:2736` 无 keydown 处理 |
| TUI 主菜单“文件修改与恢复”只显示 change ID | 用户无法按文件/时间选择恢复目标 | `tui/extension.ts:315` |
| TUI 启动时持续输入超过 2 秒会退出 | 在启动窗口粘贴大段日志可能直接被踢出 | `tui/startup-input.ts:32` |
| TUI 仍显示 Ctrl+G 外部编辑器提示 | 产品禁用了该绑定，按键无反应 | `options.ts:11`；`packages/tui/src/overlays/hook-editor.ts:172` |
| 侧聊记录已写盘但 GUI 无法读取历史/切换分组列表 | 刷新后侧聊面板为空；`sideChannelId` 是自由文本 | `gui/sidechat.ts:22`；协议只有 submit/stop/work |
| 轨迹开关没有隐私提示 | TUI 明确警告会记录提示词/代码；GUI 只有一行“记录请求轨迹” | `main.ts:2394`；`tui/trace.ts:9` |
| 术语不一致 | “手动批准/手动授权”“完全访问/完整授权”“项目任务/Agent 任务” | `main.ts:1454`；`tui/permissions.ts:7`；`tui/commands.ts:417` |
| 任务卡只显示最后一条依据 | 多次验收/依据历史不可见，无法追溯 | `main.ts:2496` |
| GUI 不能添加模型供应商/退出登录 | 设置里明确让用户去终端 `/login` | `main.ts:2377` |
| 预设切换无确认、最长等待 260 秒 | 会重启 worker；面板只显示“切换会重启工作进程” | `main.ts:3358-3390`、`:4038-4041` |
| 演示模式 TUI 状态行仍显示真实模型 key | 顶部写“离线演示”，底部写 `opencode-go/...`，容易误解 | 实测 120×40 |
| TUI F2 列表出现英文 `(no messages)` 和美式日期 | 中文界面本地化不一致 | 实测 120×40 |

---

## 建议的修复顺序

**第一批（安全与信任，建议先做）**

1. 修复只读窗口：允许只读预览/搜索/文件浏览；禁用输入与审批；所有 no-op 给出提示。
2. 为“完全访问”增加“无沙箱”文案、确认和常驻警示。
3. 审批卡增加风险/审核原因/结构化命令摘要；“拒绝并说明”。
4. GUI 增加撤销本轮/单文件恢复；先把 `/undo` 的协议能力接出来。

**第二批（长任务可用性）**

5. GUI 增加上下文/用量/压缩状态、重试、手动压缩、goal 卡片。
6. 修复 `status()` 对 compacting/retrying 的遗漏，增加对应 activity。
7. TUI 只读文档改用 `InkDocument`，从顶部开始并显示正确快捷键；修复 Ctrl+G 提示。
8. 统一 TUI/GUI 的会话 archived/pinned 状态；给 TUI 增加最基本的重命名/归档。

**第三批（一致性与打磨）**

9. 任务归档/删除；资源分组、enabled 状态与开关；MCP 临时授权可见可撤销。
10. 通知 toast 化、按会话隔离、可关闭；清理“草稿已保存”等永久状态。
11. 图片输入/显示；查找本会话就地高亮；后台任务完成通知；流式 Markdown/语法高亮。
12. 建立一份跨界面能力清单和命令目录测试，防止演示文案、TUI 菜单、GUI slash 命令再次漂移。

---

## 验证边界

- GUI 结论中，只读窗口行为、演示 `/agent` 失效、通知永久驻留、窄屏布局、空状态为实际浏览器走查结果。
- 审批风险字段、压缩状态、撤销/retry/usage 缺失、资源/MCP 撤销来自源码与协议审查；演示模式没有真实工具调用，未触发真实审批。
- TUI 的 `/help` 文末定位、Ctrl+G 无响应、F2 会话列表为实际 PTY 走查结果；其余命令行为来自源码。
- 真实模型、自动压缩、Windows、中文输入法和长历史性能仍未验证，建议在修复后用真实项目和真实模型复测。
