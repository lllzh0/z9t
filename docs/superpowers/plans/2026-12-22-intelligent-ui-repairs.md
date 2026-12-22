# z9t 智能回答卡片修复计划与验收单

> 供接手开发的 Agent 使用。**先修 F01 工作台刷新卡住和 F02 展示偏好失效，再修数据与状态问题。** 本文记录问题和修复要求，编号沿用上一轮审查顺序；2026-12-23 已按 A–E 批次完成并逐项复核，完成记录见末尾。

**基线**　2026-12-22，`main` 的 HEAD 为 `2dd79bc5ac8959536cc1beade0c1c718d60ca6c5`，另加当时工作区里未提交的 Intelligent UI 实现。单独检出这个提交没有完整的卡片功能。原开发要求见 [智能回答卡片开发与验收说明](../../workflow-agent-intelligent-ui.md)，工程约束见 [AGENTS.md](../../../AGENTS.md)。

**目标**　修复 2 项 P1、10 项 P2、5 项代码规范问题，补齐拖动测试，核实窄屏风险。P1 指会阻塞核心操作或使已提供的设置失效，P2 指特定输入或操作下的错误。F 为功能项，S 为规范项，V 为额外验证。S03 与 F05 修同一处，不能重复计工作量。

**证据范围**　上轮选定的 307 项测试和三个工作台包的类型检查通过，但附加用例发现下列缺陷。文中的“模拟页面”指 Bun + linkedom，能验证页面节点和事件处理，不能证明浏览器真实指针捕获、Material Web 内部行为或视觉效果。上轮单独搭的 Edge 测试页在组件注册处失败，未完成浏览器复核。不要把测试页故障归为产品缺陷。真实模型效果未测。

## 接手前检查

在包含 `packages/workflow-web` 的仓库根目录运行。原机器路径为 `/Users/ly/Desktop/z9t/z9t`。后续命令都从这里开始。

```sh
git status --short --branch
git rev-parse HEAD
git diff --stat
git diff --cached --stat
git ls-files --others --exclude-standard
bun --version
ls packages/workflow-{web,ui-protocol}/src/intelligent-ui
```

- 确认能看到 `runtime.ts`、`answer.ts`、`blocks.ts`、`intelligent-ui.md` 提示模板和相应测试。缺失时先确认是否在同一个工作区。跨机器交接要同时带上未跟踪的源码、测试和原开发文档，单独的 git diff 会漏掉它们。不要打包用户配置、密钥和三个已有的同名包软链接。
- 下文链接中的行号是审查时的定位提示，代码变动后优先找函数。已有修复先跑回归验证，避免覆盖其他人的工作。原文、搜索下标、导出、恢复、审批、终端控制字符处理和 Material 3 主题均需保留。
- 范围限于修复现有 v1 自定义协议及测试。不增加动作权限、模型调用、运行脚本、新依赖或整套前端重构。保留原工作区修改，不自动提交、清理、推送或发布。

## 执行顺序与归属

| 批次 | 范围 | 主要交付 | 进入下一批前 |
| --- | --- | --- | --- |
| A | F01、F02、S02、S04、V01 | 交互结束可恢复刷新，自动与丰富模式有区别 | 模拟页面和本地模型回归通过，记录真实浏览器证据或阻塞 |
| B | F04、F05、F06、F09、S03、S05 | 输入、计算和终端文字正确 | 初始化、手输、重置、文字版和复制结果一致 |
| C | F03、F10、F11、S01 | 多组控件、流式回退、缓存独立 | 重建保留状态，内容失效清状态，容量边界不连锁淘汰 |
| D | F07、F08、F12、V02 | 正确识别围栏、处理切片、复用解析结果、检查窄屏 | 逐字符输出与最终一次性解析结果一致，检查两种主题 |
| E | 全部 | 运行末尾回归矩阵，逐项复核，更新交接记录 | 列出已修、未修、未验证和真实环境证据 |

每批按同一方式操作。先在原有测试文件中写能复现用户可见错误的用例，记录修复前的失败；再改最小范围并跑同组测试。若多人并行，`runtime.ts` 的交互、草稿、标签、缓存由一个人统筹，`blocks.ts` 和 `answer.ts` 先统一边界规则再优化缓存。不要同时重写同一段主渲染入口。

## A · 先恢复核心操作

### F01　P1　卡片外松手后，工作台可能一直推迟刷新

**定位**　[runtime.ts](../../../packages/workflow-web/src/intelligent-ui/runtime.ts#L961) 的 `mountCard`、`ensureDocumentGuards`、`isIntelligentUiInteracting`；[main.ts](../../../packages/workflow-web/src/main.ts#L3393) 的 `renderLiveEntries` 和 [render](../../../packages/workflow-web/src/main.ts#L3659)。

**复现与影响**　模拟页面中，在卡片标题按下鼠标，拖到卡片外松手，再点击外部，交互标记仍为 true。工具或用户消息触发的整段重建、普通界面刷新会继续延后。部分紧急状态仍能刷新，不能据此判断后台任务已停止。另一路径是打开“更多操作”后点击同卡标题，菜单继续展开。

**原因**　根节点按下时设置全局可见的交互标记，释放事件也只在根节点监听。普通标题没有指针捕获，卡片外释放不会经过它。菜单关闭检查注册在 document 冒泡阶段，但卡片已拦截 click，且原判断只问是否在任意菜单内。

**修复步骤**

- [x] 只为确实需要保护的交互登记状态。需要跟踪的按下事件用 pointerId 关联所属卡，在所属 document 的捕获阶段接收释放、取消，处理丢失捕获、窗口失焦、节点卸载。不要强行抢走 Material 滑块内部的指针捕获。
- [x] 菜单外点击使用捕获阶段和事件路径判断是否在**当前菜单**内。覆盖同卡另一处、另一张卡、工作台空白、Escape、菜单项本身。保留阻止宿主误触发的逻辑。
- [x] 指针、菜单、输入法、数字框编辑各有独立的结束条件。最后一个原因消失时只安排一次延迟刷新，不抢先销毁正在处理 click 的节点。失焦或销毁后无悬挂监听。普通失焦不要丢草稿。
- [x] 审批、失去工作台控制权、断线、停止和错误仍可及时显示。不能仅靠清空所有标记、固定超时或禁用刷新保护解决。

**验收**　在 [运行时测试](../../../packages/workflow-web/test/intelligent-ui-runtime.test.ts) 分别对标题和卡片外的兄弟节点发按下、松开。确认交互标记恢复 false，之前排队的刷新能执行。额外测试两个指针先后释放、编辑中关闭菜单、窗口失焦和挂载销毁。真实拖动用 V01 验收。

### F02　P1　自动和丰富交互给模型的规则相同

**定位**　[host.ts](../../../packages/workflow-agent/src/runtime/host.ts#L351)、[提示模板](../../../packages/workflow-agent/src/prompts/intelligent-ui.md#L1)、[主机测试](../../../packages/workflow-agent/test/intelligent-ui-host.test.ts#L55)。原要求见开发文档第 7 节。

**现状**　配置保存与界面标签可以区分三档，模板只收 `plain: answerUi === "plain"`，其余两档均走同一分支。即使重新启动工作台，模型也收不到“更积极使用交互”的策略。

- [x] 复用已有 `UiMode`，模板上下文传入能区分三档的条件，公共协议目录和示例只保留一份。遵循仓库静态 .md 模板规则。
- [x] plain 只要求普通 Markdown，不发卡片目录。auto 只在比较、趋势或试算能明显提升理解时出卡。rich 在数据可靠且适合操作时优先出卡，仍允许简单回答为文字。三档均禁止编造数据和工具结果。
- [x] 保留下次工作进程启动生效的设置语义，测试旧配置、显式覆盖、预设切换、纯终端、侧聊派工抑制及结束后的恢复。不得将策略拼进用户消息。
- [x] 用同一用户问题、同一模型的本地请求夹具比较实际发出的系统指令。只比动态选择的策略部分，排除目录、时间、请求 ID 等噪声。若 rich 重新误用 auto，测试必须失败。真实模型选卡频率另测，不能用夹具证明。

## B · 数据、输入与终端

### F04　P2　数字框生成自己无法继续编辑的值

**定位**　[runtime.ts](../../../packages/workflow-web/src/intelligent-ui/runtime.ts#L649) 的 `buildNumberInput`、`parseNumberDraft`、`applyDraft`、重置写值；[text.ts](../../../packages/workflow-ui-protocol/src/intelligent-ui/text.ts#L13) 的 `formatUiNumber`。

**复现**　初值 1000 被格式化为 `1,000`，在结尾键入 0 得到 `1,0000`，报“请输入完整的数字”。输入 `0.030` 后若重建页面，合法草稿已被删除，显示变成 `0.03`，光标可能跳动。

- [x] 分开“可编辑字符串”和“只读展示数字”。输入框初始化、重置、恢复均写入自身解析器能读回的无分组十进制字符串。对极小数也做往返测试，直接 String(value) 可能返回不支持的指数记法。
- [x] 编辑中保存原始草稿、选区和最近合法数值。合法输入更新联动值，但保留正在编辑的原串；组合输入结束再校验。无效草稿不更新计算值。重置清除草稿、错误、旧值提示。
- [x] 验收 1000 追加 0 得 10000，指标可显示 10,000。空串、负号、`0.`、`0.030`、撤销输入、中文输入法组合、整页重建和重置均有断言。不要简单删除任意逗号后继续算。

### F05　P2　大范围控件会接受越界值和错误步长

**定位**　[validate.ts](../../../packages/workflow-ui-protocol/src/intelligent-ui/validate.ts#L138) 的 `alignedToStep`、slider/numberInput 初值分支，以及 [runtime.ts](../../../packages/workflow-web/src/intelligent-ui/runtime.ts#L326) 的手输校验。与 S03 合并修复。

**最小输入**　将下面 JSON 传入 `parseUiCard`。当前接受负数。再将 n 换成 1000000000.5，会接受半个步长。测试手输时从合法初值 0 开始。

```json
{"v":1,"type":"numberInput","label":"数量","bind":"n","min":0,"max":1000000000000,"step":1,"state":{"n":-100}}
```

**原因**　最大值乘 10⁻⁹ 使下限容差达到 1000。步数越多，步长判断允许的余量也越大，最终连半步都会放过。

- [x] 在共享协议包提取同一套纯数值判断，区分范围、步长和非法数值。先检验有限性及全局限额，再比较本侧边界。不能用远端最大值放大下限误差。对无法可靠计算的非有限步数明确拒绝。
- [x] 步长基点优先 min，否则为 0。使用十进制对齐或与实际浮点精度相关且严格有界的误差，不能宽到吞掉有意义的半步。错误说明体现起点，例如“从 0.1 开始，每次增加 0.2”。
- [x] 共用同一组用例测协议初值和运行时输入。上述两个值拒绝，0、1、10¹² 接受；min=0.1、step=0.2 时 0.3 接受、0.2 拒绝。保留常见小数运算的可接受误差。非法输入不污染联动指标或复制结果。

### F06　P2　极小数 round 产生“暂时无法计算”

**定位**　[expression.ts](../../../packages/workflow-ui-protocol/src/intelligent-ui/expression.ts#L265) 的 `roundHalfAwayFromZero`。

**原因**　0.0000005 转字符串后为 `5e-7`，现实现再追加 `e6`，拼出无效数值。负数同样受影响。

- [x] 调整十进制位移时合并已有指数，或采用等价的受限十进制运算。不要因此放开表达式语法对指数输入的限制。保留小数位 0～6、绝对值上限和正负数恰好一半时向远离零的方向舍入。
- [x] 在 [表达式测试](../../../packages/workflow-ui-protocol/test/intelligent-ui-expression.test.ts) 中加入下表。既测字面量，也测状态变量及除法产生的小值。只读文字、复制与卡片指标应一致。

| 表达式 | 审查时 | 期望 |
| --- | --- | --- |
| `round(0.0000005,6)` | undefined | 0.000001 |
| `round(-0.0000005,6)` | undefined | -0.000001 |
| `round(0.0000001,2)` | undefined | 0，不能显示负零 |
| `round(1.005,2)`、`round(-1.005,2)` | 现有回归样例 | 1.01、-1.01 |
| `1/0` | 现有错误处理 | 仅关联指标不可用，其余卡片正常 |

### F09　P2　终端把两个数字拼成一个，还改写用户提问预览

**定位**　[text.ts](../../../packages/workflow-ui-protocol/src/intelligent-ui/text.ts#L103) 的 `projectIntelligentUiText`、[blocks.ts](../../../packages/workflow-ui-protocol/src/intelligent-ui/blocks.ts#L172) 的结束偏移、[ink-shell.ts](../../../packages/workflow-agent/src/tui/ink-shell.ts#L110) 的 `sessionPreview` 和 `historyHeader`。

**复现**　输入以下助手正文，当前文字输出为“件数：1234 人参加”。这会改变数量含义。

````markdown
```z9t-ui
{"v":1,"type":"metric","label":"件数","value":12}
```
34 人参加
````

- [x] 保留分块器的无损偏移约定。文字替换时补回结束围栏实际消耗的换行；原文末尾没有换行时不要强加空行。检查 LF、CRLF、连续两卡、空段、紧跟标题与列表。
- [x] 终端只对助手文字投影。用户提问、示例代码、搜索与会话原文保持原语义。允许预览沿用现有空白压缩和宽度裁剪，不把用户写的协议改成统计结果。
- [x] 验收输出为两行 `件数：12` 与 `34 人参加`；单行预览须有分隔。分别测 Ink 历史标题、最近提问、最近回复及 classic 助手展示。


## C · 交互状态与缓存

先统一三个概念。**挂载**指把卡片和事件接到页面上。**重建**指消息内容没变，只重画页面。**失效**指卡片已被撤回、替换、删除或所属会话已关闭。重建保留试算，失效清除试算。不能把每次拆下页面节点都当成失效。

### F03　P2　同一卡片内的多组标签页互相覆盖

**定位**　[runtime.ts](../../../packages/workflow-web/src/intelligent-ui/runtime.ts#L405) 的 `CardInteractionState.activeTab`、`buildNode`、`resetAll`。

**复现**　用以下 JSON 挂载，切换第一组到第二页，第二组保持第一页。用原消息键和同一个状态仓重建。模拟页面实测索引由 `[1,0]` 变为 `[1,1]`。

```json
{
  "v": 1, "type": "stack", "children": [
    {"type":"tabs","tabs":[
      {"label":"甲","children":[{"type":"text","text":"甲页"}]},
      {"label":"乙","children":[{"type":"text","text":"乙页"}]}
    ]},
    {"type":"tabs","tabs":[
      {"label":"丙","children":[{"type":"text","text":"丙页"}]},
      {"label":"丁","children":[{"type":"text","text":"丁页"}]}
    ]}
  ]
}
```

- [x] 参照已有折叠和排序状态，按结构路径保存每组索引。读取时单组校验范围，写入只影响本组，重置时恢复所有组。不要以标签文字或临时 DOM ID 作为持久键。
- [x] 验收同级和嵌套 tabs、重复标签名分属不同组、不同组页数不同。重建后仍是 `[1,0]`，重置后 `[0,0]`。同时核对选中标签、可见面板、键盘焦点和无障碍关联。

### F10　P2　卡片被撤回再生成后，旧试算值复活

**定位**　[patch.ts](../../../packages/workflow-web/src/intelligent-ui/patch.ts#L36) 的 `syncAnswerChildren`、[main.ts](../../../packages/workflow-web/src/main.ts#L3435) 的局部刷新、[runtime.ts](../../../packages/workflow-web/src/intelligent-ui/runtime.ts#L1092) 的状态清理。

**复现**　同消息同位置挂载默认 1000 的数字框，改成 42。让下一份累计文本回退到尚未闭合的围栏，再补回完全相同的卡片。上轮模拟重现旧值 42。局部替换销毁了节点和监听器，却保留状态仓中的旧键；原始内容相同，签名也相同。

- [x] 在该消息范围比较更新前后的已确认卡片键。如果合法块退回未闭合、变无效、消失或内容被改写，明确删除对应旧试算。考虑从“有卡片”回到“整条普通 Markdown”的分支。
- [x] 仅因视图重建、普通后文追加、相同快照重发或补充 sourceId 时保留状态。不要对局部子树执行全局清理，避免误删其他消息、预览或同条消息里的另一张卡。
- [x] 先锁定以下序列，再改 F11 和 F12。测试需要经过真实的 patch 和 hydrate 路径，不能只单测 Map.delete。

| 累计消息变化 | 用户可见结果 |
| --- | --- |
| 卡 A 从 1000 改为 42，追加尾文 100 次 | A 仍为 42，后文出现，已完成卡片节点不被替换 |
| 同卡同内容，整页重建 | 仍为 42，草稿、焦点和排序按原约定恢复 |
| A 退回未闭合，随后重新闭合 | 新 A 从 1000 开始 |
| A 与 B 同时存在，仅 B 消失再恢复 | A 的值不动，B 从初值开始 |
| 整条消息被移除或换项目 | 不保留可误用的旧状态、回调和解析缓存 |

### F11　P2　超过 128 张卡时重建可能清空全部试算

**定位**　[runtime.ts](../../../packages/workflow-web/src/intelligent-ui/runtime.ts#L61) 的 `IntelligentUiStore.stateFor/update/prune` 及 `mountCard`。另核对 [main.ts](../../../packages/workflow-web/src/main.ts#L390) 的 512 项块注册表，两者不是同一缓存。

**复现**　129 条独立消息，每条一张卡，分别改为 42。按原顺序重建。上轮模拟页面中保留 0 张。恢复第一张未命中时便插入默认值，挤掉下一张待恢复的卡，依次连锁。

- [x] 将本轮需要恢复的状态与新建默认状态分开。可先确定存活键，再批量恢复，最后做有界淘汰；或仅把修改过且暂不挂载的状态放入有界缓存。不要每访问一次默认值就提升其保留优先级。
- [x] 合并 `stateFor` 和 `update` 中的淘汰逻辑。优先保留正在编辑和用户改过的实例。不要简单调大或移除容量上限。已挂载节点的状态和暂存缓存分别定义生命周期。
- [x] 测试容量 3 的小样本，以及 127、128、129 张卡。仅改第 129 张后重建，该值必须保留。若 129 张全改且保持 128 项缓存策略，原先仍在缓存中的 128 项应全部恢复；若改为独立保存活跃实例，也可以全部恢复。禁止恢复过程中新增连锁丢失。
- [x] 反复重建、切换项目和会话 50 次后，销毁的控件没有响应，监听和缓存不持续增长。说明采取了哪种超限策略及其代价。

## D · 围栏、长消息与增量更新

### F07　P2　列表里的协议示例被当成可操作卡片

**定位**　[blocks.ts](../../../packages/workflow-ui-protocol/src/intelligent-ui/blocks.ts#L103) 的 `splitAnswer`、[answer.ts](../../../packages/workflow-web/src/intelligent-ui/answer.ts#L101) 的 `renderAssistantAnswer`。

**复现**　下面每行开头的空格有意义。工作台已有 Markdown 解析器 Marked 把专用围栏归入父列表；当前分块器却返回 markdown + card。单个 `listIndent` 进入子列表后丢掉了父级缩进，第 109 行条件两边还写了同一个值。

````markdown
- 父项
  - 子项

  ```z9t-ui
  {"v":1,"type":"text","text":"只是代码示例"}
  ```
````

- [x] 用可恢复父级的 Markdown 上下文或等价的顶层 token 判定。共享逻辑必须能在终端运行。不要只删掉重复三元表达式，或只禁止某一个缩进值。
- [x] 两端对照测试嵌套列表退一级、引用、四反引号外层、波浪线围栏、缩进代码、HTML 注释和真正顶层卡片。普通代码保留高亮及复制。逐字符流式阶段也不能短暂激活示例。
- [x] 额外测前一个专用块漏掉结束符、后面另有独立合法块的情形。仅在可确认是下一个顶层专用块时进行错误恢复；不能把普通代码内部示例救成卡片。所有块按偏移拼回必须与输入完全相同。

### F08　P2　预览截断提示被当成真正的闭合换行

**定位**　[projection.ts](../../../packages/workflow-agent/src/gui/projection.ts#L105) 的 `clip`、[main.ts](../../../packages/workflow-web/src/main.ts#L7595) 的 `renderEntry`、[blocks.ts](../../../packages/workflow-ui-protocol/src/intelligent-ui/blocks.ts#L162) 的 `closed`。

**复现**　让预览第 8000 个字符正好是结束围栏第三个反引号，第 8001 个字符为 x。完整消息的这行并非合法结束符。当前预览追加了以换行开头的“已截断”提示，预览识别为 card，加载全文反而变成 invalid。即使去掉提示，非流式截断片段仍可能把片尾当成终点。

```ts
const fence = "```"
const card = [fence + "z9t-ui", '{"v":1,"type":"text","text":"测试"}', fence].join("\n")
const full = "a".repeat(7999 - card.length) + "\n" + card + "x"
const visible = full.slice(0, 8000)
```

- [x] 前端按 `shownLength` 提取实际可见原文。展示用的提示另行渲染，不能参与解析，也不能通过全局替换提示语删除正常正文。`shownOffset > 0` 继续走安全片段路径。
- [x] 围栏行后有真实换行才能在未完成消息中确认闭合；无换行时必须同时满足非流式和未截断。注意 CRLF、UTF-16 代理对边界及开头围栏跨片。保留 8,000 字符预览限制。
- [x] 同时核对 [fetchEntryText](../../../packages/workflow-web/src/main.ts#L9243) 和 `entryTextAction`。原有分段逻辑主要检查 offset，还需验证响应会话、条目、修订号及返回时作用域。此项为原开发要求的兼容检查，不单列为本次新增回归。旧请求不得污染新会话。
- [x] 验收上例的初始投影及无提示切片均为 pending，全文为 invalid。将 x 换成真实换行，补齐后只挂载一次。完整、未截断、末尾无换行的合法块仍可挂载。截断点前已经完整的卡片继续可用。

### F12　P2　后文每次更新都重新解析已完成卡片

**定位**　[answer.ts](../../../packages/workflow-web/src/intelligent-ui/answer.ts#L101)、[blocks.ts](../../../packages/workflow-ui-protocol/src/intelligent-ui/blocks.ts#L75)、[patch.ts](../../../packages/workflow-web/src/intelligent-ui/patch.ts#L25)。

**复现**　第一张合法卡片闭合并有真实换行，后续只追加普通文字，连续送入 100 份累计快照。当前对同一 JSON 解析 100 次。页面节点得到复用并不代表协议解析已复用。

- [x] 先完成 F07、F08 和 F10。无协议标记的普通回复优先走原 Markdown 路径。按项目、会话、展示区域和消息隔离增量解析状态，缓存稳定前缀的块、校验结果和安全重扫位置。
- [x] 纯追加只重新处理未稳定尾部。保留上下文，尤其是前缀中的列表、外层代码围栏和引用式链接。重复快照不重复解析，替换、回退、切片边界变化和结束信号须重新确认受影响区域。不得靠位置或短签名单独认定内容相同。
- [x] 测试在同一消息连续更新的入口添加局部计数，避免永久修改全局 JSON.parse。首次闭合一次，追加 100 次普通正文额外解析 0 次；改写卡片后重新解析并显示新值。先核对结果与全量解析等价，再比较耗时和内存。缓存与消息一起清理。


## 代码规范修复单

以下对应 [仓库规则](../../../AGENTS.md) 第 45、87～93、305～337 行。按所属批次顺手处理，不另开大范围重构。

### S01　删掉禁止使用的 ReturnType

- [x] [运行时测试第 101 行](../../../packages/workflow-web/test/intelligent-ui-runtime.test.ts#L101) 的 mount 返回类型用 [answer.ts 已导出的 AnswerRenderResult](../../../packages/workflow-web/src/intelligent-ui/answer.ts#L34)。保留 registry 的明确类型。运行对应测试和包类型检查，确认新增代码里没有 `ReturnType<>`。

### S02　交互状态和内容签名只保留一套实现

- [x] [runtime.ts 第 793 行](../../../packages/workflow-web/src/intelligent-ui/runtime.ts#L793) 的 `setActiveReason` 和第 867 行的 `markActive` 重复操作同一个 Set。结合 F01 合并为统一入口，核对 `activeReasonsFor` 的 WeakMap 是否还有独立用途。只有从空到非空或从非空到空时才发交互状态变更，销毁时解除监听。
- [x] [runtime.ts 第 223 行](../../../packages/workflow-web/src/intelligent-ui/runtime.ts#L223) 及文件末尾导出的同名签名函数与 [answer.ts 第 91 行](../../../packages/workflow-web/src/intelligent-ui/answer.ts#L91) 不同。先搜索所有调用及导入，保留实际使用的一份。签名用来判断卡片内容变化，不能替代消息作用域。测相同文本不同块类型、相同位置不同内容、相同内容不同消息。

### S03　初值和手输共用数值规则

- [x] 与 F05 一起完成。把字段解析与数值约束分开。协议层负责判断数值和约束，前端负责合法草稿转换及错误提示，不能各自维护不同的容差、限额或基点。测试同一批合法和非法数值在两个入口结论一致。

### S04　用真实消费结果替代文案匹配

- [x] [主机测试](../../../packages/workflow-agent/test/intelligent-ui-host.test.ts#L55) 目前检查提示标题、示例文字和手动设置的状态。改为检查实际发往模拟供应商的系统消息、策略差异、用户原文和派工结束后的恢复。若需稳定判定，可给模型规则使用明确定义的策略字段，同时独立检查该分支确实带有相应选卡指令。只改标签不能让测试通过。
- [x] [演示测试](../../../packages/workflow-agent/test/demo.test.ts#L46) 不依赖 JSON 空格和演示措辞。把实际收到的流式片段按顺序拼接，交给生产分块器和校验器。验证能识别一张有效试算卡、数值绑定正确、联动结果正确、终端演示不激活。任意更改空白不应破坏测试，删掉绑定或损坏 JSON 则必须失败。

### S05　真正覆盖表达式词元上限

- [x] [表达式测试第 93 行](../../../packages/workflow-ui-protocol/test/intelligent-ui-expression.test.ts#L93) 的 32 个数字加 31 个加号总计 63。删掉只断言常量等于 64 的检查。下面的 63、64、65 词元已在当前解析器核对。词元是解析器识别的一个数字、运算符等基本单位。64 词元时开头的负号只作用于第一项，结果为 30。

```ts
const base = Array.from({ length: 32 }, () => "1").join("+")
expect(evaluateUiExpression(base)).toBe(32)
expect(evaluateUiExpression("-" + base)).toBe(30)
expect(compileUiExpression(base + "+1", new Set())).toEqual({ ok: false, reason: "limit" })
```

**维护建议**　审查时 `runtime.ts` 为 1,180 行。先保证本次行为测试通过，后续若确有必要，再按控件、状态、焦点和挂载拆分。文件行数本身不作为本次验收失败条件。

## 额外验证与证据

### V01　真实拖动和工具结果到达的时序

[gui-e2e.ts](../../../packages/workflow-agent/scripts/gui-e2e.ts#L1494) 当前直接写入滑块值，在同一卡片根节点派发按下与松开事件，中间等待 1.8 秒。这样无法证明拖动仍在进行时工具结果已到，也覆盖不到鼠标移出卡片。

- [x] 保留快速模拟测试，另在已构建工作台的浏览器步骤中，通过现有浏览器调试接口发送真实鼠标输入。测试标题选中文字并拖出松开；再单独测试滑块拖动、卡外松手和菜单关闭。通过可见元素坐标定位，别直接给控件赋值替代拖动。
- [x] 使用本地模拟模型的可控时序。先让卡片挂载，再按下并移动，待浏览器收到本轮工具结果的协议事件后才松手。可在测试夹具或已有消息记录处观察到达，不要等一个已被延迟刷新的页面行作为松手条件。超时应明确失败。
- [x] 松手前确认滑块仍为原节点且试算值正确。松手后检查工具结果和最终正文可见、任务回到空闲、后续一次普通操作能刷新。不得只断言内存标记。记录拖动期间没有额外聊天请求，明确扣除测试主动发送的那一条。
- [x] 交互期间插入审批或停止请求，确认紧急操作仍可达。测试失败也要释放按键和指针并关闭临时浏览器配置。上轮独立测试页注册失败，优先用现有 GUI 构建及正式的组件注册入口。

### V02　Material 3 窄屏和长单位风险，待真实浏览器确认

[柱状图样式](../../../packages/workflow-web/src/intelligent-ui/cards.css#L328) 前两列最小宽度分别为 64px、60px，数值列禁止换行，另有两段 8px 间距。长数值和单位可能挤出窄容器。目前是静态推断，先复现再改 CSS。

```json
{"v":1,"type":"barChart","title":"窄屏测试","unit":"requests per millisecond","data":[["长标签下的请求数量",1000000000000],["负数",-123456789],["零",0]]}
```

- [x] 分别测 320px 和 480px 消息**可用宽度**、1440/1024/768px 视口、200% 缩放以及明暗主题。检查图表行、卡片、消息区和页面的可视宽度与滚动宽度，并看截图。测试长中文、连续英文、负号和长单位。
- [x] 确认溢出后，优先按容器宽度切成两行、允许标签或单位换行、让列可收缩。不得裁切有效数字、隐藏单位、用全局 overflow 掩盖问题。表格可以在自身区域横向滚动。
- [x] 延用 [统一主题](../../../packages/workflow-web/src/material-theme.css)、现有颜色、字阶、圆角和官方组件。核对菜单不被裁切、焦点环可见、键盘顺序正确。报告中附修复前后相同视口的截图。若不复现，记录数据和尺寸即可。

## E · 回归命令与交付格式

**这些是给接手者运行的命令。** 本次编写文档只复核了部分失败用例和文档自身，不代表修复已完成。建议先在当前基线上跑一遍，再和修复后对比。

### 1. 分组回归

```sh
bun --no-env-file test packages/workflow-ui-protocol/test/intelligent-ui{,-expression}.test.ts
bun --no-env-file test packages/workflow-web/test/intelligent-ui-{runtime,stream}.test.ts
bun --no-env-file test packages/workflow-agent/test/{intelligent-ui-host,demo,gui-workbench-settings,gui-worker}.test.ts
bun --no-env-file test packages/tui/test/assistant-message-prose-color.test.ts
```

### 2. 工作台回归与检查

```sh
bun --no-env-file test packages/workflow-ui-protocol/test packages/workflow-web/test packages/workflow-agent/test/gui-*.test.ts packages/workflow-agent/test/{intelligent-ui-host,demo}.test.ts packages/tui/test/assistant-message-prose-color.test.ts
(cd packages/workflow-ui-protocol && bun --no-env-file run check)
(cd packages/workflow-web && bun --no-env-file run check)
(cd packages/workflow-agent && bun --no-env-file run check)
git diff --check
git status --short
```

本节示例使用 zsh 或 Bash。若环境不支持花括号展开，按实际文件名展开。新增 Ink 预览测试也要实际跑到。检查脚本若在格式化环节退出，单独核对类型检查结果，并区分已有失败与本次新增问题。`git diff --check` 不覆盖未跟踪文件，还要核对新增文件。不能用大范围格式化覆盖他人改动。

### 3. 构建并运行真实浏览器检查

按 [现有 GUI 自动化说明](../../verification/local-gui-automated-checks.md) 在可重建工作台产物的环境执行。构建会重新生成 workflow-web 的 dist。以下是 macOS Edge 示例，其他环境使用实际 Chromium 系浏览器路径。

```sh
(cd packages/workflow-web && bun --no-env-file run build)
REPORT_DIR="$(mktemp -d)"
MY_AGENT_TEST_BROWSER='/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' \
  bun --no-env-file run gui:e2e --report "$REPORT_DIR/intelligent-ui-repairs.json"
```

验收时查看报告中的浏览器阶段、V01 时序和 V02 截图。只有 WebSocket 测试通过或 browser 为 not-configured 均不能算浏览器已验证。手工辅助可运行 `bun run z9t --gui --demo`，发送“演示智能卡片”。模拟响应验证客户端链路，不能代替真实供应商评测。

### 4. 最终复核

- [x] F01～F12 每项给出“修复前现象 → 修改位置 → 修复后观测”。S01～S05 给出对应测试或检查结果，V01/V02 说明浏览器、环境、报告路径及未测范围。
- [x] 对照原开发文档 UI-01～UI-20，尤其复核原 Markdown、普通代码块、长文、终端、历史、审批、复制、导出与会话隔离。注明旧问题、新回归、真实模型和平台边界。
- [x] 未通过的测试保留失败信息；不把“还没跑”写成“已通过”。若某批引入回归，仅撤回该批自己新增的具体变更，保留原有未提交实现，禁止整体 reset、restore 或 clean。

### 可直接转交的任务说明

> 在含有现有未提交 Intelligent UI 实现的 z9t 工作区，先阅读 AGENTS.md、docs/workflow-agent-intelligent-ui.md 和本文。按 A～E 批次修复 F01～F12、S01～S05，补 V01 并先验证 V02。先用失败测试证明问题，再做最小修复。不要改变 v1 自定义协议、Google Material 3 主题、权限和会话原文。不要自动提交或发布。最后按编号报告复现、修改和验证证据，列出所有未覆盖场景。

## 2026-12-23 完成记录（Batch E 复核）

- **范围与结果**：F01–F12、S01–S05、V01、V02 全部完成并复核。分组回归 170 项通过；工作台回归 807 项通过、1 项既有失败（`gui-worker-supervisor.test.ts` 的 macOS `/var`→`/private/var` 路径规范化，修复未触及该文件）；macOS Edge 离线端到端连续 3 次 136/136 通过，V02 窄屏检查 14 项每次 0 失败。
- **关键实现**：F01/S02 交互原因统一与指针归属；F02 三档真实系统指令与后台派工抑制；F04/F05/F06/F09/S03/S05 输入、数值、四舍五入与终端投影；F03/F10/F11 多组标签页、失效状态清理与有界缓存；F07/F08/F12/V02 顶层围栏上下文、预览切片与响应校验、增量解析、窄屏图表换行；S01/S04 类型与真实消费结果测试；V01 真实鼠标拖动/卡外松手/工具结果时序。
- **检查与边界**：五个包 `tsgo --noEmit` 与 `workflow-web` 构建通过；`git diff --check` 通过。本机 `oxlint/oxfmt` 原生绑定缺失，lint/格式检查未运行。真实模型选卡频率/质量、Windows/非 Edge 浏览器、原生浏览器缩放、屏幕阅读器与真实中文输入法未在自动化中覆盖。修复文件最终同步回 `/Users/ly/Desktop/z9t/z9t` 工作区并保持未提交。
- **V02 证据**：修复前真实溢出（320px 消息宽度图表行/卡片/消息区溢出，200% 缩放溢出）与修复后同视口截图已保存在 `/tmp/intelligent-ui-batch-d-v02/before` 和 `/tmp/intelligent-ui-batch-d-v02/after`（临时目录）；最终每轮报告及截图保存在 Edge e2e 报告的临时目录中。

