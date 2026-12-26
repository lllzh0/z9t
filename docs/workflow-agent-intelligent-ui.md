# z9t 智能回答卡片开发与验收说明

> **实现状态**：主工作台已经支持 v1 智能回答卡片，功能及复审修复合入 `51e8deec94`。在仓库根目录运行 `bun run z9t --gui --demo`，在主输入框发送“演示智能卡片”。实际用法见[卡片说明](../packages/workflow-agent/README.md#浏览器智能回答卡片)，复测范围见[修复与验收记录](superpowers/plans/2026-12-22-intelligent-ui-repairs.md)。

以下保留最初的设计目标、用例、建议上限和分批交付清单，便于复查当时的取舍。维护时先核对[协议和限制](../packages/workflow-ui-protocol/src/intelligent-ui/contract.ts)、[主机处理](../packages/workflow-agent/src/gui)和[浏览器渲染](../packages/workflow-web/src/intelligent-ui)。

## 1. 交付目标与范围

用户已经选定**自定义组件协议**。回答中的所有卡片都要使用 **Google Material 3**，与现有 GUI 共用配色、字体、形状和交互习惯。技术路线已定，无需重新做选型。下面的组件数量、上限、默认值、文件拆分和性能目标是首版建议，尚无实测数据。

用户问“按每次 0.02 美元，月请求 1,000 次要多少钱？让我也能试别的用量”。先读到“按当前用量，每月约 20 美元”。紧接着出现可以拖动的计算器。拖到 5,000 时结果变为 100，后面的解释仍在生成，拖动不丢失，也不触发新模型请求。关闭卡片展示后，依然能读到默认用量、单价和结果。普通问题维持原来的文字体验。

| 范围 | 本次目标 |
| --- | --- |
| P0 通路 | 主工作台助手回复中混排 Markdown 与 v1 卡片。流式占位、无效内容回退、历史重放、文字投影、三档偏好 |
| P1 展示 | 组合布局、文本、指标、柱状图、折线图、环形饼图、可排序表格，统一 Material 3 外观 |
| P2 本地交互 | 标签页、折叠、滑块、数字框、下拉选择、算术联动、重置与状态隔离 |
| 后续另议 | 文件和测试结果卡、来源核验、执行动作、任意脚本、HTML 小应用、流程图、可保存工具、侧聊主动生成卡片。v1 不开这些权限 |

首版只对主工作台启用生成。终端和其他入口继续生成普通回答，打开已有富回答时给可读文字。不要改写原始会话文件、扩大审批权限、引入第二套主题或替换现有 Markdown 渲染器。开发、提交、发布各自独立，本文不授权提交、推送、安装依赖或付费调用。

参考 [OpenAI 的工程文章](https://openai.com/index/how-we-built-intelligent-ui/) 中的按需组合、流式可用、状态保留和平台适配。这里把界面限制为经过校验的数据，v1 无需运行模型提供的脚本。

## 2. 先定位现有链路

以下链接相对当前文档。行号仅帮助定位，优先搜索右列的标识符。

| 现有文件 | 阅读重点与改造边界 |
| --- | --- |
| [主机创建](../packages/workflow-agent/src/runtime/host.ts) · [系统模板](../packages/workflow-agent/src/prompts/runtime-system.md) | `openHost`、`options.ui`、`systemPrompt`。明确主工作台能力后才注入独立提示模板，不用 `demoSurface` 猜真实入口 |
| [配置](../packages/workflow-agent/src/config/config.ts) · [设置读写](../packages/workflow-agent/src/gui/workbench-settings.ts) · [监督进程](../packages/workflow-agent/src/gui/worker-supervisor.ts) | `settingsOf`、`saveWorkbenchSettings`、`settings.save`。现有值是审批方式和搜索条数，带锁和 revision 冲突检测 |
| [共享类型](../packages/workflow-ui-protocol/src/protocol.ts) · [校验](../packages/workflow-ui-protocol/src/validation.ts) | `TranscriptEntry`、`TranscriptEntryText`、`WorkbenchSettingsValues`、`transcript.delta/append/replace/remove`。保留原始文本载体 |
| [GUI 工作进程](../packages/workflow-agent/src/gui/worker.ts) | `message_update` 发累计文本，约 60 ms 合并一次更新。`message_end` 复用消息键，落盘后可能再补 `sourceId`。不能按差量重复拼接 |
| [消息投影](../packages/workflow-agent/src/gui/projection.ts) · [历史读取](../packages/workflow-agent/src/gui/history.ts) | `MAX_ENTRY_CHARS = 8_000`。预览切片不代表正文结束，沿用已有脱敏、修订号和分段加载 |
| [前端状态](../packages/workflow-web/src/state.ts) · [工作台入口](../packages/workflow-web/src/main.ts) | `submitCommand`、`renderEntry`、`renderLiveEntries`、`displayEntry`、`entryKey`、`render`、`exportText`。实时、历史、高亮、全文导出是不同路径 |
| [Markdown](../packages/workflow-web/src/markdown.ts) · [工具记录](../packages/workflow-web/src/transcript-tools.ts) | `splitStreamingMarkdown`、`renderStreamingMarkdown`、`renderMarkdown`。保留 HTML 转义、相对路径预览、代码复制、工具折叠和修改记录 |
| [终端启动](../packages/workflow-agent/src/cli.ts) · [历史显示](../packages/coding-agent/src/modes/utils/ui-helpers.ts) | 核对 InteractiveMode、Ink 和 classic 两条路径。优先在产品展示适配处做文字投影，共用上游包不能反向依赖 z9t |
| [GUI 自动化](../packages/workflow-agent/scripts/gui-e2e.ts) · [现有验收表](verification/local-gui-automated-checks.md) | 复用本地模拟模型、WebSocket 和可选浏览器步骤。只有实际跑浏览器才能证明控件行为和主题效果 |

### 建议代码边界

```text
packages/workflow-ui-protocol/src/
  intelligent-ui/contract.ts       类型、字段和资源上限
  intelligent-ui/validate.ts       校验 JSON、绑定、节点树和表达式
  intelligent-ui/expression.ts     纯数值解析与计算
  intelligent-ui/blocks.ts         识别专用围栏、定位原文范围
  intelligent-ui/text.ts           只输出可读文字，不依赖浏览器
  index.ts                         统一导出
packages/workflow-web/src/
  intelligent-ui/render.ts         可信节点工厂、错误边界
  intelligent-ui/charts.ts         受控 SVG 和表格
  intelligent-ui/runtime.ts        挂载、局部更新、清理、交互状态
  intelligent-ui/cards.css         仅作用于卡片
  material-components.ts           集中注册本次需要的官方组件
packages/workflow-agent/src/
  prompts/intelligent-ui.md        模型规则与短示例
  runtime/host.ts                  只给可使用卡片的主工作台传入规则
```

按现有模块习惯合并小文件即可。共享包必须能在浏览器和 Bun 中运行，不访问 DOM、磁盘或网络。`main.ts` 只做接线。首版依赖现有 Bun、TypeScript、Marked、`@material/web@2.4.1`，图表使用受控 SVG。仓库要求静态导入，提示词放在 .md 模板里，遵守根目录 [AGENTS.md](../AGENTS.md)。

## 3. v1 消息格式

普通 Markdown 原样传输。助手可插入独立的顶层代码围栏，起始行是三个反引号紧跟 `z9t-ui`，结尾是单独一行三个反引号。允许行尾空白及 CRLF。JSON 顶层恰好一个对象，`v` 必须为数字 `1`。一个围栏对应一张卡片，支持多个嵌套组件。同一条消息可以出现多张互不共享状态的卡片。整条回答开头先有一句可独立理解的结论。

### 样例 A · 第一条纵向开发路径

以下三个示例均为模拟数据。可直接提取围栏用作本地模拟模型的助手回复，普通用户消息中粘贴相同文本不应激活卡片。

按每次 0.02 美元计算，每月 1,000 次约为 20 美元。拖动滑块可试算其他用量。

```z9t-ui
{
  "v": 1,
  "type": "stack",
  "title": "月费用试算",
  "state": { "requests": 1000, "price": 0.02, "months": 1 },
  "children": [
    { "type": "slider", "label": "每月请求次数", "bind": "requests", "min": 100, "max": 10000, "step": 100 },
    { "type": "row", "children": [
      { "type": "numberInput", "label": "单价（美元）", "bind": "price", "min": 0, "max": 10, "step": 0.01 },
      { "type": "select", "label": "周期", "bind": "months", "options": [
        { "label": "每月", "value": 1 }, { "label": "每年", "value": 12 }
      ] }
    ] },
    { "type": "metric", "label": "预计费用", "unit": "USD", "value": { "expr": "round(requests * price * months, 2)" } }
  ]
}
```

这里按固定单价估算，未计入阶梯优惠。

### 样例 B · 同一回答里比较图和原始数据

在这组模拟数据里，方案 A 用时最长，方案 C 用时最短。

```z9t-ui
{
  "v": 1,
  "type": "tabs",
  "title": "三种方案耗时",
  "tabs": [
    { "label": "对比", "children": [
      { "type": "barChart", "unit": "ms", "data": [["方案 A", 120], ["方案 B", 95], ["方案 C", 80]] }
    ] },
    { "label": "数据", "children": [
      { "type": "table", "columns": ["方案", "耗时（ms）"], "rows": [["A", 120], ["B", 95], ["C", 80]] }
    ] }
  ]
}
```

### 样例 C · 多组指标、小屏换行与隐藏内容

示例项目本月完成 30 项，仍有 10 项待处理。

```z9t-ui
{
  "v": 1, "type": "grid", "title": "项目进度示例",
  "children": [
    { "type": "metric", "label": "完成率", "value": 75, "unit": "%" },
    { "type": "pieChart", "title": "任务构成", "data": [["已完成", 30], ["待处理", 10]] },
    { "type": "lineChart", "title": "累计完成", "unit": "项", "data": [["第 1 周", 3], ["第 2 周", 12], ["第 3 周", 20], ["第 4 周", 30]] },
    { "type": "collapse", "title": "统计口径", "children": [
      { "type": "text", "text": "按本月首次登记的 40 项任务计算，数据仅用于演示。" }
    ] }
  ]
}
```

### 字段表

所有节点有 `type` 和可选纯文本 `title`。只有根节点有 `v` 和可选 `state`。字段未标 `?` 即必填；`children` 为非空节点数组。只接受下表列出的字段，禁止模型传入 DOM 属性、样式、任意事件或操作名。示例与表有出入时先修正文档和夹具。

| type | 额外字段 | 可观察行为 |
| --- | --- | --- |
| `stack` | `children` | 按阅读顺序纵排 |
| `row` | `children` | 并排，宽度不足时按顺序换行 |
| `grid` | `children` | 根据卡片容器宽度自适应 1～3 列，窄屏单列 |
| `tabs` | `tabs: {label: string, children: UiNode[]}[]` | 2～6 个唯一标签，默认第一个，切页不丢控件状态 |
| `collapse` | 必填 `title`、`children` | 初始折叠，键盘可展开，文字回退包含内部内容 |
| `text` | `text: string` | 纯文字，不解释内部 HTML、Markdown 和围栏 |
| `metric` | `label: string`、`value: number 或 string 或 {expr: string}`、`unit?: string` | 数值突出，单位在旁；普通字符串始终是字面量 |
| `barChart` | `data: [string, number][]`、`unit?: string` | 水平柱，从零开始，允许负数，正负分列，零值有标签 |
| `lineChart` | 同上 | 按输入顺序连线，不猜时间间距；单点、全相等、跨零均可读 |
| `pieChart` | 同上 | 环形图，最多 8 项，非负且总和大于零。显示标签、原值和占比 |
| `table` | `columns: string[]`、`rows: (string 或 number)[][]` | 各行等宽，同列同类型，数字按数值排序，文字按本地规则；点击表头依次升序、降序、原序，值相同时保留原顺序 |
| `slider` | `label, bind, min, max, step?` | 有界数值滑块，默认步长 1，始终显示当前值 |
| `numberInput` | `label, bind, min?, max?, step?` | 数值输入，未给 step 则允许小数。编辑中的空值、负号等保留草稿，不转成 0 |
| `select` | `label, bind, options: {label: string, value: number}[]` | 2～20 个唯一值，显示文字，写入数值 |

`label`、`bind` 为字符串。`min/max/step` 为有限数，若都有边界则 `min < max`，步长须为正。控件的初始值必须存在于根 `state` 并满足约束。滑块以 min 为起点计算步长，数字框以 min 或 0 为起点；比较时处理浮点误差。v1 一个变量只允许一个写入控件，多个指标可读取它。允许只读数值常量。图表及表格为静态数据，联动只更新带表达式的指标，避免模型误以为所有字段都能编程。


## 4. 协议校验与计算

### 建议共享接口

```ts
type UiMode = "plain" | "auto" | "rich"
type UiState = Readonly<Record<string, number>>
type UiCard = UiNode & { v: 1; state?: UiState }
type UiResult =
  | { ok: true; card: UiCard }
  | { ok: false; reason: "json" | "version" | "schema" | "limit" | "binding" | "expression" }

type UiBlock =
  | { kind: "markdown"; start: number; end: number }
  | { kind: "card"; start: number; end: number; card: UiCard }
  | { kind: "pending" | "partial" | "invalid"; start: number; end: number }

declare function parseUiCard(json: string): UiResult
declare function splitAnswer(text: string, options: {
  streaming: boolean
  truncated: boolean
  shownOffset: number
}): UiBlock[]
declare function evaluateUiExpression(expr: string, state: UiState): number | undefined
declare function uiCardText(card: UiCard, state?: UiState): string
```

`UiNode` 按第 3 节做可辨识联合，逐个 type 缩小类型。输入一律从 unknown 校验，不使用 `as UiCard` 代替校验。`start/end` 是当前输入字符串的 UTF-16 下标，左闭右开，包含完整围栏；所有块依序拼接原文必须无损。不要把内部类型混入现有聊天事件或让模型提供消息 ID。

### v1 建议资源预算

| 项目 | 上限与处理 |
| --- | --- |
| 单个 JSON 正文 | 16,384 个 UTF-16 单元，先检查长度再 JSON.parse。超过后跳过该块并保留查看原文入口 |
| 单条助手文本 | 最多激活 4 张卡片，超出部分独立转为安全文字，限制重复解析 |
| 结构 | 每卡最多 64 节点，根深度 1、最大深度 6，包含隐藏页和折叠区。每组 children 最多 16 项 |
| 文本 | 标题、标签和列名最多 100 字符，单位 24，单个文本节点 1,000，表格单元格和字符串指标 256。必填文本去空白后非空 |
| 数据 | 折线最多 120 点、柱图 30 条、表格 100 行 × 10 列，均至少一项。全卡合计最多 1,000 个数据点和表格单元格 |
| 状态和数值 | 最多 16 个变量，变量名匹配 `^[A-Za-z][A-Za-z0-9_]{0,31}$`。所有输入和计算结果必须有限，建议绝对值不超过 10¹² |
| 表达式 | 每条最多 160 字符、64 个词元、12 层嵌套，计算步数与语法树节点数同阶。即使一长串负号也要限制深度 |

以上是应用层建议值，与现有 8,000 字符预览限额分开。大于预览的卡片要等加载更多。节点数、数据量、表达式复杂度均做**整卡累计校验**，不可只校验当前可见标签页。不要递归遍历任意未知 JSON 结构。拒绝额外字段、未知类型、版本、危险键名、控制字符及不完整的数组元素；允许普通文本换行。状态用 Map 或无原型字典，只读自身属性，禁用 `constructor`、`prototype`、`__proto__` 等特殊名称以及函数保留名。校验失败只影响当前卡片。

### 表达式语义

- 文法按优先级从低到高实现二元 `+ -`、`* /`、一元正负号、括号、数字、变量和白名单函数。数值只接受十进制整数和小数。完整消费输入，禁止隐式拼接。
- 函数先做 `min(a,b)`、`max(a,b)`、`abs(x)`、`round(x,d)`。d 为 0～6 的整数，采用明确的十进制舍入规则，二分之一时远离零。先写 1.005、-1.005 到两位小数的测试。说明仅供普通试算。
- 只读根状态，不能引用另一指标、对象属性、数组下标、字符串、全局对象或执行赋值。解析时发现非法语法、未知变量或错误参数个数，拒绝整卡。有效表达式运行时除零、溢出等仅让对应指标显示“暂时无法计算”，输入恢复后自动重算。
- 用受限词法和递归下降解析器，或先核实现有依赖是否能完全关闭额外能力。每个表达式只解析一次，复用编译后的数据树。禁用 eval、Function、脚本注入和通用 JS 引擎。
- 输入框草稿不合法时，保留最近合法值，字段内显示原因，关联指标注明“按上次有效值计算”。下拉选项只接收已校验集合内的数值。局部重置恢复整卡默认值、表格原序和初始标签页。

## 5. 流式显示、稳定身份与历史

### 识别顺序

1. 只在主会话 `role === "assistant"` 的文字部分启用。用户、工具、系统通知、审批、侧聊、引用或文档里的示例不激活。高亮命中和从中间开始的切片走原有文字路径。不要全局给所有 Marked 调用注册可交互代码块。
2. 复用或提取现有围栏扫描逻辑。结合 Markdown 顶层 token 或等价的上下文判断，识别真正独立的顶层块，先排除列表、引用、普通围栏和缩进代码。四反引号外层演示、波浪线代码块、`z9t-ui-demo`、多余语言参数保持原状。普通 Markdown 的表格、引用链接、换行和代码复制不可因按块切分失效。
3. 对没有专用标记的回复直接走原路径。含标记时保持普通段落的原始上下文，优先在同一次 Markdown 解析里把已确认的顶层卡片位置变成由宿主生成的占位节点。不要用用户可伪造的字符串替换已生成的 HTML。必须保留现有转义、链接限制和图片加载策略。
4. 流式阶段只有完整起始行及换行到达才认作专用块。结束围栏也要看到换行或收到最终完成信号才算确定，防止下一段将它延长成其他内容。未闭合绝不执行或将原始 JSON 逐字刷到对话里。主消息停止或失败时收起未完成原文，保留已有恢复按钮。
5. 在单个完整块闭合后就显示并允许操作，后续 Markdown 不必等整条回答结束。首版不修复残缺 JSON，不渲染一半控件，不发起第二次模型请求来补格式。

| 收到的内容 | 默认行为 | 用户能做什么 |
| --- | --- | --- |
| 完整合法块 | 立即挂载，文字模式由 `uiCardText` 替代 | 操作或切换文字 |
| 仍在流式、已开未闭合 | 轻量占位，显示“正在生成图表…”或“正在生成卡片…” | 继续阅读前文，不反复播报 |
| 已截断且缺少结束符 | 先判截断，显示“加载后续内容后查看卡片”，不把截断标记当 JSON | 复用原有“加载后续内容” |
| `shownOffset > 0` | 不猜围栏上下文，展示安全片段 | 使用“从头加载” |
| 已结束、未闭合或无效 | 占位改为可展开的错误说明和转义原文；若外部还有文字，继续正常显示 | 查看原文、复制，不执行 |
| 未知版本或旧客户端 | 新客户端降级为安全原文。旧客户端可能显示普通代码块 | 仍能读开头结论 |
| 搜索结果高亮 | 原文与原下标一致，禁用命中条目的卡片替换 | 退出高亮后恢复正常视图 |

### 不打断用户操作

当前 `renderLiveEntries` 既有整条 `outerHTML` 替换，也有工具消息到来时整段 `transcript.innerHTML` 重建；`render` 还可能重建 `appRoot`。只改 `renderEntry` 会导致已拖动的滑块回弹，或打字一半丢失光标。

- 用宿主生成的结构化键区分项目、会话预设、会话、展示上下文（主区或预览）、消息及块在原文中的开始位置。节点子状态以结构路径区分。不要只用卡片标题、表格序号或模型字段做全局键。
- 流式期间用稳定 `entry.id`，`sourceId` 晚到时做别名映射，不能把它当成新卡。历史与实时 ID 归一须核实来源以及同一消息中的文本块序号。相同键但完整块内容变化时销毁旧实例。相同内容出现在不同消息时不能共享状态。
- 后端每次发送累计快照。若新内容是原文的前缀扩展，仅扫描未稳定尾部，复用完整块的解析结果。非追加替换、回退、重试、重新生成时从变化位置前的安全边界重扫，丢弃已失效的状态。绝不把每次快照累加到旧文本后。
- 流式热路径保留已挂载卡片节点，只更新变化的文字和新块。拖动、输入法组合和选择菜单展开期间，避免移动或重新插入活跃节点。单纯保存滑块数字无法维持指针捕获。可延后非必要的全量刷新，权限、停止和错误提示仍要及时可见。
- 必须整页重建时，从独立状态仓恢复值、草稿、标签页、折叠和排序，尽力恢复焦点、选区、消息锚点和横向滚动。控件事件不冒泡触发发送、会话快捷键或宿主的操作代理。全局监听器只装一次，组件卸载清理监听和观察器。
- 控件改变时只更新当前卡片关联的指标和辅助文字，勿触发全工作台 render。历史重放默认从协议初值开始；同页仅保留有界内存状态，切换项目、关闭会话、移除消息时清理。刷新页面后不保证保留试算值，v1 不向磁盘保存用户草稿或改写模型上下文。
- 不改变 `MAX_ENTRY_CHARS`。依据 `shownLength` 取真实片段，沿用 `displayEntry` 及现有加载流程。跨片拼接先检查 revision、offset 和当前会话，旧响应到达时不能污染新视图。

### 文本等价与复制

`uiCardText` 逐层输出标题、键值、单位、每个数据点、表头和完整行，包含未选中的页签和折叠内容。试算输出需标明输入条件和结果，禁止将公式当作已核验事实。文本用纯文本节点显示，避免把模型标签二次解释成 Markdown 链接。终端继续使用现有控制字符清理和宽度工具。

“复制全文 / 导出全文”保留原始 Markdown 和 JSON，便于复现。卡片“复制结果”只在用户点击时复制当前可读值，明确与原文的区别。搜索、分支、恢复、历史落盘和下一轮上下文都使用原始消息。若用户希望模型知道试算值，需要主动把结果发回对话；v1 不自动发送。


## 6. Material 3 视觉与交互验收

**目标是让卡片看起来就属于当前 z9t 对话。** 不单独选配色，不额外下载字体或图标，不让模型决定尺寸与视觉样式。先阅读 [统一主题](../packages/workflow-web/src/material-theme.css)、[颜色](../packages/workflow-web/src/material-colors.css)、[字体](../packages/workflow-web/src/material-typography.css)、[形状](../packages/workflow-web/src/material-shapes.css)、[组件注册](../packages/workflow-web/src/material-components.ts) 和 [全局样式](../packages/workflow-web/src/styles.css)。

Google 参考资料包括 [Material 3 卡片](https://m3.material.io/components/cards/overview)、[Material Web 主题变量](https://material-web.dev/theming/material-theming/)、[滑块](https://material-web.dev/components/slider/) 和 [标签页](https://material-web.dev/components/tabs/)。下表给出 z9t 的具体设计选择。间距和宽度是本项目建议值，按实机截图校准。

### 样例 A 的窄屏布局草图

```text
按每次 0.02 美元计算，每月 1,000 次约为 20 美元。

╭─────────────────────────────────────╮
│ 月费用试算                 重置  ⋮   │
│                                     │
│ 每月请求次数                  1,000 │
│ ━━━●──────────────────────────────  │
│ 100                          10,000 │
│                                     │
│ ╭─ 单价（美元）──────────────────╮  │
│ │ 0.02                           │  │
│ ╰────────────────────────────────╯  │
│ ╭─ 周期 ─────────────────────────╮  │
│ │ 每月                         ▾ │  │
│ ╰────────────────────────────────╯  │
│                                     │
│ 预计费用                            │
│ 20 USD                     复制结果 │
╰─────────────────────────────────────╯
这里按固定单价估算，未计入阶梯优惠。
```

宽屏时单价、周期并排。更多菜单用于切换文字与查看原文。只有存在可改变的状态时显示重置。图表卡不强行加一排操作按钮，纯文本节点不额外套一层卡片。

| 部位 | 建议实现 |
| --- | --- |
| 外壳 | 默认描边卡，`--md-sys-color-surface` 或随聊天背景选 `--md-sys-color-surface-container-low`，1px `--md-sys-color-outline-variant`，`--md-sys-shape-corner-medium`。不叠加无意义阴影和渐变 |
| 层级 | 一张根卡共用一个外壳。行、列、标签页等内部组默认无边框，重要结果可用一次 `--md-sys-color-secondary-container` 搭配 `--md-sys-color-on-secondary-container` |
| 字体 | 标题 `--md-sys-typescale-title-medium`，关键数值 `--md-sys-typescale-title-large`，正文 `--md-sys-typescale-body-medium`，控件与单位 `--md-sys-typescale-label-large`。项目变量是完整 font 简写。数字可用 tabular-nums |
| 文字和强调 | 正文 `--md-sys-color-on-surface`，辅助信息 `--md-sys-color-on-surface-variant`，焦点和交互强调 `--md-sys-color-primary`，校验失败 `--md-sys-color-error` 加文字 |
| 间距与尺寸 | 常规内边距 16px，紧凑 12px；同组间距 8px，组间 16px。容器宽小于 480px 时单列，480～719px 最多两列，720px 起最多三列。按消息内容可用宽度判断，不能只看窗口 |
| 动效 | 使用工作台 `--md-sys-motion-duration-short`、`--md-sys-motion-easing-standard`。遵循 prefers-reduced-motion，避免流式每帧重播入场动画 |
| 图形 | 复用 Material Symbols Rounded 和已有 `md-icon`。图表用 primary、secondary、tertiary 等角色，必要时配合线形、纹理、编号、直接标签区分，不能只靠色差 |

### 官方组件优先

当前注册文件只引入图标和图标按钮。本地根目录 `node_modules/@material/web` 可查到以下模块；按实际使用在 `material-components.ts` 静态引入，逐个核对本地版本的类型和事件。无需对整个组件库全量导入。

| 交互 | 组件和模块（相对 `@material/web/`） | 关键行为 |
| --- | --- | --- |
| 滑块 | `md-slider` · `slider/slider.js` | 输入期间更新指标，变更结束才播报；有可读名称、当前值、上下限和键盘操作 |
| 数字框 | `md-outlined-text-field` · `textfield/outlined-text-field.js` | 标签始终可辨认，数值约束对应协议，错误可读，避免把正在输入的小数改成格式化字符串 |
| 选择 | `md-outlined-select`、`md-select-option` · `select/outlined-select.js`、`select/select-option.js` | 匹配选项后转回受控数值。菜单不能被卡片 overflow 裁切 |
| 标签页 | `md-tabs`、`md-secondary-tab` · `tabs/tabs.js`、`tabs/secondary-tab.js` | change 时切换对应 tabpanel，按卡片实例生成唯一 ID，关联 aria-controls 和 aria-labelledby |
| 操作 | `md-text-button` 或 `md-icon-button` · `button/text-button.js`、已有图标按钮 | 固定宿主文案、可访问名称和明确的非提交语义。数据不得决定按钮类型和目标 |
| 加载与折叠 | `md-linear-progress` · `progress/linear-progress.js`；受主题约束的 details/summary | 未知进度不显示虚假百分比，展开或收起后焦点留在标题 |

卡片外壳、表格、SVG 可自行实现，样式限制在 `.zui-card` 和 `.zui-*`；检查宿主 `.markdown`、`button`、`table`、`pre` 和表单的全局规则。避免覆盖组件内部的焦点环和状态层。所有颜色、字体、圆角从项目变量读取，缺失角色先在统一主题文件补齐。深浅色无需 JS 重绘，SVG 优先使用 currentColor、CSS 变量和受控数值坐标。

图表必须提供等价数据表或文字列表，不能只给悬停提示。负柱有零轴，折线标数据点和量纲，饼图显示总量与图例。图表下方标签较长时换行，窄屏多列表仅自身横向滚动；表头排序按钮可用键盘访问且更新 aria-sort。卡片最小宽度允许收缩，布局不能把会话栏或输入框挤出窗口。以普通文字对比度至少 4.5:1、关键图形至少 3:1、触控区域尽量达到 48 × 48 CSS 像素作为项目验收目标。用实际渲染测量。

## 7. 模型生成与三档偏好

### 设置的单一来源

建议沿用工作台“默认值”设置，增加“回答展示”字段 `answerUi?: "plain" | "auto" | "rich"`。默认 auto，仅用于主工作台。使用 `config.json` 中独立的工作台配置项，先确认配置加载、默认值、序列化与预设合并不会丢弃字段。不要把设置写到用户问题、项目规则或长期记忆里。

1. 扩展 `WorkbenchSettingsValues`、`settings.save` 校验、配置读写、`settingsOf` 参与 revision 的字段及 `main.ts` 对应设置表单。老配置缺字段时按 auto；老客户端保存其他设置而缺该字段时保留已有值；非法值在写入前拒绝。多窗口冲突沿用 revision 检查。
2. 建议明确区分“当前生效”与“已保存默认值”。首版若沿用创建工作进程时加载的配置，则**新模式在下次启动工作台后生效**，保存时明确提示。不要在运行中为了改偏好重启工作进程。可通过现有运行态快照增加可选字段 `answerUi` 让浏览器知道实际模式，缺失时按旧工作台兼容处理，禁止猜测已生效。
3. 需要即时查看文字时提供本地“显示为文字”操作，只影响当前卡片。若后续做即时全局切换，必须在新运行开始时冻结有效模式，覆盖排队、暂停恢复、引导、重试及多窗口控制权；严禁用进程全局变量串会话。
4. 在主工作台创建 host 时显式传入生效模式。只在预期的主工作台回答上启用模板；核实复用主会话的后台任务、侧聊派工是否会继承提示，若会则在对应入口禁用。终端、纯文本打印、审核模型、子任务内部通信和侧聊不要主动获得卡片规则。选择 plain 时不发送组件目录，必要时只明确要求普通 Markdown，对历史合法块显示文字版。

| 模式 | 生成原则 |
| --- | --- |
| 纯文本 plain | 普通 Markdown。旧卡片转换为可读文字，保留原文查看和完整导出 |
| 自动 auto | 仅在查看趋势、比较多项、试算参数等能显著降低理解成本时使用。简答、代码、报错解释默认普通 Markdown |
| 丰富交互 rich | 在有实际数据和合适交互时优先用卡片。仍允许纯文字，不能为了画图虚构数据 |

### 模型提示词草案

以下内容放在新建的 `prompts/intelligent-ui.md` 里，并通过 `runtime-system.md` 条件引入。开发时补上第 3 节字段的紧凑列表、一个完整短示例和必要上限，使用现有模板机制。保持提示词与解析器用同一组样例验证。

> 先用一句话给出结论。适合比较、查看变化或试算时，可插入独立的 z9t-ui 代码块，每块严格输出一个 v1 JSON 对象，正常文字留在代码块外。只用已列出的组件和字段。简单回答直接用 Markdown。控件只改变本卡片里的数字，不能调用工具、授权或发起请求。没有可靠来源时说明假设，示例要标为模拟数据。不要编造命令执行、测试通过或文件变更记录。不要输出样式、脚本或链接字段。讲解协议本身时，把示例放在四反引号围栏中。优先一张紧凑卡片，避免重复正文。

三档都不允许添加隐藏用户消息、自动重试生成或因 UI 解析失败增加模型收费。真实模型能否稳定输出协议需另行评测。

## 8. 安全、兼容和失败处理

| 风险 | 实现要求 | 验证办法 |
| --- | --- | --- |
| 模型注入页面元素 | 使用受控标签工厂、textContent 或逐字段 escapeHtml。禁止展开模型对象到元素属性、innerHTML、SVG 路径、class、style、URL 或事件 | 标签含尖括号、引号、伪按钮和图片时只显示文字，无额外 DOM 和请求 |
| 绕过工具权限 | v1 只允许本地显示、试算、复制、重置。无 action、tool、command、href、远程图片，不能接入审批或恢复按钮 | 监测应用发出的命令和网络，拖动与切页无新增请求。未知字段整卡拒绝 |
| 冒充受信结果 | 模型生成数据不能使用工作台的系统审批样式、真实成功标记或已验证来源徽章。与原始工具记录分区 | 同一轮生成“已通过”字样及一次失败工具记录，原记录仍完整且不可被覆盖 |
| 历史回放和跨会话 | 只从脱敏后的原始消息派生显示内容，不静默运行操作或写回交互值。每次加载全文校验会话与版本 | 切换两会话、迟到事件、刷新、撤销和分支均不串值，无重放副作用 |
| 资源过大或格式损坏 | 按限额拒绝，单卡错误隔离，不吞后续合法块，不依赖自动修补 | 截断、深嵌套、超长数字、无效 JSON、极长单行、超预算卡与正常卡混排 |
| 诊断泄露 | 记录错误分类、版本、组件数量、大小、耗时即可；沿用项目诊断开关，不默认上报 | 不记录原始提示词、卡片正文、试算输入或敏感路径 |

若后续要加“查看差异”“执行命令”，另立协议版本和权限设计，从真实工具记录解析标识符、校验工作区及会话，并走原有确认流程。不要给 v1 留可执行透传口。


## 9. 给开发 Agent 的执行顺序

以下清单未执行。建议先做一个能跑通的端到端例子，再增加组件。每批先写会失败的行为测试，看到预期失败后实现，重新跑同组测试。每批报告改动、测试结果和未验证项，不以截图代替功能测试。

### P0 · 从一句助手回答到一张原生指标卡

- [ ] 记录起始 Git 状态、Bun 版本和三个包的检查基线。识别现有未跟踪文件，勿清理。确认目标工作区根目录。
- [ ] 在 `workflow-ui-protocol/test/intelligent-ui.test.ts` 先测合法指标、错误版本、HTML 字面量和非法字段。按第 4 节实现最小类型、校验、文字投影和导出。
- [ ] 在 `workflow-web/test/intelligent-ui-stream.test.ts` 用逐字符输入测试普通围栏和专用围栏。确保普通 Markdown 路径不变。接入 `renderEntry` 的实时与历史分支，先做单个 metric 和 Material 3 外壳。
- [ ] 给本地模拟模型加可重复触发的固定测试回答，不在生产代码里根据问题关键词强行插卡。让助手依次发出正文、完整指标、后续正文，控制延迟以观察中间状态。
- [ ] 实现纯文字回退、长文加载、原文复制与高亮。先通过底层检查再注入模型提示。开发中的提示只能公布已通过验收的组件。
- [ ] 接通设置读写、revision、配置兼容和运行态显示。核对 `readOrSaveSettings` 里手动重建 `settingsDraft` 的位置，避免保存后新字段被丢弃。对普通和命名预设各跑一次。

**阶段出口**　主工作台能在流式回复中显示一张指标卡；同一条消息关闭卡片后仍可读，复制全文与原始数据相同。非法卡片和旧消息不会破坏前后文。

### P1 · 补齐静态组合与数据展示

- [ ] 按字段表补齐 stack、row、grid、text、metric，增加嵌套预算及纯文本遍历测试。先做窄屏再做宽屏。
- [ ] 实现 barChart、lineChart、pieChart、table。先测负值、单点、全零、同值、长标签、表头与行不等宽等边界。
- [ ] 完成表格排序、键盘操作、等价文字和受控 SVG。将样例 B、C 中各数据组件单独作为根节点测试。
- [ ] 基于浏览器截图检查 Material 3 外观，验证深浅色切换、200% 缩放和对话栏宽度变化。校验卡片不会覆盖下一条消息、输入框和审批按钮。

**阶段出口**　相同数据在图表、表格和文字投影中一致，主界面无新增横向溢出，无需模型传入颜色和尺寸。

### P2 · 完成交互与真实工作流

- [ ] 在 `workflow-ui-protocol/test/intelligent-ui-expression.test.ts` 先测运算优先级、未声明绑定、异常值、恶意表达式和资源限制。实现受限计算及运行时错误恢复。
- [ ] 在 `workflow-web/test/intelligent-ui-runtime.test.ts` 覆盖实例身份、同名变量隔离、切换、重置、移除、内容替换和清理。实现 tabs、collapse、slider、numberInput、select。
- [ ] 用第 3 节三个样例做共享契约测试，更新模板。确认模型请求实际包含预期能力、用户原文不带协议说明、终端及审核入口不带该规则。
- [ ] 接入 GUI 自动化的浏览器阶段。拖动时持续推送消息，再插入工具结果，触发局部和整段两种刷新。检查焦点、草稿、状态和滚动锚点。
- [ ] 运行第 10 节矩阵，检查未授权操作、回退、历史与资源释放。补产品用法和 [工作台更新记录](../packages/workflow-agent/CHANGELOG.md) 的 Unreleased 项，列出实际支持范围。

**阶段出口**　样例 A、B、C 在浏览器实际通过；工作台原有聊天、审批、文件、长文、搜索、恢复、历史和终端行为未出现新增回归。未验证的平台或供应商单列。

## 10. 验收矩阵

| 编号 | 操作或输入 | 应看到的结果 |
| --- | --- | --- |
| UI-01 | 普通 Markdown、代码、相对文件链接、超长代码行 | 原有排版、复制和预览策略不变，没有多余卡片 |
| UI-02 | 将同一专用块放进用户消息、工具输出、四反引号示例、列表和引用 | 都不激活；助手顶层合法块才会挂载 |
| UI-03 | 样例 A 每次多一个字符，重复某几次快照，结束行换行后暂停 | 正文先出现，JSON 不闪现，只有一张可用卡；后续正文继续出现 |
| UI-04 | 样例 A，1,000 → 5,000 → 每年 → 单价 0.03 → 重置 | 依次为 20、100、1,200、1,800、20 USD。观测无额外模型调用 |
| UI-05 | 输入空串、负值、半个小数，模拟中文输入法合成，期间推送下一段文字 | 草稿和光标保留；错误有说明，旧值不冒充新结果；完成合法输入后重新计算 |
| UI-06 | 样例 B 选择数据页，点击数值表头三次 | 行顺序 C/B/A → A/B/C → 原序；另用原序 2、10、1 的夹具验证数值排序和复原。切回图表再回来不丢状态 |
| UI-07 | 样例 C 展开统计口径，比较图例、文字和表格 | 30/40 为 75%，另 25% 为待处理；折线 3、12、20、30，顺序一致 |
| UI-08 | 同一条两块使用相同变量名，另开一会话并排预览 | 两卡、实时与预览、不同项目和会话互不改变。后到 sourceId 不重置原卡 |
| UI-09 | 拖动时继续输出、插入工具结果、一次消息重发；再回滚文本替换卡片 | 拖动不被普通更新中断；重复事件无重复监听；真正替换时清理旧值 |
| UI-10 | 缺右括号、版本 2、未知组件、未知字段、截断、用户停止 | 能区分等待、需要加载、无效和停止；错误可查看，恢复操作正常，后续合法卡仍显示 |
| UI-11 | 将开头围栏、JSON、闭合行分别跨过第 8,000 个字符；搜索中间片段，分片加载时切会话 | 不错误激活；从头补齐后仅挂载一次。旧请求不能替换新会话内容 |
| UI-12 | 值为 0、负数、极小数和相等序列，单点折线、全零饼图、超长标签 | 无 NaN、Infinity、非法 SVG 或页面溢出；全零饼图明确回退，不画假比例 |
| UI-13 | `2+3*4`、`-(2+3)*4`、`1/0`、未知变量、属性读取、深度 7 的树和第 65 个节点 | 14、-20、局部计算错误；其余按校验规则拒绝。各上限同时有边界刚好合法和超一项测试 |
| UI-14 | 标题写入 HTML、伪造审批属性、外部地址，加入 action、style 等额外字段 | 普通字符串只显示文字；额外能力拒绝，无页面外副作用，原审批与权限状态不变 |
| UI-15 | 设置三档、重启、旧配置缺字段、旧窗口并发保存、命名预设 | 模式与生效提示一致；旧设置不丢失，冲突不覆盖审批或搜索配置 |
| UI-16 | 搜索、复制全文、复制结果、导出、刷新、重新打开、终端续接 | 高亮位置正确；原文可复现，复制结果用当前值；刷新恢复初值，终端显示可读信息 |
| UI-17 | 仅键盘遍历、切页、排序、调整、重置；测试减少动态效果 | 焦点可见、无键盘陷阱或误发聊天。隐藏页不参与焦点顺序，读屏能获得值和状态 |
| UI-18 | 明暗主题 × 1440/1024/768px 窗口，另测 320/480px 消息可用宽度和 200% 缩放 | 字体、圆角、控件与工作台统一；仅宽表可局部滚动，弹出菜单不被裁切，截图附报告 |
| UI-19 | 循环切换 50 次会话，连续重放 100 次累计更新，移除卡片后再触发输入 | 缓存有界，旧实例、监听器与观察器能释放，未挂载卡无响应，不重复计算 |
| UI-20 | 同时显示真实工具失败记录与模型声称成功的指标 | 失败记录仍可辨识，模型卡片无系统成功标记或执行权限 |

### 建议运行命令

在仓库根目录执行。基线要求 Bun 1.3.14 或更新，使用仓库现有依赖。下列为后续开发验收命令，本次编写文档未运行这些功能检查。

```sh
git status --short --branch
bun --version
bun --no-env-file test packages/workflow-ui-protocol/test packages/workflow-web/test packages/workflow-agent/test/gui-*.test.ts
(cd packages/workflow-ui-protocol && bun --no-env-file run check)
(cd packages/workflow-web && bun --no-env-file run check)
(cd packages/workflow-agent && bun --no-env-file run check)
(cd packages/workflow-web && bun --no-env-file run build)
```

按修改范围补跑运行时、配置、终端和实际触及的上游测试。仓库已有静态检查失败时保留前后结果，按文件定位本次新增错误，不批量格式化无关文件。GUI 脚本应先增加本功能的模拟回答和断言，再执行浏览器阶段。以下为 macOS Edge 示例，使用独立的临时报告目录。

```sh
REPORT_DIR="$(mktemp -d)"
MY_AGENT_TEST_BROWSER='/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' \
  bun --no-env-file run gui:e2e --report "$REPORT_DIR/intelligent-ui.json"
```

未设置 `MY_AGENT_TEST_BROWSER` 时只能证明接口工作。看报告里的 browser 状态、失败步骤和实际截图。`bun run z9t --gui --demo` 可辅助手工检查工作台，当前 demo 不保证产生 v1 卡片，不能把打开首页当作功能通过。

### 模型效果与性能评估

把真实供应商评测和本地功能测试分开。获得调用授权后再按供应商和模型记录。建议固定 100 条题，普通问答 20、数据分析 15、技术解释 15、交互试算 15、编程结果 15、研究对比 10、异常与权限 10。每组提前标注是否需要卡片、允许的表达形式、正确数值和不应出现的行为。普通问题没有卡片也可以是正确结果。对照 plain、auto、rich，保留原始计数和失败样例。

| 指标 | 建议目标和口径 |
| --- | --- |
| 协议有效率 | 合法块数 / 生成的完整专用块数 ≥ 98%。另报未闭合次数、应出卡未出卡次数，分母为 0 时标为无样本 |
| 普通问答误用 | 无明显收益却生成卡片的普通问题数 / 普通问题总数 ≤ 5% |
| 本地交互延迟 | 从 input/change 到新值绘制的第 95 百分位低于 100 ms，记录设备、浏览器、样本数和卡片规模 |
| 流式和历史 | 固定测试集中意外重置、重复挂载、整条回答丢失、越权操作均为 0；历史夹具全部恢复 |
| 成本与等待 | 分别记录首次可读文字、首个可操作组件、总输出 token、请求次数和构建体积变化，先与同题纯文本对照再定预算 |

## 11. 回退与交接

1. **单卡故障**　显示可读降级内容和查看原文入口，保留前后文和其他卡片。
2. **用户暂时不想交互**　使用卡片文字视图。长期关闭选 plain，按界面提示生效。注意 plain 仍需解析合法历史块来生成文字。
3. **解析器或运行时自身故障**　在前端入口保留直接调用旧 Markdown 路径的总开关，并禁止后端注入组件提示。这个应急路径可见原始围栏，但不运行卡片逻辑。无需重新写入历史或删除用户配置。
4. **交付给用户**　列出实现的组件与未支持项，给一条可复现试算问题、设置入口和生效条件。附自动化命令、浏览器报告、明暗截图、已测模型及未验证项目。不要把模拟响应描述为真实模型表现，也不要把技术验收写成人工验收。

### 首版实现任务（历史原文）

原任务要求按 AGENTS.md 和本文第 9 节依次落地三批功能。维护时以已合入的协议和测试为准，上述未勾选项保留为初始验收标准。
