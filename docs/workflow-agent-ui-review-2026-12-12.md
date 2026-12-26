# z9t 终端与浏览器工作台产品体验审查

> 这是当时版本的评审清单。后续逐项复核见[第二轮对照](workflow-agent-ui-review-2026-12-13.md)，现行操作见[日常用法](workflow-agent-daily-use.md)。

建议先修两处已复现、可能让用户丢失工作成果的问题。终端用户[按 Esc 退出撤销预览，文件仍可能被删除](#issue-01)。浏览器用户[接管只读标签页，可能用旧稿覆盖另一页已保存的新稿](#issue-02)。发布前应分别验证取消后文件不变、接管后两份草稿都可找回。

本版共 **50 项**，其中 P0 2 项、P1 26 项、P2 22 项。终端界面（TUI）独有 8 项，浏览器工作台（GUI）独有 32 项，双端相关 10 项。双端相关表示需要对照两端行为，不代表同一故障已在两端复现。

- 审查对象为 2026 年 12 月 12 日的 z9t 0.2.0 本地工作区，基于 `4395ed16ef`，包含尚未提交的改动。链接指向当时的源码位置，后续修改可能使行号偏移。
- 保留首轮 01–37 的编号和证据，对照[另一份界面审查](verification/ui-usability-review-2026-12-12.md)及当前源码后，合并重叠场景，追加 38–50。每个独立问题计一次。验收方法供修复后执行。
- [处理顺序](#order) · [按场景查找](#index) · [证据说明](#evidence) · [两份审查的对照与取舍](#comparison) · [测试记录和未验证范围](#tests)

<a id="order"></a>

## 建议处理顺序

| 级别 | 数量 | 用户面临的后果 | 处理原则 |
| --- | ---: | --- | --- |
| P0 | 2 | 未确认就发生文件变更或已保存草稿被覆盖 | 优先阻断，取消和接管都不能隐式写入 |
| P1 | 26 | 可能批错操作、丢失输入、执行过期需求、误判隐私或交付，也包括核心工作流程中断 | 已复现的问题优先修复，证据不足的先验证 |
| P2 | 22 | 有替代路径，但难发现、费时或容易误解 | 分场景改进，演示错误等小改动可以提前处理 |

### 排期和验收重点

| 阶段 | 建议一起处理的事项 | 这一阶段应当证明什么 |
| --- | --- | --- |
| 1 · 保护已有工作 | [撤销](#issue-01)、[接管](#issue-02)、[审批误触](#issue-03)、[停止与队列](#issue-04)、[项目隔离](#issue-05)、[轨迹](#issue-06)、[删除](#issue-10)、[只读页](#issue-12) | 退出、停止、切换、删除都符合用户的决定。用两页交错编辑、断线、刷新和重启核对实际文件与保存内容 |
| 2 · 让用户掌握执行过程 | [权限提升](#issue-24)、[命令审批](#issue-38)、[运行状态](#issue-39)、[临时外部工具](#issue-44)、[运行中补充](#issue-33) | 用户能判断下一步何时执行、为什么要批准、哪些授权仍有效。页面状态与服务实际收到的操作一致 |
| 3 · 补齐完整的开发流程 | [侧聊](#issue-11)、[长消息](#issue-14)、[失败恢复](#issue-27)、[修改核对与恢复](#issue-30)、[附件](#issue-35)、[长任务](#issue-36)、[终端阅读](#issue-40)、[会话整理](#issue-42) | 用户能提供材料、检查修改、找回全文、恢复任务并安全撤销。先通过 01，再开放 30 的写入操作 |
| 4 · 保持项目记录可信 | [验收版本](#issue-15)、[资源状态](#issue-25)、[任务启动](#issue-28)、[项目入口](#issue-41)、[任务归档](#issue-43)、[账号管理](#issue-49) | 区分创建、发起、完成和取消。改变条件或重新验收后，旧证据仍可追溯 |
| 5 · 减少日常操作负担 | [窄屏](#issue-20)、[通知](#issue-21)、[搜索](#issue-45)、[离线演示](#issue-46)、[代码阅读](#issue-47) | 首次用户能照提示走通，长时间使用时能定位、阅读并回到原来的工作位置 |

### 两端需要一致到什么程度

用户在两端应当能核对同一会话、同一份改动和同一次授权。停止、删除、撤销的实际后果应当一致。项目规则和记忆范围存在差异时，应在用户发出任务前说明。

终端适合命令、快捷键和分页阅读，工作台适合文件差异、图片、任务列表和复杂设置。人设与团队管理可以集中在工作台。另一端应能说明哪些能力可用、去哪里管理，以及切换是否会影响当前任务。

<a id="index"></a>

## 按场景查找

按场景分组，组内先列高优先级问题。点击问题标题可跳到复现条件、原因、建议和验收方法。

| 场景 | 编号 | 优先级 | 界面 | 问题 | 主要证据 |
| --- | ---: | --- | --- | --- | --- |
| 首次使用 | 26 | P2 | 双端 | [首次登录把不同用途和凭据类型混成一长列](#issue-26) | Edge 实测 |
| 首次使用 | 37 | P2 | GUI | [空工作区没有解释工作区对话、聊天窗和项目任务的关系](#issue-37) | 产品评估 |
| 首次使用 | 46 | P2 | 双端 | [浏览器演示推荐了仅限终端的命令](#issue-46) | 他方实测 |
| 首次使用 | 49 | P2 | GUI | [进入工作台后缺少新增供应商和退出账号的完整流程](#issue-49) | 能力缺口 |
| 输入与引导 | 13 | P1 | TUI | [回复小写 c 会悄悄变成继续上一个任务](#issue-13) | 终端实测 |
| 输入与引导 | 17 | P1 | TUI | [技能名写错，整段需求随错误提示一起消失](#issue-17) | 终端实测 |
| 输入与引导 | 35 | P1 | GUI | [工作台无法直接附图、引用文件或回看历史图片](#issue-35) | 能力缺口 |
| 输入与引导 | 40 | P1 | TUI | [打开长篇帮助先看到文末，阅读时还提示提交和外部编辑](#issue-40) | 他方实测 |
| 输入与引导 | 20 | P2 | GUI | [并排看任务和对话时，右面板挡住了发送区](#issue-20) | Edge 实测 |
| 输入与引导 | 21 | P2 | GUI | [旧会话的报错一直占着新会话的空间](#issue-21) | Edge 实测 |
| 输入与引导 | 33 | P2 | 双端 | [同一句运行中补充，在两端按回车的生效时间相反](#issue-33) | 代码路径 |
| 输入与引导 | 48 | P2 | TUI | [启动阶段连续输入可能让初始化失败](#issue-48) | 代码路径 |
| 执行与审批 | 01 | P0 | TUI | [Esc 取消撤销预览，文件还是被撤销了](#issue-01) | 终端实测 |
| 执行与审批 | 03 | P1 | TUI | [小终端里看不到要改哪个文件，回车却直接同意](#issue-03) | 终端实测 |
| 执行与审批 | 04 | P1 | GUI | [停止之后，旧任务会在新指令之后再跑](#issue-04) | Edge 实测 |
| 执行与审批 | 12 | P1 | GUI | [只读页能点审批却没有回应，也无法正常查阅历史](#issue-12) | Edge 实测 |
| 执行与审批 | 27 | P1 | GUI | [模型请求失败或中断后缺少原地恢复动作](#issue-27) | Edge 实测 |
| 执行与审批 | 36 | P1 | GUI | [长任务缺少用量、上下文和持续目标的管理入口](#issue-36) | 能力缺口 |
| 执行与审批 | 38 | P1 | GUI | [命令审批没有解释转人工的原因，拒绝时也无法给出限制](#issue-38) | 代码路径 |
| 执行与审批 | 39 | P1 | GUI | [整理上下文时缺少明确状态，忙碌期间按钮是否误启用待核实](#issue-39) | 待验证 |
| 执行与审批 | 19 | P2 | GUI | [展开审批差异会把停止按钮挤出首屏](#issue-19) | Edge 实测 |
| 执行与审批 | 22 | P2 | GUI | [提问卡片里输入答案，按回车没有提交](#issue-22) | Edge 实测 |
| 会话与草稿 | 02 | P0 | GUI | [接管标签页会用旧稿覆盖已经保存的新稿](#issue-02) | Edge 实测 |
| 会话与草稿 | 05 | P1 | GUI | [在 A 填的任务草稿，可以直接保存到 B 项目](#issue-05) | Edge 实测 |
| 会话与草稿 | 08 | P1 | TUI | [从命令行恢复后像新对话，模型却带着旧记录](#issue-08) | 终端实测 |
| 会话与草稿 | 09 | P1 | TUI | [命名预设用 F2 往返，未发送草稿消失](#issue-09) | 终端实测 |
| 会话与草稿 | 11 | P1 | GUI | [聊天窗显示的上下文和模型实际记得的内容不同](#issue-11) | 服务实测 |
| 会话与草稿 | 16 | P1 | GUI | [中文还在选字时切换会话，可能把输入存到另一会话](#issue-16) | 模拟事件 |
| 会话与草稿 | 42 | P1 | 双端 | [浏览器整理过的会话在终端仍按另一套规则显示](#issue-42) | 代码路径 |
| 会话与草稿 | 41 | P2 | 双端 | [终端看不到工作台的项目任务，也难判断项目记忆是否可用](#issue-41) | 代码路径 |
| 会话与草稿 | 45 | P2 | GUI | [查找会话时难以连续核对同一关键词的所有位置](#issue-45) | 代码路径 |
| 会话与草稿 | 50 | P2 | GUI | [切换预设会重启工作进程，等待期间缺少明确进度](#issue-50) | 代码路径 |
| 隐私与设置 | 06 | P1 | GUI | [“记录请求轨迹”看似关闭，实际上仍在记录](#issue-06) | Edge 实测 |
| 隐私与设置 | 07 | P1 | GUI | [切到新会话，轨迹详情仍显示旧会话正文](#issue-07) | Edge 实测 |
| 隐私与设置 | 10 | P1 | GUI | [“永久删除”后，侧聊和未发草稿仍留在本机](#issue-10) | 服务实测 |
| 隐私与设置 | 24 | P1 | GUI | [选择完全访问后才说明会关闭命令隔离](#issue-24) | 代码路径 |
| 隐私与设置 | 44 | P1 | GUI | [工作台没有列出可撤销的临时外部工具授权](#issue-44) | 能力缺口 |
| 隐私与设置 | 23 | P2 | 双端 | [“授权已重置”没有告诉用户哪些能力还在](#issue-23) | 终端实测 |
| 隐私与设置 | 25 | P2 | 双端 | [“空白工具”仍包含写文件和运行命令，资源列表看不出启用状态](#issue-25) | Edge 实测 |
| 隐私与设置 | 34 | P2 | 双端 | [换入口后，项目规则可能跟着变了](#issue-34) | 代码路径 |
| 交付与验收 | 14 | P1 | GUI | [超过 8,000 字符的消息，历史也无法连续读完](#issue-14) | Edge 实测 |
| 交付与验收 | 15 | P1 | GUI | [验收条件可以事后改写，任务仍显示已完成](#issue-15) | 逻辑实测 |
| 交付与验收 | 18 | P1 | GUI | [文件点了刷新，右侧仍是修改前的旧正文](#issue-18) | Edge 实测 |
| 交付与验收 | 30 | P1 | 双端 | [工作台缺少整轮差异和撤销，终端恢复列表只显示编号](#issue-30) | 能力缺口 |
| 交付与验收 | 28 | P2 | GUI | [“开始任务”只打开空聊天，容易让用户误以为已开工](#issue-28) | Edge 实测 |
| 交付与验收 | 29 | P2 | GUI | [连续两次聊天窗派单，结果合在一张“本轮”卡里](#issue-29) | 逻辑实测 |
| 交付与验收 | 31 | P2 | 双端 | [研究结论无法方便地回到原文核对](#issue-31) | 逻辑实测 |
| 交付与验收 | 32 | P2 | GUI | [大型目录和报告中的本地链接容易走到死路](#issue-32) | 逻辑实测 |
| 交付与验收 | 43 | P2 | GUI | [误建、取消或重复的任务无法从日常列表妥善移除](#issue-43) | 能力缺口 |
| 交付与验收 | 47 | P2 | GUI | [长回答生成完才排版，代码阅读位置可能变化](#issue-47) | 代码路径 |

<a id="evidence"></a>

## 如何理解证据

首轮实测使用 macOS、Bun 1.3.14、隔离的测试目录和本机模拟模型。涉及模型输入时，用实际收到的请求核对屏幕上的状态。实测能证明所列条件下的行为，不能据此推算所有用户遇到问题的概率。

本版复核了另一份报告、源码和已有测试，未重新运行应用。每项只按主要证据计一次。首轮条目中新补充的实现细节来自源码复核，未单独复现。

文中的“引导”指在任务运行时补充要求，“排队”指留到当前任务结束后再处理。“轨迹”指工作台保存在本机的模型请求记录。

| 主要证据 | 项数 | 证明范围 |
| --- | ---: | --- |
| Edge 实测 | 16 | 在 Edge 浏览器中操作工作台，核对页面、文件或本机请求。涉及双端的条目会补充终端行为 |
| 终端实测 | 7 | 用可模拟按键和窗口尺寸的终端运行程序，核对屏幕、文件或发送给模型的内容 |
| 服务实测 | 2 | 直接检查工作台服务实际保存或发出的数据，未覆盖全部页面交互 |
| 逻辑实测 | 4 | 用构造的输入运行真实处理函数，检查输出，不等同于走完全部界面步骤 |
| 模拟事件 | 1 | 人工安排输入和切换的先后顺序，仍需真实中文输入法复核 |
| 代码路径 | 10 | 从实现和已有说明核对行为，没有逐项在真实环境操作 |
| 能力缺口 | 6 | 对照现有入口与用户目标，指出还缺哪一步 |
| 产品评估 | 1 | 对首次使用的判断，尚无用户访谈或成功率数据 |
| 他方实测 | 2 | 另一份审查实际观察到的现象，本版只复核实现与适用范围 |
| 待验证 | 1 | 能确认部分状态提示缺失，具体操作是否误放行仍需重放 |

## P0 · 优先防止文件和草稿丢失

<a id="issue-01"></a>

### 01 · TUI · Esc 取消撤销预览，文件还是被撤销了

P0 · 执行与审批 · 终端实测

**使用场景与问题**　让 Agent 在临时目录创建文本文件，选择“自动授权”或“完整授权”，输入 `/undo`。预览写着“关闭后选择是否批准”，编辑器提示 Esc 可取消。只按一次 Esc，显示恢复成功，磁盘上的新文件消失。手动模式还有下一次审批。

**为什么要处理**　用户只是想退出预览，工作目录却发生了实际变化。只要取消可能删除文件，就应优先修复。

**原因分析**　预览调用没有保留取消结果，关闭后直接进入恢复流程。自动模式可能放行低风险恢复，完整授权会直接放行。实测确认了文件变更，尚未验证能否找回全部内容。

**建议方案**　取消必须在进入恢复前终止。显示具体文件、将删除还是覆盖，单独确认本次恢复。

**验收方法**　新建与覆盖两种文件 × 三种授权都按 Esc，文件内容、文件是否存在、撤销记录完全不变。确认一次只撤一次。

**代码位置**　[`packages/workflow-agent/src/tui/commands.ts` 第 119–120 行](../packages/workflow-agent/src/tui/commands.ts#L119-L120)、[第 148–155 行](../packages/workflow-agent/src/tui/commands.ts#L148-L155) · [`packages/workflow-agent/src/policy/policy.ts` 第 170–178 行](../packages/workflow-agent/src/policy/policy.ts#L170-L178) · [`packages/workflow-agent/src/changes/undo.ts`](../packages/workflow-agent/src/changes/undo.ts)

[返回问题索引](#index)

<a id="issue-02"></a>

### 02 · GUI · 接管标签页会用旧稿覆盖已经保存的新稿

P0 · 会话与草稿 · Edge 实测

**使用场景与问题**　B 是只读页，在 B 输入“B 旧稿”。在 A 写入“A 新稿”，等显示已保存。B 点接管控制，不做任何其他编辑。两页显示的内容都变成“B 旧稿”，刷新仍如此。只读页会将未保存内容暂存在当前标签页中，刷新可能保留，关闭后无法依赖该缓存找回。

**为什么要处理**　“已保存”是用户放心切页的依据。接管控制权就能覆盖新稿，长需求和未提交的调查记录都可能需要重写。

**原因分析**　只读页允许编辑，接管时自动保存。它拿到了服务端的新版本号，却保留旧正文，版本检查无法识别这份草稿基于旧内容。已验证新稿从正常入口消失。

**建议方案**　把编辑起点和内容一起保存。接管时先比对最新版本，有分歧就保留两份，提供比较、另存、采用其中一版。只读页默认不接受正式草稿。失去控制权之前已在编辑的内容，保留为独立副本，禁止接管后自动覆盖。

**验收方法**　双页交错输入、断线、接管、刷新，任何一步都不能静默覆盖对方。接管本身不提交草稿。再测 A 正在输入时被 B 接管，A 能保住本地改动并看见冲突说明。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 443–470 行](../packages/workflow-web/src/main.ts#L443-L470)、[第 714–785 行](../packages/workflow-web/src/main.ts#L714-L785)、[第 1502 行](../packages/workflow-web/src/main.ts#L1502) · [`packages/workflow-web/src/state.ts` 第 202–203 行](../packages/workflow-web/src/state.ts#L202-L203)、[第 428 行](../packages/workflow-web/src/state.ts#L428) · [`packages/workflow-agent/src/project/ui-state.ts` 第 47–58 行](../packages/workflow-agent/src/project/ui-state.ts#L47-L58) · [`packages/workflow-web/src/main.ts` 第 735–785 行](../packages/workflow-web/src/main.ts#L735-L785)

[返回问题索引](#index)

## P1 · 优先修复或验证影响任务结果和用户判断的问题

<a id="issue-03"></a>

### 03 · TUI · 小终端里看不到要改哪个文件，回车却直接同意

P1 · 执行与审批 · 终端实测

**使用场景与问题**　手动批准创建 100 行文件。80×24 看不见动作和目标，60×14 主要剩选项。默认第一项是允许，按回车实际写入了 500 字节。读到详情末尾仍看不到第 100 行标记。

**为什么要处理**　用户无法判断本次授权会改什么。按习惯回车查看详情就可能批准写入。

**原因分析**　多行预览放在选择器标题里，空间不够时上方信息被裁掉。只读详情本身还有长度上限。审批弹窗存在时顶部仍说 Esc 停止，实测它只拒绝此次操作，模型继续请求。

**建议方案**　固定显示动作、目标和影响范围。空间不足先查看，允许必须主动选择。长差异提供可翻页的完整内容，标出未展示范围，区分拒绝操作与停止任务。

**验收方法**　在 60×14、80×24 和宽屏各做一次长路径、新建、覆盖和替换。首次回车不能盲批，首行与末行均可核对。

**代码位置**　[`packages/workflow-agent/src/tui/operation-preview.ts` 第 9–16 行](../packages/workflow-agent/src/tui/operation-preview.ts#L9-L16)、[第 55–78 行](../packages/workflow-agent/src/tui/operation-preview.ts#L55-L78) · [`packages/workflow-agent/src/tui/extension.ts` 第 113–121 行](../packages/workflow-agent/src/tui/extension.ts#L113-L121) · [`packages/tui/src/prompt/composer.ts` 第 428–439 行](../packages/tui/src/prompt/composer.ts#L428-L439) · [`packages/workflow-agent/src/tui/ink-shell.ts` 第 32–40 行](../packages/workflow-agent/src/tui/ink-shell.ts#L32-L40)

[返回问题索引](#index)

<a id="issue-04"></a>

### 04 · GUI · 停止之后，旧任务会在新指令之后再跑

P1 · 执行与审批 · Edge 实测

**使用场景与问题**　发送 A，运行中排队 B，停止 A。B 留在“待发送”，没有立即执行。随后另发 C。浏览器和本机模拟模型的实际顺序都是 A、C、B。

**为什么要处理**　用户已叫停并下达新要求，先前排队的指令仍可能在之后改文件，让新要求失效。

**原因分析**　停止中止当前回答，但未明确剩余队列的处置。B 仍可单独撤回。若 B 是写文件、C 是变更需求，旧意图可能在最新决定之后执行。运行中追加的引导另有风险，服务测试中停止后进入历史，本轮未送达，下一轮成为上下文。

**建议方案**　停止后将后续指令标成“已暂停，待你决定”，提供继续、转草稿和清空。区分已接收、已交给模型、未送达。后台进程单独列出。

**验收方法**　用 A、B、C 重放并核对模型请求。未明确恢复时 B 不执行，取消的引导不能显示成已执行。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 1484–1520 行](../packages/workflow-web/src/main.ts#L1484-L1520)、[第 4154–4165 行](../packages/workflow-web/src/main.ts#L4154-L4165) · [`packages/workflow-agent/src/gui/worker.ts` 第 536–559 行](../packages/workflow-agent/src/gui/worker.ts#L536-L559) · [`packages/workflow-agent/src/control/actions.ts` 第 91–115 行](../packages/workflow-agent/src/control/actions.ts#L91-L115) · [`packages/coding-agent/src/session/agent-session.ts` 第 8622–8638 行](../packages/coding-agent/src/session/agent-session.ts#L8622-L8638)

[返回问题索引](#index)

<a id="issue-05"></a>

### 05 · GUI · 在 A 填的任务草稿，可以直接保存到 B 项目

P1 · 会话与草稿 · Edge 实测

**使用场景与问题**　工作区 A 新任务填写标题和验收条件，不保存就关面板。切到项目 B（project2）后打开任务面板，表单仍为 A 的内容。点击保存，项目 B 从 0 项变成 1 项，出现 T1。

**为什么要处理**　多项目并行时极易把需求、验收标准甚至内部资料保存到另一个项目，事后很难发现。

**原因分析**　项目变化时清了选中项和会话表单，遗漏任务表单。保存时使用当前项目编号。这次需要用户点保存，没有自动写入。

**建议方案**　任务表单按项目隔离，切换前保留或明确丢弃。提交时校验原项目与目标项目一致。

**验收方法**　A→B→A，B 不显示 A 的表单且不能提交它，返回 A 能继续编辑。新建、编辑、验收和等待原因都要测。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 395–420 行](../packages/workflow-web/src/main.ts#L395-L420)、[第 2088 行](../packages/workflow-web/src/main.ts#L2088)、[第 2556–2559 行](../packages/workflow-web/src/main.ts#L2556-L2559)、[第 2596–2629 行](../packages/workflow-web/src/main.ts#L2596-L2629) · [`packages/workflow-web/src/state.ts` 第 411–413 行](../packages/workflow-web/src/state.ts#L411-L413)

[返回问题索引](#index)

<a id="issue-06"></a>

### 06 · GUI · “记录请求轨迹”看似关闭，实际上仍在记录

P1 · 隐私与设置 · Edge 实测

**使用场景与问题**　设置里打开轨迹，等页面更新，复选框回到未勾选。发一轮对话，轨迹列表出现 1 条记录。刷新整个页面后开关才显示已勾选。终端开启前会解释可能保存提示词和代码，浏览器开关旁缺少同等说明。

**为什么要处理**　用户会依据开关决定能否输入敏感内容。显示关闭却继续记日志，会让用户误判本机保留了哪些信息。

**原因分析**　轨迹会在本机保存请求内容，可能包含提示词、代码和工具结果。服务端更新后只通知了运行、资源和会话的变化，页面只在读取全部状态时更新这个开关。未发现外传证据。

**建议方案**　显示保存中并等待真实回执，所有页面同步持久状态。开启前提示记录范围和保留策略，常驻录制标识，提供停止和清除入口。

**验收方法**　开和关分别发带标记的测试消息。界面、重连后状态和实际新增记录必须一致，关闭后不新增。

**代码位置**　[`packages/workflow-agent/src/gui/worker.ts` 第 619–622 行](../packages/workflow-agent/src/gui/worker.ts#L619-L622)、[第 1342–1350 行](../packages/workflow-agent/src/gui/worker.ts#L1342-L1350) · [`packages/workflow-web/src/state.ts` 第 100 行](../packages/workflow-web/src/state.ts#L100)、[第 139–142 行](../packages/workflow-web/src/state.ts#L139-L142) · [`packages/workflow-web/src/main.ts` 第 2394 行](../packages/workflow-web/src/main.ts#L2394)、[第 3846–3855 行](../packages/workflow-web/src/main.ts#L3846-L3855) · [`packages/workflow-agent/src/tui/trace.ts` 第 9 行](../packages/workflow-agent/src/tui/trace.ts#L9) · [`packages/workflow-agent/src/tui/trace.ts` 第 8–9 行](../packages/workflow-agent/src/tui/trace.ts#L8-L9) · [`packages/workflow-web/src/main.ts` 第 2392–2396 行](../packages/workflow-web/src/main.ts#L2392-L2396)

[返回问题索引](#index)

<a id="issue-07"></a>

### 07 · GUI · 切到新会话，轨迹详情仍显示旧会话正文

P1 · 隐私与设置 · Edge 实测

**使用场景与问题**　A 打开一条请求详情。新建 B 再开轨迹，仍显示 A 的一条记录及 16,484 个字符的详情。刷新列表后条目归零，旧详情还在。

**为什么要处理**　用户分享屏幕或排查新会话时，可能暴露上个会话的正文，或拿错请求分析故障。

**原因分析**　面板声称仅显示本会话。变更项目会清缓存，同项目换会话不会清。刷新只更新列表。详情另按 20,000 字符截取，没有单独说明这层裁剪。

**建议方案**　按项目、预设、会话和当前运行实例隔离详情、比较与请求结果。切换即清空，旧请求迟到也不能重填。

**验收方法**　A/B 使用不同标记。切换、刷新、重连后 B 没有 A 的文字、勾选或比较结果，长详情显示截取提示。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 387–411 行](../packages/workflow-web/src/main.ts#L387-L411)、[第 1218 行](../packages/workflow-web/src/main.ts#L1218)、[第 2419–2427 行](../packages/workflow-web/src/main.ts#L2419-L2427)、[第 2982–3016 行](../packages/workflow-web/src/main.ts#L2982-L3016)

[返回问题索引](#index)

<a id="issue-08"></a>

### 08 · TUI · 从命令行恢复后像新对话，模型却带着旧记录

P1 · 会话与草稿 · 终端实测

**使用场景与问题**　保存有显著标记的对话，`/quit` 后用 `--resume` 重开。首屏仍提示“从一个任务开始”，找不到旧标记。下一次本机模型请求中能看到旧记录。命名预设 F2 回切也出现。

**为什么要处理**　以为空白的会话仍带着旧要求，用户无法判断新任务会继承哪些决定，也不知道是否该另开会话。

**原因分析**　产品初始化没有走原入口的首屏历史渲染。普通进程内恢复能显示，不能用进程内测试代表重启。用户可能把旧上下文当作空白会话。

**建议方案**　恢复首屏直接显示最后几轮、原任务、预设、工作目录和当前权限。无法渲染时标出已载入历史，给查看和另开入口。

**验收方法**　分别验证冷启动、进程内切换与预设交接。屏幕上的最后一轮和会话编号要与实际模型请求相符。

**代码位置**　[`packages/workflow-agent/src/cli.ts` 第 275–339 行](../packages/workflow-agent/src/cli.ts#L275-L339) · [`packages/coding-agent/src/main.ts` 第 702–708 行](../packages/coding-agent/src/main.ts#L702-L708) · [`packages/workflow-agent/src/tui/ink-shell.ts` 第 51–62 行](../packages/workflow-agent/src/tui/ink-shell.ts#L51-L62)

[返回问题索引](#index)

<a id="issue-09"></a>

### 09 · TUI · 命名预设用 F2 往返，未发送草稿消失

P1 · 会话与草稿 · 终端实测

**使用场景与问题**　以 `--preset bare` 启动，在已有问答的 A 输入未发草稿，F2 新建 B，再 F2 返回 A。文字消失。原配置入口用同样步骤能恢复。

**为什么要处理**　切换会话往往是为了查资料。用户回来后失去未发送的工作，尤其影响长提示和多行代码。

**原因分析**　F2 文案说保存草稿。同一命名预设的恢复仍会换进程，草稿只存在旧进程内。附件也存放在同一结构，未单独验证附件丢失。

**建议方案**　同预设优先在同一进程切换，或安全交接草稿。做不到时切换前说明并提供返回、复制和暂存。

**验收方法**　原配置及命名预设各跑 A→B→A，校验多行字、粘贴块、图片、光标及取消切换。

**代码位置**　[`packages/workflow-agent/src/tui/ink-shell.ts` 第 169–179 行](../packages/workflow-agent/src/tui/ink-shell.ts#L169-L179) · [`packages/workflow-agent/src/tui/resume.ts` 第 70–75 行](../packages/workflow-agent/src/tui/resume.ts#L70-L75) · [`packages/workflow-agent/src/tui/session-drafts.ts` 第 12–45 行](../packages/workflow-agent/src/tui/session-drafts.ts#L12-L45) · [`packages/workflow-agent/src/cli.ts` 第 284–296 行](../packages/workflow-agent/src/cli.ts#L284-L296)

[返回问题索引](#index)

<a id="issue-10"></a>

### 10 · GUI · “永久删除”后，侧聊和未发草稿仍留在本机

P1 · 隐私与设置 · 服务实测

**使用场景与问题**　给 A 保存未发草稿，发送主消息和聊天窗消息。新建 B，永久删除 A。A 从列表消失，但工作台重新获取全部状态时仍能收到 A 的草稿，`sidechats.json` 中仍有侧聊原文，会话状态目录也保留。

**为什么要处理**　用户会按“永久删除”的承诺判断共用电脑上还剩什么。只从列表消失，无法满足清理内容的需求。

**原因分析**　确认框写“聊天和附件”。删除只覆盖主记录及相应附件等，工作台草稿、聊天窗和独立状态不属于同一删除操作。状态目录存在不代表每个数据库都有正文。

**建议方案**　确认前列出删除和保留范围。删除普通聊天和草稿要覆盖所有副本及后续快照。恢复备份与任务证据独立说明，避免误删。

**验收方法**　删除后重启并查列表、搜索、快照、侧聊和文件。保留例外需要明确说明，其他会话和任务引用不受损。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 1560–1564 行](../packages/workflow-web/src/main.ts#L1560-L1564)、[第 1597–1608 行](../packages/workflow-web/src/main.ts#L1597-L1608) · [`packages/workflow-agent/src/gui/worker.ts` 第 178–183 行](../packages/workflow-agent/src/gui/worker.ts#L178-L183)、[第 897–924 行](../packages/workflow-agent/src/gui/worker.ts#L897-L924) · [`packages/workflow-agent/src/gui/sidechat.ts` 第 229–235 行](../packages/workflow-agent/src/gui/sidechat.ts#L229-L235) · [`packages/coding-agent/src/session/session-storage.ts` 第 1323–1359 行](../packages/coding-agent/src/session/session-storage.ts#L1323-L1359)

[返回问题索引](#index)

<a id="issue-11"></a>

### 11 · GUI · 聊天窗显示的上下文和模型实际记得的内容不同

P1 · 会话与草稿 · 服务实测

**使用场景与问题**　同一分组连续提问，第二次模型能看到第一问。切换会话再回来，前端仍有旧谈话，服务发出的第三次请求仅有新问。只刷新网页时，反过来可能屏幕空白而服务仍记得前文。

**为什么要处理**　用户说“按刚才的第二种方案做”时，屏幕上的第二种方案可能根本没发给模型。相反，屏幕空白也未必代表上下文已清空。

**原因分析**　界面缓存按会话和分组区分，服务还按运行实例区分。重新打开只同步派单及风格，普通聊天历史没有对齐。服务能从磁盘列出侧聊记录，页面缺少按分组找回普通对话的入口。保存过记录不能保证续聊时一定带入。

**建议方案**　明确哪些消息将用于续聊。需要隔离时，旧记录单独显示为历史，并提示上下文已重置。提供分组列表及新开分组入口。允许查看本地历史，显式选择是否带入下一次提问。

**验收方法**　同分组连问、刷新、切回、重启四种情况下，逐一比对可见上下文与模拟模型实际收到的历史。找回旧组后验证只包含该组内容，已删除会话不能被重新带回。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 3018–3031 行](../packages/workflow-web/src/main.ts#L3018-L3031)、[第 3079–3104 行](../packages/workflow-web/src/main.ts#L3079-L3104)、[第 3147–3151 行](../packages/workflow-web/src/main.ts#L3147-L3151) · [`packages/workflow-agent/src/gui/sidechat.ts` 第 106–119 行](../packages/workflow-agent/src/gui/sidechat.ts#L106-L119)、[第 209–235 行](../packages/workflow-agent/src/gui/sidechat.ts#L209-L235) · [`packages/workflow-agent/src/gui/controller.ts` 第 347–352 行](../packages/workflow-agent/src/gui/controller.ts#L347-L352) · [`packages/workflow-agent/src/gui/sidechat.ts` 第 130–164 行](../packages/workflow-agent/src/gui/sidechat.ts#L130-L164)

[返回问题索引](#index)

<a id="issue-12"></a>

### 12 · GUI · 只读页能点审批却没有回应，也无法正常查阅历史

P1 · 执行与审批 · Edge 实测

**使用场景与问题**　手动审批时开第二页。顶栏虽写只读，“仅本次”和“拒绝”仍像普通按钮。点拒绝后仍等待，没有提示。单独测试页面时，确认工作台没有发出任何拒绝请求。另据第二份审查，只读页点击其他会话标题没有响应，搜索、历史和文件阅读也受到限制。

**为什么要处理**　在另一页急着拒绝操作时，用户可能误以为已经处理，真正控制任务的页面却仍在等答复。只想核对历史的用户也被迫争夺控制权。

**原因分析**　发送前检查控制权，按钮渲染没有同样检查。没有绕过授权，但用户可能把无响应当成已经拒绝。服务端连读取会话列表的请求也会拒绝，已有测试明确覆盖此约束。只修改页面按钮无法开放阅读。

**建议方案**　禁用只读页全部审批和问答操作，在卡片上显示接管入口。接管后重新核对请求，反馈拒绝或批准是否已生效。若产品允许只读查阅，服务端应逐项开放当前项目内的历史、搜索和文件预览，保留范围检查。打开外部编辑器、修改设置和审批仍要求接管。若只允许旁观当前会话，就隐藏其他入口并解释原因。

**验收方法**　两个页签交替接管，旧页面不可假提交，过期待办明确失效，审批只处理一次。检查只读查询范围、断线、接管和已过期的审批。能读到什么应与页面说明一致，禁止的操作应说明如何获得控制权。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 510–514 行](../packages/workflow-web/src/main.ts#L510-L514)、[第 840–846 行](../packages/workflow-web/src/main.ts#L840-L846)、[第 1447 行](../packages/workflow-web/src/main.ts#L1447)、[第 2721–2756 行](../packages/workflow-web/src/main.ts#L2721-L2756)、[第 4167–4193 行](../packages/workflow-web/src/main.ts#L4167-L4193) · [`packages/workflow-web/src/main.ts` 第 3271–3282 行](../packages/workflow-web/src/main.ts#L3271-L3282) · [`packages/workflow-agent/src/gui/server.ts` 第 412–439 行](../packages/workflow-agent/src/gui/server.ts#L412-L439) · [`packages/workflow-agent/test/gui-server.test.ts` 第 481–505 行](../packages/workflow-agent/test/gui-server.test.ts#L481-L505)

[返回问题索引](#index)

<a id="issue-13"></a>

### 13 · TUI · 回复小写 c 会悄悄变成继续上一个任务

P1 · 输入与引导 · 终端实测

**使用场景与问题**　模型在普通对话给出 A/B/C 方案，单独输入小写 c。看不到这条用户消息，模型收到一条隐藏的继续指令。单独的英文句点也走该路径。

**为什么要处理**　一个选项字母就能改变任务方向，用户还看不到实际发给模型的指令，难以及时纠正。

**原因分析**　底层输入组件在产品命令解析之前拦截。特定目标访谈对 c 有例外，普通问答没有。用户的选择可能被理解为继续旧计划。

**建议方案**　把继续动作改成明确命令或快捷键。至少限定在刚中断且无待答问题时，并在对话里显示发生了什么。

**验收方法**　普通问答分别提交 c、C、句点。界面回显和模型输入都应与用户意图一致，真正的继续动作另测。

**代码位置**　[`packages/coding-agent/src/modes/controllers/input-controller.ts` 第 974–990 行](../packages/coding-agent/src/modes/controllers/input-controller.ts#L974-L990) · [`packages/workflow-agent/src/tui/input-loop.ts` 第 13–18 行](../packages/workflow-agent/src/tui/input-loop.ts#L13-L18)

[返回问题索引](#index)

<a id="issue-14"></a>

### 14 · GUI · 超过 8,000 字符的消息，历史也无法连续读完

P1 · 交付与验收 · Edge 实测

**使用场景与问题**　发送含 8,200 字符主体、末尾有关键约束的输入。模型收到末尾，聊天与历史都只返回 8,000 字符加截断提示。另测单块 8,204 字符的助手回复，末尾同样不可直接翻到。

**为什么要处理**　最容易被截掉的是结论、限制条件和代码末尾。用户即使知道内容被截断，也没有可靠办法从同一条消息取回全文。

**原因分析**　按消息分页不能续读单条消息的后半段。搜索已知关键词只能定位局部。长代码的复制按钮可能复制不完整内容，用户无法靠它核对报告结论。

**建议方案**　首屏仍可限长，按消息提供加载余下内容、全文复制和导出。片段复制应明示范围。

**验收方法**　对 7,999、8,000、8,001 和更长的输入、代码块与报告校验末行和复制内容，刷新及搜索后保持一致。

**代码位置**　[`packages/workflow-agent/src/gui/projection.ts` 第 13 行](../packages/workflow-agent/src/gui/projection.ts#L13)、[第 56–58 行](../packages/workflow-agent/src/gui/projection.ts#L56-L58)、[第 165–175 行](../packages/workflow-agent/src/gui/projection.ts#L165-L175) · [`packages/workflow-agent/src/gui/history.ts` 第 244–265 行](../packages/workflow-agent/src/gui/history.ts#L244-L265) · [`packages/workflow-web/src/main.ts` 第 2643–2648 行](../packages/workflow-web/src/main.ts#L2643-L2648)、[第 4300–4323 行](../packages/workflow-web/src/main.ts#L4300-L4323) · [`packages/workflow-ui-protocol/src/validation.ts` 第 20 行](../packages/workflow-ui-protocol/src/validation.ts#L20)、[第 350–353 行](../packages/workflow-ui-protocol/src/validation.ts#L350-L353)

[返回问题索引](#index)

<a id="issue-15"></a>

### 15 · GUI · 验收条件可以事后改写，任务仍显示已完成

P1 · 交付与验收 · 逻辑实测

**使用场景与问题**　使用“macOS 成功”作为验收条件，保存依据并完成。再将条件改为“Linux 成功”。状态仍是已完成，依据仍是 macOS，完成数不变。

**为什么要处理**　完成状态可能被理解为新条件已经验证，导致团队跳过必要测试，或用无关依据交付。

**原因分析**　完成态仍可编辑条件，更新逻辑未绑定被验收版本。界面也没有重新打开完成任务的入口。人工签字的意义被削弱。任务卡仅取最后一条依据，完成后不能直接再次验收。没有证据表明当前页面已允许用户多次验收却丢失了早期记录。

**建议方案**　保留验收时的条件和依据。修改影响验收的字段时明确重新打开或保存新版本，允许退回，区分普通改名。历史验收按版本列出时间、条件、结论和证据。重新打开时保留上版签字。

**验收方法**　修改条件后必须重新验收或仍能看到签字所对应的旧版本。关联原消息，验收时间、依据和计数一致。完成、重新打开、修改、再验收后，两次依据分别可查。

**代码位置**　[`packages/workflow-agent/src/project/store.ts` 第 137–149 行](../packages/workflow-agent/src/project/store.ts#L137-L149)、[第 232–241 行](../packages/workflow-agent/src/project/store.ts#L232-L241) · [`packages/workflow-web/src/main.ts` 第 2495–2535 行](../packages/workflow-web/src/main.ts#L2495-L2535)、[第 2603–2629 行](../packages/workflow-web/src/main.ts#L2603-L2629) · [`packages/workflow-web/src/main.ts` 第 2496–2534 行](../packages/workflow-web/src/main.ts#L2496-L2534)

[返回问题索引](#index)

<a id="issue-16"></a>

### 16 · GUI · 中文还在选字时切换会话，可能把输入存到另一会话

P1 · 会话与草稿 · 模拟事件

**使用场景与问题**　在 A 的文本框开始中文输入，模拟另一页切到 B，再结束 A 的选字并接管。页面测试捕获的保存命令把 A 的文字送到了 B 的草稿保存位置。

**为什么要处理**　如果事件顺序在真实输入法中出现，尚未确认的文字就可能进入另一个会话。涉及跨会话内容，应优先做真机复核。

**原因分析**　应用推迟了界面重绘，却提前更新了当前会话。输入结束仍从旧文本框取值。这里验证了事件次序，没有用真人中文输入法复现。

**建议方案**　输入开始时固定草稿归属，结束时若已换会话则存回原位置，并提示用户。

**验收方法**　两页配合拼音输入法、人为迟到的切换消息和断线重连，B 中不能出现 A 的输入。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 443–454 行](../packages/workflow-web/src/main.ts#L443-L454)、[第 714–727 行](../packages/workflow-web/src/main.ts#L714-L727)、[第 1063–1070 行](../packages/workflow-web/src/main.ts#L1063-L1070)、[第 4130–4147 行](../packages/workflow-web/src/main.ts#L4130-L4147)

[返回问题索引](#index)

<a id="issue-17"></a>

### 17 · TUI · 技能名写错，整段需求随错误提示一起消失

P1 · 输入与引导 · 终端实测

**使用场景与问题**　用未注册的 `$SKILL_BAD` 开头，后面粘贴一大段需求。提示技能未找到，编辑器已清空，按 ↑ 取到的是更早的成功输入。以 `$HOME` 加空格开头也可能被当作技能。

**为什么要处理**　一个技能名的拼写错误就让整段需求需要重写，输入越长，重试代价越高。

**原因分析**　输入被判定为已处理，原稿没有还给编辑器。与正文中出现美元符号、使用花括号的环境变量是不同路径。

**建议方案**　失败后恢复原文及附件，选中无效名称，允许重新选技能或按普通文字发送。

**验收方法**　拼写错误、未启用、取消临时授权与普通变量分别测，未被接收的输入仍可修改。

**代码位置**　[`packages/workflow-agent/src/control/input.ts` 第 104–123 行](../packages/workflow-agent/src/control/input.ts#L104-L123) · [`packages/workflow-agent/src/tui/extension.ts` 第 191–194 行](../packages/workflow-agent/src/tui/extension.ts#L191-L194) · [`packages/coding-agent/src/modes/controllers/input-controller.ts` 第 1000–1008 行](../packages/coding-agent/src/modes/controllers/input-controller.ts#L1000-L1008)

[返回问题索引](#index)

<a id="issue-18"></a>

### 18 · GUI · 文件点了刷新，右侧仍是修改前的旧正文

P1 · 交付与验收 · Edge 实测

**使用场景与问题**　打开 `foo.md` 预览，再将磁盘内容改为“这是新版本”。点击文件面板的刷新，仍显示“修改第 0 行”。重新点文件才见新内容。

**为什么要处理**　用户通常在文件面板验收刚完成的修改。旧内容可能导致重复执行，或让用户误以为错误仍未修复。

**原因分析**　刷新只更新目录，预览一直保留。用户在核验 Agent 修改时可能据此误判任务失败或成功。

**建议方案**　刷新时同时刷新当前预览，文件被移除或换目录时清空或标明旧版本。把预览时间和本轮差异分开。

**验收方法**　外部改写、删除、同名重建后点刷新，预览必须反映新内容或明确失效。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 1336–1351 行](../packages/workflow-web/src/main.ts#L1336-L1351)、[第 4208–4217 行](../packages/workflow-web/src/main.ts#L4208-L4217) · [`packages/workflow-web/src/workspace-files.ts` 第 40–58 行](../packages/workflow-web/src/workspace-files.ts#L40-L58)

[返回问题索引](#index)

<a id="issue-24"></a>

### 24 · GUI · 选择完全访问后才说明会关闭命令隔离

P1 · 隐私与设置 · 代码路径

**使用场景与问题**　顶栏三个授权档位使用同一个下拉框。切到完全访问立即发送切换，成功后才展示 6 秒提醒。切换还会断开外部工具连接。

**为什么要处理**　一次普通下拉选择就会扩大操作范围。事后短暂提醒无法帮助用户在决定前权衡风险。

**原因分析**　用户作决定前没有看到工作区外读写、网络、命令隔离的差别。终端选单已把部分影响放在选择前。这里检查了实现，未对真实环境提权。

**建议方案**　首次提升到完全访问前明确影响、目标目录和有效期，允许取消。生效后持续显示醒目的授权标识，降级无需重复确认。统一两端授权名称，顶栏与 `/permissions full` 走同一确认流程。确认前说明正在使用的外部工具连接会断开，无需例行输入确认词。

**验收方法**　鼠标、键盘与命令三条入口都能先知情后生效。取消无状态变化，切回后显示实际权限。切换被阻止时保持原权限显示。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 541–545 行](../packages/workflow-web/src/main.ts#L541-L545)、[第 1450–1455 行](../packages/workflow-web/src/main.ts#L1450-L1455)、[第 1898 行](../packages/workflow-web/src/main.ts#L1898)、[第 4042–4046 行](../packages/workflow-web/src/main.ts#L4042-L4046) · [`packages/workflow-agent/src/control/permissions.ts` 第 12–38 行](../packages/workflow-agent/src/control/permissions.ts#L12-L38) · [`packages/workflow-agent/src/tui/permissions.ts` 第 32–38 行](../packages/workflow-agent/src/tui/permissions.ts#L32-L38) · [`packages/workflow-web/src/main.ts` 第 1886–1900 行](../packages/workflow-web/src/main.ts#L1886-L1900) · [`packages/workflow-agent/src/control/permissions.ts` 第 11–38 行](../packages/workflow-agent/src/control/permissions.ts#L11-L38)

[返回问题索引](#index)

<a id="issue-27"></a>

### 27 · GUI · 模型请求失败或中断后缺少原地恢复动作

P1 · 执行与审批 · Edge 实测

**使用场景与问题**　本地模拟模型返回 401。界面显示“已连接”和“上次请求失败”，正文显示原始错误。输入 `/retry` 得到工作台没有该命令。用户需要自行判断是本地服务、模型授权还是连接配置问题。

**为什么要处理**　“已连接”与请求失败同时出现，用户很难判断该修账号、换模型还是重启。直接重试还可能重复已完成的操作。

**原因分析**　顶栏连接只指向本机工作台。设置可切模型，新增供应商要转到终端。已失败输入没有编辑重发或从失败点续接入口，出错前可能已有工具副作用。

**建议方案**　区分工作台连接和模型状态。按错误给出切换模型、检查连接、复制诊断或恢复输入。先展示已执行操作，避免盲目重跑。对用户手动停止和请求失败分别提供编辑重发、继续或放弃。已完成的操作和结果未知的操作分开展示，不自动重放。

**验收方法**　模拟凭据失效、限流、断流和写文件后中断。能恢复消息并知道哪些操作已完成，重复发送前提示。若请求尚未确认送达，先核对历史。用户取消重发时应保留可编辑原稿。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 1443–1446 行](../packages/workflow-web/src/main.ts#L1443-L1446)、[第 1766–1773 行](../packages/workflow-web/src/main.ts#L1766-L1773)、[第 2375–2383 行](../packages/workflow-web/src/main.ts#L2375-L2383) · [`packages/workflow-web/src/slash-commands.ts` 第 1–18 行](../packages/workflow-web/src/slash-commands.ts#L1-L18) · [`packages/workflow-agent/src/gui/projection.ts` 第 195–206 行](../packages/workflow-agent/src/gui/projection.ts#L195-L206) · [`packages/workflow-agent/src/tui/commands.ts` 第 53–60 行](../packages/workflow-agent/src/tui/commands.ts#L53-L60) · [`packages/workflow-agent/src/tui/commands.ts` 第 374–377 行](../packages/workflow-agent/src/tui/commands.ts#L374-L377)

[返回问题索引](#index)

<a id="issue-30"></a>

### 30 · 双端 · 工作台缺少整轮差异和撤销，终端恢复列表只显示编号

P1 · 交付与验收 · 能力缺口

**使用场景与问题**　同一文件一轮改两次，汇总只展示“最近一次差异”。工具逐条记录仍可展开。命令修改的文件不一定出现在该卡片，工作台缺少整轮核对与撤销入口。终端菜单“文件修改与恢复”按修改编号列出候选，选中后才进入预览。

**为什么要处理**　用户要决定能否接受一轮修改，需要从起点看到最终变化。只看最后一次修改容易漏掉此前改动。

**原因分析**　已有测试明确保留最后一次差异。终端有 `/diff` 和有限范围的 `/undo`，但直接文本恢复不能回滚命令造成的其他影响、版本管理操作及外部服务上的变更。这是交付流程缺口。文件恢复依赖关联会话的修改记录，新开一个终端不能保证找到对应修改。

**建议方案**　给出按文件的起点到终点差异，并区分已记录、命令可能影响和未核实。先完成 [01](#issue-01) 的保护，再按文件、时间和所属轮次展示候选，预览标明删除或覆盖。先支持恢复单文件，再允许整轮确认。原文件已有额外修改时停止并提示冲突。

**验收方法**　同一文件先创建后修改、已有文件修改两次、另有命令写入三种情况，都能说明覆盖范围。遇到人工修改时拒绝覆盖。另测按 Esc、部分恢复失败和恢复后再次查看。逐文件显示已恢复、冲突、未处理，不把部分成功显示成全部完成。

**代码位置**　[`packages/workflow-web/src/transcript-tools.ts` 第 146–168 行](../packages/workflow-web/src/transcript-tools.ts#L146-L168)、[第 205–225 行](../packages/workflow-web/src/transcript-tools.ts#L205-L225) · [`packages/workflow-web/test/turn-changes.test.ts` 第 14–44 行](../packages/workflow-web/test/turn-changes.test.ts#L14-L44) · [`packages/workflow-agent/src/gui/projection.ts` 第 224–238 行](../packages/workflow-agent/src/gui/projection.ts#L224-L238) · [`packages/workflow-agent/src/tui/commands.ts` 第 53–58 行](../packages/workflow-agent/src/tui/commands.ts#L53-L58) · [`packages/workflow-agent/README.md` 第 207–213 行](../packages/workflow-agent/README.md#L207-L213) · [`packages/workflow-agent/src/tui/extension.ts` 第 313–332 行](../packages/workflow-agent/src/tui/extension.ts#L313-L332) · [`packages/workflow-agent/src/tui/commands.ts` 第 134–169 行](../packages/workflow-agent/src/tui/commands.ts#L134-L169)

[返回问题索引](#index)

<a id="issue-35"></a>

### 35 · GUI · 工作台无法直接附图、引用文件或回看历史图片

P1 · 输入与引导 · 能力缺口

**使用场景与问题**　希望用截图说明布局或引用某个文件时，主输入框是纯文本，文件预览提供编辑器打开，没有插入当前任务的操作。界面与服务之间主要传递文本。历史消息里的图片块会转为“[图片]”，Markdown 图片只显示替代文字。

**为什么要处理**　手抄路径和转述截图会遗漏报错位置、布局及上下文，用户也难判断模型实际看到了哪些材料。

**原因分析**　终端编辑器有图片草稿结构。GUI 用户需手抄路径或描述截图。模型是否支持图片以及实际发送范围还需要分开确认。

**建议方案**　先做“插入文件引用”和选区引用，显示相对路径、大小与将发送的内容。模型支持图片时提供粘贴、拖放、选择、移除和预览。历史消息通过受控的本地引用查看缩略图和原图，缺失时解释原因，不自动加载外部图片地址。

**验收方法**　有图片能力和无图片能力的模型分别验证，粘贴不能静默消失，引用不能隐式传输未选择的其他文件。从终端带图发送后在浏览器回看，再删除关联会话，确认其他项目无法读到该图。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 1499–1522 行](../packages/workflow-web/src/main.ts#L1499-L1522)、[第 4050–4148 行](../packages/workflow-web/src/main.ts#L4050-L4148) · [`packages/workflow-web/src/workspace-files.ts` 第 46–55 行](../packages/workflow-web/src/workspace-files.ts#L46-L55) · [`packages/workflow-ui-protocol/src/protocol.ts` 第 474–489 行](../packages/workflow-ui-protocol/src/protocol.ts#L474-L489) · [`packages/workflow-agent/src/tui/session-drafts.ts` 第 5–12 行](../packages/workflow-agent/src/tui/session-drafts.ts#L5-L12) · [`packages/workflow-agent/src/gui/projection.ts` 第 47–54 行](../packages/workflow-agent/src/gui/projection.ts#L47-L54) · [`packages/workflow-web/src/markdown.ts` 第 26–28 行](../packages/workflow-web/src/markdown.ts#L26-L28)

[返回问题索引](#index)

<a id="issue-36"></a>

### 36 · GUI · 长任务缺少用量、上下文和持续目标的管理入口

P1 · 执行与审批 · 能力缺口

**使用场景与问题**　运行时有阶段与时间，终端另有 `/usage`、`/context`、`/compact` 和持续目标管理。GUI 的命令菜单和面板没有对应的完整操作路径，目标相关协议有部分控制能力。持续目标生效时，部分计划、运行模式和预设控件会被禁用，用户却看不到当前目标和解除限制的办法。

**为什么要处理**　长任务中只看经过时间，很难在费用增加或上下文耗尽前选择压缩、暂停或换会话。

**原因分析**　看得见耗时，仍难直接判断上下文是否将满、累计用量、是否需要压缩或换会话。轨迹详情不能替代成本和进度判断。协议和服务已支持读取、暂停、放弃目标，浏览器没有对应完整入口。创建、恢复目标仍需单独确认支持范围。

**建议方案**　提供轻量用量与上下文概览，分清估算、未知和真实用量。利用已有能力展示当前目标与预算，允许暂停或放弃目标，增加手动整理上下文的入口。禁用控件就近解释原因和解除步骤。

**验收方法**　用多轮长对话、无定价模型和中断任务验证，用户可以在不读请求正文的情况下决定继续、停止或另开。载入带目标的会话，核对暂停前后哪些控件恢复，重连后状态与服务一致。

**代码位置**　[`packages/workflow-web/src/slash-commands.ts` 第 1–18 行](../packages/workflow-web/src/slash-commands.ts#L1-L18) · [`packages/workflow-web/src/main.ts` 第 949–1026 行](../packages/workflow-web/src/main.ts#L949-L1026)、[第 1922–1970 行](../packages/workflow-web/src/main.ts#L1922-L1970) · [`packages/workflow-agent/src/gui/controller.ts` 第 316–326 行](../packages/workflow-agent/src/gui/controller.ts#L316-L326) · [`packages/workflow-agent/src/tui/commands.ts` 第 41–60 行](../packages/workflow-agent/src/tui/commands.ts#L41-L60)、[第 85–106 行](../packages/workflow-agent/src/tui/commands.ts#L85-L106) · [`packages/workflow-ui-protocol/src/protocol.ts` 第 486–488 行](../packages/workflow-ui-protocol/src/protocol.ts#L486-L488) · [`packages/workflow-agent/src/gui/worker.ts` 第 356–367 行](../packages/workflow-agent/src/gui/worker.ts#L356-L367) · [`packages/workflow-web/src/main.ts` 第 1449 行](../packages/workflow-web/src/main.ts#L1449) · [`packages/workflow-web/src/main.ts` 第 2384 行](../packages/workflow-web/src/main.ts#L2384) · [`packages/workflow-web/src/main.ts` 第 3347–3355 行](../packages/workflow-web/src/main.ts#L3347-L3355)

[返回问题索引](#index)

<a id="issue-38"></a>

### 38 · GUI · 命令审批没有解释转人工的原因，拒绝时也无法给出限制

P1 · 执行与审批 · 代码路径

**使用场景与问题**　自动审核要求用户确认一条命令。卡片给出操作类型、命令和部分参数，用户却不知道哪一步触发了审核，也无法同时告诉模型“别装全局依赖，改用项目已有依赖”。

**为什么要处理**　用户可能为了继续工作盲目同意，也可能反复拒绝同一个方案。命令运行目录和授权期限直接影响决策。

**原因分析**　审核层能提供风险和原因，工作台没有带到审批卡。命令本身在目标字段里，2,000 字符的限制针对参数摘要。写文件已有专用差异预览。审批答复只携带决定，普通命令卡的“本会话”也没有说明许可何时失效。

**建议方案**　先显示操作、目录、隔离和联网限制、授权有效期以及转人工原因，保留完整命令和可展开参数。无法预测的影响写明未知。提供“拒绝并说明”，将理由随拒绝结果返回，不把拒绝解释成继续执行或停止整项任务。

**验收方法**　分别触发手动审批、高风险转人工和审核超时，核对原因与实际策略。拒绝后没有执行该操作，模型收到一次对应理由。新消息到达后，许可显示和重新询问行为一致。

**代码位置**　[`packages/workflow-agent/src/policy/policy.ts` 第 170–222 行](../packages/workflow-agent/src/policy/policy.ts#L170-L222) · [`packages/workflow-agent/src/processes/supervisor.ts` 第 130–136 行](../packages/workflow-agent/src/processes/supervisor.ts#L130-L136) · [`packages/workflow-agent/src/gui/worker.ts` 第 1102–1147 行](../packages/workflow-agent/src/gui/worker.ts#L1102-L1147) · [`packages/workflow-ui-protocol/src/protocol.ts` 第 191–219 行](../packages/workflow-ui-protocol/src/protocol.ts#L191-L219) · [`packages/workflow-web/src/main.ts` 第 2721–2756 行](../packages/workflow-web/src/main.ts#L2721-L2756)

[返回问题索引](#index)

<a id="issue-39"></a>

### 39 · GUI · 整理上下文时缺少明确状态，忙碌期间按钮是否误启用待核实

P1 · 执行与审批 · 待验证

**使用场景与问题**　长对话触发自动压缩时，工作台没有单独的“整理上下文”阶段。另一份审查推测，整理或自动重试期间可能允许用户发消息或切换会话。尚未重现这条操作链。

**为什么要处理**　如果按钮提前恢复，用户会在仍需等待时继续操作，随后可能收到拒绝，或不清楚消息进入了哪一轮。

**原因分析**　工作台按聊天窗派单和流式响应判断忙碌，底层还把处理中的请求算入流式状态。页面已经优先显示自动重试，切换服务也会另查压缩和重试状态。演示模式关掉了这两项自动行为，无法用它证明界面误报空闲。

**建议方案**　先核实按钮与实际可执行操作的差别。把整理、重试倒计时和结束状态显示出来，区分可排队、可停止和暂不可切换。即使没有误报，也应解释整理期间的等待。

**验收方法**　在非演示环境用本机模拟服务触发压缩和延迟重试，记录状态、按钮、请求和服务回执。分别尝试发送、停止、切换。检查无重复执行、无未说明的拒绝，重连后能恢复真实状态。

**代码位置**　[`packages/workflow-agent/src/runtime/host.ts` 第 188–195 行](../packages/workflow-agent/src/runtime/host.ts#L188-L195) · [`packages/workflow-agent/src/gui/worker.ts` 第 301–303 行](../packages/workflow-agent/src/gui/worker.ts#L301-L303) · [`packages/workflow-agent/src/gui/runtime-activity.ts` 第 37–48 行](../packages/workflow-agent/src/gui/runtime-activity.ts#L37-L48) · [`packages/coding-agent/src/session/agent-session.ts` 第 6225–6227 行](../packages/coding-agent/src/session/agent-session.ts#L6225-L6227) · [`packages/workflow-web/src/main.ts` 第 964–966 行](../packages/workflow-web/src/main.ts#L964-L966) · [`packages/workflow-agent/src/runtime/sessions.ts` 第 69–84 行](../packages/workflow-agent/src/runtime/sessions.ts#L69-L84)

[返回问题索引](#index)

<a id="issue-40"></a>

### 40 · TUI · 打开长篇帮助先看到文末，阅读时还提示提交和外部编辑

P1 · 输入与引导 · 他方实测

**使用场景与问题**　另一份审查在 120×40 终端打开 `/help`，首屏从 `/retry` 开始，较早的登录和模型说明看不到。界面提示 Ctrl+G，按了没有反应。`/diff`、`/review`、`/usage` 和 `/context` 共用这条显示路径，未逐条实测长输出。

**为什么要处理**　第一次找登录方法的用户可能以为没有对应命令。核对差异时，首屏跳过开头也容易漏看范围说明。

**原因分析**　命令把只读内容填入编辑器，默认光标位置在结尾。外部编辑按键被禁用后，页脚仍回退显示默认快捷键。Ctrl+P 的文件差异入口已使用从顶部阅读的组件。

**建议方案**　统一使用已有只读文档组件，支持从顶部阅读、翻页、定位、复制和退出。对撤销预览保留独立的明确确认，关闭阅读界面时必须遵守 [01](#issue-01) 的取消约定。

**验收方法**　在 80×24、120×40 下打开各条命令的长结果。核对首行、末行、翻页和关闭操作。对比 Ctrl+P 与 `/diff`，两者都不显示不可用的编辑动作，退出后原草稿不变。

**代码位置**　[`packages/workflow-agent/src/tui/commands.ts` 第 119–120 行](../packages/workflow-agent/src/tui/commands.ts#L119-L120) · [`packages/workflow-agent/src/tui/commands.ts` 第 318–341 行](../packages/workflow-agent/src/tui/commands.ts#L318-L341) · [`packages/workflow-agent/src/tui/commands.ts` 第 386–392 行](../packages/workflow-agent/src/tui/commands.ts#L386-L392) · [`packages/workflow-agent/src/tui/ink-shell.ts` 第 197–209 行](../packages/workflow-agent/src/tui/ink-shell.ts#L197-L209) · [`packages/tui/src/components/editor.ts` 第 1096 行](../packages/tui/src/components/editor.ts#L1096) · [`packages/tui/src/overlays/hook-editor.ts` 第 167–172 行](../packages/tui/src/overlays/hook-editor.ts#L167-L172) · [`packages/workflow-agent/src/tui/options.ts` 第 11 行](../packages/workflow-agent/src/tui/options.ts#L11)

[返回问题索引](#index)

<a id="issue-42"></a>

### 42 · 双端 · 浏览器整理过的会话在终端仍按另一套规则显示

P1 · 会话与草稿 · 代码路径

**使用场景与问题**　在浏览器归档旧会话、置顶当前项目后，用 F2 或跨预设恢复历史。终端缺少相应标记和筛选。F2 只提供新建、切换，空白会话还可能显示英文占位文字，日期格式随系统区域变化。

**为什么要处理**　历史越多，越容易误选已经结束的工作。用户换界面后需要重新寻找上次整理好的内容。

**原因分析**　浏览器读取置顶和归档记录，终端两条列表路径没有同样读取。浏览器也有直接切换入口，位于会话的“⋯ → 继续会话”，点击标题默认先预览。入口难找和能力缺失应分开处理。

**建议方案**　统一归档、置顶、名称和空会话规则，归档项可主动查看。终端支持搜索、重命名和归档，浏览器把“继续”放到更容易发现的位置。保留运行中只预览的选择。永久删除先满足 [10](#issue-10) 的清理要求。

**验收方法**　建立同名、空白、置顶、归档和被占用的会话。两端重启后核对排序、标记和可见性。切换不会覆盖未保存草稿，遇到占用给出实际处理办法。

**代码位置**　[`packages/workflow-agent/src/runtime/sessions.ts` 第 108–125 行](../packages/workflow-agent/src/runtime/sessions.ts#L108-L125) · [`packages/workflow-agent/src/presets/history.ts` 第 24–33 行](../packages/workflow-agent/src/presets/history.ts#L24-L33) · [`packages/workflow-agent/src/gui/history.ts` 第 133–151 行](../packages/workflow-agent/src/gui/history.ts#L133-L151) · [`packages/workflow-agent/src/tui/ink-shell.ts` 第 169–179 行](../packages/workflow-agent/src/tui/ink-shell.ts#L169-L179) · [`packages/workflow-web/src/main.ts` 第 1566 行](../packages/workflow-web/src/main.ts#L1566) · [`packages/workflow-web/src/main.ts` 第 3528–3537 行](../packages/workflow-web/src/main.ts#L3528-L3537)

[返回问题索引](#index)

<a id="issue-44"></a>

### 44 · GUI · 工作台没有列出可撤销的临时外部工具授权

P1 · 隐私与设置 · 能力缺口

**使用场景与问题**　用户临时允许某个 MCP 工具（由外部程序提供的工具）后，回到设置想查明哪项授权仍有效并提前收回。工具和技能已有部分临时标记及撤销按钮，外部工具缺少对应入口。

**为什么要处理**　用户很难主动结束一次临时授权。断开服务连接、撤销工具访问资格和拒绝某次业务操作的效果也容易被混淆。

**原因分析**　资源汇总只生成普通工具和技能条目。协议接受 MCP 撤销类型，工作进程对应分支仍返回未接入。底层已有外部服务及各工具的临时状态。这个缺口不意味着具体调用绕过了审批。

**建议方案**　优先列出服务、具体工具、临时范围及到期条件，允许按工具撤销并根据服务回执更新各窗口。普通资源启用和导入单独见 [25](#issue-25)。

**验收方法**　用隔离的测试服务授权两项工具，仅撤销一项。再次请求时核对授权结果、服务连接与另一个工具状态。撤销失败时保留真实状态并说明下一步。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 2343–2357 行](../packages/workflow-web/src/main.ts#L2343-L2357) · [`packages/workflow-agent/src/gui/worker.ts` 第 761–802 行](../packages/workflow-agent/src/gui/worker.ts#L761-L802) · [`packages/workflow-agent/src/gui/worker.ts` 第 1018–1023 行](../packages/workflow-agent/src/gui/worker.ts#L1018-L1023) · [`packages/workflow-agent/src/mcp/temporary.ts` 第 66–90 行](../packages/workflow-agent/src/mcp/temporary.ts#L66-L90) · [`packages/workflow-ui-protocol/src/protocol.ts` 第 458–459 行](../packages/workflow-ui-protocol/src/protocol.ts#L458-L459)

[返回问题索引](#index)

## P2 · 补齐日常操作与交付能力

<a id="issue-19"></a>

### 19 · GUI · 展开审批差异会把停止按钮挤出首屏

P2 · 执行与审批 · Edge 实测

**使用场景与问题**　在 80 行新增文件的审批里展开剩余行。1280×650 下聊天区只剩 28 像素，停止按钮顶部在第 749 像素。820×620 下审批选项跨出首屏，停止按钮在第 822 像素。

**为什么要处理**　审批内容越复杂，越需要随时停止。用户不应为了找到停止按钮先收起正在核对的差异。

**原因分析**　宽屏规则没有给审批区域高度上限，展开内容和首段同时占据高度。390 像素宽时反而有单独滚动区。未认定所有操作绝对不可达。

**建议方案**　给审批正文独立滚动区，固定路径、决定按钮和停止入口。提供全屏核对并能回到同处。

**验收方法**　在上述尺寸及 125% 缩放下检查长差异、命令、两个待办，按钮可见且键盘能到达。

**代码位置**　[`packages/workflow-web/src/styles.css` 第 358–369 行](../packages/workflow-web/src/styles.css#L358-L369)、[第 531–539 行](../packages/workflow-web/src/styles.css#L531-L539)、[第 575–608 行](../packages/workflow-web/src/styles.css#L575-L608)、[第 1269–1336 行](../packages/workflow-web/src/styles.css#L1269-L1336) · [`packages/workflow-web/src/main.ts` 第 2689–2756 行](../packages/workflow-web/src/main.ts#L2689-L2756)

[返回问题索引](#index)

<a id="issue-20"></a>

### 20 · GUI · 并排看任务和对话时，右面板挡住了发送区

P2 · 输入与引导 · Edge 实测

**使用场景与问题**　855×680 下打开项目，面板横跨 459–839 像素，发送按钮横跨约 798–838 像素，按钮主体被盖住。底层聊天仍能聚焦。另一份审查还记录了 390 像素宽时顶栏换成三行，点抽屉背景无法退出。

**为什么要处理**　笔记本分屏时，用户很难边看任务要求边发送消息，键盘还可能把焦点移到看不见的位置。

**原因分析**　窄屏采用单独抽屉，宽屏只为聊天窗留空间。中等宽度的项目、文件和设置面板仍覆盖工作区。

**建议方案**　以实际剩余聊天宽度决定并排还是抽屉，抽屉打开时禁止聚焦被遮挡的输入控件。小屏合并重复项目入口，普通面板允许点背景关闭，保留未保存内容。审批必须有明确决定，点背景不得代替提交。

**验收方法**　自 768 到 1,366 像素逐级调整，Tab 焦点与主操作都可见，退出面板后返回原位置。补测 390×780。用鼠标、触屏和 Esc 关闭普通面板，确认焦点与未发内容能恢复。

**代码位置**　[`packages/workflow-web/src/styles.css` 第 194–205 行](../packages/workflow-web/src/styles.css#L194-L205)、[第 817–840 行](../packages/workflow-web/src/styles.css#L817-L840)、[第 1263–1317 行](../packages/workflow-web/src/styles.css#L1263-L1317) · [`packages/workflow-web/src/main.ts` 第 1162–1195 行](../packages/workflow-web/src/main.ts#L1162-L1195) · [`packages/workflow-web/src/main.ts` 第 1443–1456 行](../packages/workflow-web/src/main.ts#L1443-L1456) · [`packages/workflow-web/src/main.ts` 第 1525 行](../packages/workflow-web/src/main.ts#L1525) · [`packages/workflow-web/src/styles.css` 第 1269–1310 行](../packages/workflow-web/src/styles.css#L1269-L1310)

[返回问题索引](#index)

<a id="issue-21"></a>

### 21 · GUI · 旧会话的报错一直占着新会话的空间

P2 · 输入与引导 · Edge 实测

**使用场景与问题**　依次触发 6 条无效命令提示再新建会话，仍显示旧错误。390×740 下提示占 186 像素，正文只剩 246 像素。

**为什么要处理**　旧错误会被误认成新任务的失败原因，小屏用户还要为无关信息反复滚动。

**原因分析**　页面保留近 50 条，展示末 6 条，未提供关闭入口。新会话仍保留通知，深色模式下警告文字也较暗。“草稿已保存”和“任务已更新”分别属于输入区状态和项目反馈，不能用它们证明普通通知永久驻留。

**建议方案**　绑定通知所属会话，按原因合并，提供关闭与历史。仅需要用户处理的未决问题常驻。成功消息短暂显示，断线、送达未知和待审批保留到问题解决。

**验收方法**　重复同一错误、新建会话、切工作区后核对旧提示不会盖住当前任务，发送结果未确认等重要提示不能被吞。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 502–509 行](../packages/workflow-web/src/main.ts#L502-L509)、[第 1434–1438 行](../packages/workflow-web/src/main.ts#L1434-L1438) · [`packages/workflow-web/src/state.ts` 第 85–111 行](../packages/workflow-web/src/state.ts#L85-L111)、[第 166–179 行](../packages/workflow-web/src/state.ts#L166-L179) · [`packages/workflow-web/src/styles.css` 第 617–640 行](../packages/workflow-web/src/styles.css#L617-L640) · [`packages/workflow-web/src/main.ts` 第 1516 行](../packages/workflow-web/src/main.ts#L1516) · [`packages/workflow-web/src/main.ts` 第 2579 行](../packages/workflow-web/src/main.ts#L2579)

[返回问题索引](#index)

<a id="issue-22"></a>

### 22 · GUI · 提问卡片里输入答案，按回车没有提交

P2 · 执行与审批 · Edge 实测

**使用场景与问题**　模型提问后，在“或输入自己的回答”输入“另一个方案”并按 Enter，仍显示等待。点“回答”才继续。

**为什么要处理**　用户按回车后以为已经回答，任务却在等待。换到主输入框重发，又可能排成另一项任务。

**原因分析**　自定义回答是独立输入框，只有按钮点击处理，没有表单提交。主输入框此时仍可排队，用户容易把回答发成新任务。

**建议方案**　使用独立表单，明确问题与下一条消息的区别。支持回车和键盘定位，中文选字时禁发。

**验收方法**　拼音候选回车不提交，确认后一次回车仅答一次，问题消失且不新增队列消息。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 2728–2739 行](../packages/workflow-web/src/main.ts#L2728-L2739)、[第 4179–4194 行](../packages/workflow-web/src/main.ts#L4179-L4194)

[返回问题索引](#index)

<a id="issue-23"></a>

### 23 · 双端 · “授权已重置”没有告诉用户哪些能力还在

P2 · 隐私与设置 · 终端实测

**使用场景与问题**　在限制工具的命名预设临时启用 write，切换模型再 `/new`，提示清除或重置授权，但后续请求仍带 write。同一命名预设 `/resume` 后反而不再带它。

**为什么要处理**　用户无法预测下一步模型还能调用哪些工具、哪些操作会再次询问，重置后的权限难以核对。

**原因分析**　能请求工具和批准具体写入是两层不同权限。临时工具属于运行进程，普通操作许可可能随下一条消息清空。另有“本会话允许”却在下条消息失效的说明。并未验证绕过文件审批。

**建议方案**　分别展示可用工具、当前任务许可和审批档位。变更时列出保留和清除的权限，将“本会话”改成真实有效期。

**验收方法**　切模型、新建、恢复、引导、切预设后，比对界面、模型工具列表以及文件操作是否再次询问。

**代码位置**　[`packages/workflow-agent/src/tui/tool-access.ts` 第 86–87 行](../packages/workflow-agent/src/tui/tool-access.ts#L86-L87) · [`packages/workflow-agent/src/tui/model.ts` 第 48 行](../packages/workflow-agent/src/tui/model.ts#L48) · [`packages/workflow-agent/src/tui/commands.ts` 第 305–314 行](../packages/workflow-agent/src/tui/commands.ts#L305-L314) · [`packages/workflow-agent/src/runtime/host.ts` 第 441–455 行](../packages/workflow-agent/src/runtime/host.ts#L441-L455) · [`packages/workflow-agent/src/policy/policy.ts` 第 109–119 行](../packages/workflow-agent/src/policy/policy.ts#L109-L119) · [`packages/workflow-web/src/main.ts` 第 2741–2756 行](../packages/workflow-web/src/main.ts#L2741-L2756)

[返回问题索引](#index)

<a id="issue-25"></a>

### 25 · 双端 · “空白工具”仍包含写文件和运行命令，资源列表看不出启用状态

P2 · 隐私与设置 · Edge 实测

**使用场景与问题**　选择“空白工具”，实际资源表出现读写、编辑、命令和网络等 18 个工具。设置面板主要显示名称和英文 tool。

**为什么要处理**　用户可能把“空白”理解为没有写入能力，用错预设后才发现模型仍可提出写入请求。

**原因分析**　内置 bare 保留大部分产品工具，去掉部分外接能力。资源对象有启用状态，设置列表没有显示。能看到工具也不保证配置了搜索服务或获准执行。现有列表会显示部分工具和技能的临时标记，也能撤销这些授权。外部工具另见 [44](#issue-44)。

**建议方案**　改成准确的名称，切换前预览能力差异。分开显示可用、未启用、待授权、缺配置和临时授权，给出直达处理入口。普通资源的启用、停用与技能导入可分期接入。不可操作时给出准确入口。

**验收方法**　把纯聊天、空白工具和部分禁用的预设并排验证。用户能先判断能否修改文件，再核对实际工具清单和审批。同一资源依次测试登记、启用、临时授权和撤销，状态应与下一次请求中的工具清单相符。

**代码位置**　[`packages/workflow-agent/src/presets/presets.ts` 第 130–141 行](../packages/workflow-agent/src/presets/presets.ts#L130-L141) · [`packages/workflow-agent/src/runtime/tool-catalog.ts` 第 33–35 行](../packages/workflow-agent/src/runtime/tool-catalog.ts#L33-L35) · [`packages/workflow-agent/src/gui/worker.ts` 第 762–800 行](../packages/workflow-agent/src/gui/worker.ts#L762-L800) · [`packages/workflow-web/src/main.ts` 第 2344–2357 行](../packages/workflow-web/src/main.ts#L2344-L2357)、[第 2395–2406 行](../packages/workflow-web/src/main.ts#L2395-L2406) · [`packages/workflow-web/src/main.ts` 第 2343–2357 行](../packages/workflow-web/src/main.ts#L2343-L2357) · [`packages/workflow-agent/src/gui/worker.ts` 第 761–802 行](../packages/workflow-agent/src/gui/worker.ts#L761-L802)

[返回问题索引](#index)

<a id="issue-26"></a>

### 26 · 双端 · 首次登录把不同用途和凭据类型混成一长列

P2 · 首次使用 · Edge 实测

**使用场景与问题**　空配置浏览器下拉框有 83 项，包含 ChatGPT 订阅、DeepSeek、Tavily、Exa 及本地模型服务等。上方统一提示订阅授权，切到 DeepSeek 后才出现英文 API key 提示。终端可以搜索。

**为什么要处理**　新用户可能把搜索服务当成对话模型，或尚未弄清需要哪种账号就离开配置流程。

**原因分析**　两端复用供应商列表，缺少“需要什么、能做什么、下一步是什么”的分类。登录凭据与可用对话模型不等价。没有提交凭据，未断言任一服务登录失败。

**建议方案**　先按订阅、接口密钥、本地模型分组，搜索服务另列。给出中文说明、配置测试和离线体验入口。登录失败时保留选项与可操作原因。

**验收方法**　无账号、只有搜索服务、已有显式连接、仅本地模型四种用户都能判断下一步，失败后无需猜配置目录。

**代码位置**　[`packages/workflow-agent/src/models/login.ts` 第 12–17 行](../packages/workflow-agent/src/models/login.ts#L12-L17) · [`packages/workflow-web/src/first-login.ts` 第 9–48 行](../packages/workflow-web/src/first-login.ts#L9-L48) · [`packages/workflow-agent/src/gui/model-login.ts` 第 144–159 行](../packages/workflow-agent/src/gui/model-login.ts#L144-L159) · [`packages/workflow-agent/src/tui/first-login.ts` 第 12–35 行](../packages/workflow-agent/src/tui/first-login.ts#L12-L35) · [`packages/workflow-agent/src/tui/ink-picker.ts` 第 20–38 行](../packages/workflow-agent/src/tui/ink-picker.ts#L20-L38)

[返回问题索引](#index)

<a id="issue-28"></a>

### 28 · GUI · “开始任务”只打开空聊天，容易让用户误以为已开工

P2 · 交付与验收 · Edge 实测

**使用场景与问题**　有验收条件的任务点开始，卡片进到进行中。工作区只显示任务标题和“发送第一条消息开始”，输入框为空，不会自动执行。

**为什么要处理**　任务显示进行中，用户可能离开等待，回来才发现模型一直没有接到任务。

**原因分析**　产品明确保留人工发送，这一边界合理。缺口在于创建会话、准备任务说明、提交给模型三步没有衔接，用户必须重新搬运任务信息。

**建议方案**　保留用户手动发送，打开可编辑任务草稿，含目标、下一步、验收条件和选中的证据。区分待发送、执行中、等待验收。

**验收方法**　点一次即可核对即将发给模型的说明，已有草稿不被覆盖。首条消息被接收前不显示 Agent 已开工。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 1624–1632 行](../packages/workflow-web/src/main.ts#L1624-L1632)、[第 2481–2492 行](../packages/workflow-web/src/main.ts#L2481-L2492)、[第 3407–3477 行](../packages/workflow-web/src/main.ts#L3407-L3477) · [`packages/workflow-agent/src/project/store.ts` 第 170–204 行](../packages/workflow-agent/src/project/store.ts#L170-L204) · [`packages/workflow-agent/README.md` 第 39–46 行](../packages/workflow-agent/README.md#L39-L46)

[返回问题索引](#index)

<a id="issue-29"></a>

### 29 · GUI · 连续两次聊天窗派单，结果合在一张“本轮”卡里

P2 · 交付与验收 · 逻辑实测

**使用场景与问题**　构造聊天窗两次独立派单，分别修改 A 和 B。用实际的消息整理与页面显示逻辑，得到两个内部派单标记和一张“本轮文件变更 · 2 个”卡片。

**为什么要处理**　两次派单合并后，用户很难判断哪些文件属于哪项工作，也无法逐项确认结果。

**原因分析**　派单以特殊消息进入主会话，变更汇总仅遇到普通用户消息才结算。历史上的修改归属不清。这里验证的是消息处理逻辑，未跑真实模型两次自主派单。

**建议方案**　给每次派单和主任务保留可见的任务来源、编号及执行边界，按执行编号汇总变更。

**验收方法**　主任务、两次派单和中途引导交错时，核对应有的变更卡和对应文件，不应合并或重复计数。

**代码位置**　[`packages/workflow-agent/src/gui/worker.ts` 第 509–515 行](../packages/workflow-agent/src/gui/worker.ts#L509-L515) · [`packages/workflow-agent/src/gui/projection.ts` 第 133–146 行](../packages/workflow-agent/src/gui/projection.ts#L133-L146)、[第 267–269 行](../packages/workflow-agent/src/gui/projection.ts#L267-L269) · [`packages/workflow-web/src/transcript-tools.ts` 第 205–225 行](../packages/workflow-web/src/transcript-tools.ts#L205-L225)

[返回问题索引](#index)

<a id="issue-31"></a>

### 31 · 双端 · 研究结论无法方便地回到原文核对

P2 · 交付与验收 · 逻辑实测

**使用场景与问题**　放入 1,004 字的文档，模型工具可读 1,004 字。终端来源面板写预览前 6,000 字，实际只拿到 800 字，关键证据在第 1,001 字就看不到。选择列表还缺少直接可见的来源编号。

**为什么要处理**　报告里最关键的依据可能正好落在摘录之外，用户要再次询问模型才能查证，仍难独立复核。

**原因分析**　最近记录最多 50 项，每项只读摘录。GUI 没有独立来源检查入口，会话搜索以用户和助手文本为主，不涵盖工具正文。模型能续读不等于用户能自己查证。

**建议方案**　提供来源编号、原链接、已取范围、页码与定位原文。把搜索摘要、实际读取、报告采用区分开。先纠正终端数字并支持继续读。

**验收方法**　把证据放在第 801、6,001 字及第 51 个来源，用户不用额外模型请求也能查证，无法核对时明确缺失。

**代码位置**　[`packages/workflow-agent/src/tui/ink-shell.ts` 第 212–237 行](../packages/workflow-agent/src/tui/ink-shell.ts#L212-L237) · [`packages/workflow-agent/src/research/types.ts` 第 135–136 行](../packages/workflow-agent/src/research/types.ts#L135-L136) · [`packages/workflow-agent/src/research/store.ts` 第 130 行](../packages/workflow-agent/src/research/store.ts#L130)、[第 211–227 行](../packages/workflow-agent/src/research/store.ts#L211-L227) · [`packages/workflow-agent/src/gui/projection.ts` 第 143–146 行](../packages/workflow-agent/src/gui/projection.ts#L143-L146) · [`packages/workflow-web/src/main.ts` 第 1922–1970 行](../packages/workflow-web/src/main.ts#L1922-L1970)

[返回问题索引](#index)

<a id="issue-32"></a>

### 32 · GUI · 大型目录和报告中的本地链接容易走到死路

P2 · 交付与验收 · 逻辑实测

**使用场景与问题**　测试目录有 203 个普通文件，面板只给 200 个，提示只显示部分但无下一页或按相对路径定位。回复中的 本地文件链接（目标为 `./demo.md`） 在实测中只剩文字，文件路径也不见了。

**为什么要处理**　文件已经生成，用户却可能既找不到它也无法从回复打开它，交付在最后一步中断。

**原因分析**　文件服务有条数限制，前端没有续查。Markdown 渲染仅将网页链接做成链接。报告文件若没有变更卡就得手工找。工作台的文本预览只读取前 64 KiB，非 UTF-8 或含空字节的内容可能只返回文件信息。

**建议方案**　保留路径安全检查和大小限制，增加文件名查找、分页和受控的工作区内预览。无法打开时至少保留可复制路径。标明已读范围和不可预览原因，为长文本提供继续阅读入口。

**验收方法**　超过 200 项、空格与中文路径、越界链接、文件已移动都应有清楚结果。越界路径不能因新增预览而开放。对 64 KiB 边界的中文文本和非文本文件核对提示。

**代码位置**　[`packages/workflow-agent/src/gui/workspace-files.ts` 第 8–12 行](../packages/workflow-agent/src/gui/workspace-files.ts#L8-L12)、[第 65–87 行](../packages/workflow-agent/src/gui/workspace-files.ts#L65-L87) · [`packages/workflow-web/src/workspace-files.ts` 第 41–52 行](../packages/workflow-web/src/workspace-files.ts#L41-L52) · [`packages/workflow-web/src/markdown.ts` 第 24–39 行](../packages/workflow-web/src/markdown.ts#L24-L39) · [`packages/workflow-agent/src/gui/workspace-files.ts` 第 90–120 行](../packages/workflow-agent/src/gui/workspace-files.ts#L90-L120)

[返回问题索引](#index)

<a id="issue-33"></a>

### 33 · 双端 · 同一句运行中补充，在两端按回车的生效时间相反

P2 · 输入与引导 · 代码路径

**使用场景与问题**　终端运行时 Enter 是引导当前任务，Ctrl+Q 才排队。浏览器 Enter 排队，Ctrl 或 ⌘ 加 Enter 才引导。如果用户想说“先别改文件”，发到下一轮就太晚了。

**为什么要处理**　跨端用户会沿用同一按键习惯。原本要及时制止或纠正的要求，可能等工作做完才生效。

**原因分析**　终端有占位提示，浏览器有动态按钮，均不等于执行已立即中止。输入文字后提示不一定还在，跨端用户会沿用肌肉记忆。

**建议方案**　保留现有熟练用户快捷键时也应常显生效时点和快捷键，区分立即停止、下个可接收步骤处理、当前任务结束后再处理。

**验收方法**　让用户在两端分别做“马上停”“补一条限制”“下一轮再做”。检查请求顺序和界面回执，而非按钮是否出现。

**代码位置**　[`packages/workflow-agent/src/tui/ink-shell.ts` 第 51–56 行](../packages/workflow-agent/src/tui/ink-shell.ts#L51-L56) · [`packages/workflow-web/src/main.ts` 第 1517–1519 行](../packages/workflow-web/src/main.ts#L1517-L1519)、[第 4081–4129 行](../packages/workflow-web/src/main.ts#L4081-L4129) · [`packages/workflow-agent/src/control/actions.ts` 第 50–65 行](../packages/workflow-agent/src/control/actions.ts#L50-L65) · [`packages/workflow-agent/README.md` 第 45–65 行](../packages/workflow-agent/README.md#L45-L65)

[返回问题索引](#index)

<a id="issue-34"></a>

### 34 · 双端 · 换入口后，项目规则可能跟着变了

P2 · 隐私与设置 · 代码路径

**使用场景与问题**　同一个带 `AGENTS.md` 的目录，在工作台常规模式下，负责执行任务的 Agent 启动时会读取当前目录的规则。默认终端、轻量模式、聊天角色没有同样的自动加载行为。

**为什么要处理**　同一项目换入口后，用户可能继续假设模型已经读过项目约定，直到交付时才发现执行依据不同。

**原因分析**　这是已记录的产品边界。用户从浏览器转到终端或改选子目录时，缺少同等明显的规则来源和未加载原因。另行显式选择的指令不在此结论内。

**建议方案**　在两端显示当前工作目录、实际规则来源、跳过原因及预设。是否统一加载策略单独决策，先让现有差别可见。

**验收方法**　同目录、子目录、纯聊天、轻量和显式指令各跑一遍，界面状态与实际模型请求一致，不擅自扩大读取范围。

**代码位置**　[`packages/workflow-agent/src/runtime/host.ts` 第 157–160 行](../packages/workflow-agent/src/runtime/host.ts#L157-L160)、[第 314 行](../packages/workflow-agent/src/runtime/host.ts#L314) · [`packages/workflow-agent/src/gui/worker.ts` 第 1204 行](../packages/workflow-agent/src/gui/worker.ts#L1204) · [`docs/workflow-agent-memory.md` 第 10–12 行](../docs/workflow-agent-memory.md#L10-L12)

[返回问题索引](#index)

<a id="issue-37"></a>

### 37 · GUI · 空工作区没有解释工作区对话、聊天窗和项目任务的关系

P2 · 首次使用 · 产品评估

**使用场景与问题**　首次进工作台首屏有两个项目入口、聊天窗、关联项目任务、设置和轨迹等。主区只提示发送第一条消息。用户尚不知道聊天窗能派单，任务卡不会自动发送，停止聊天也不会停止后台工作。

**为什么要处理**　首次使用者难以判断在哪里提问、在哪里派单、哪里会改文件，也容易把建任务当成已经开始执行。

**原因分析**　多个入口使用相近词语，职责和可执行范围要从文档或试错中了解。属于可发现性评估，未做真实用户成功率统计。

**建议方案**　主区给出一个编程和一个研究起步动作，说明当前目录及写入授权。聊天窗说明分组、可派单状态及停止范围，项目卡标出下一步。

**验收方法**　首次接触者不读说明完成只读提问、创建任务、发起工作及中止派单，能复述文件是否会变和谁在执行。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 1419–1457 行](../packages/workflow-web/src/main.ts#L1419-L1457)、[第 1499–1520 行](../packages/workflow-web/src/main.ts#L1499-L1520)、[第 2207–2241 行](../packages/workflow-web/src/main.ts#L2207-L2241) · [`packages/workflow-agent/README.md` 第 31–43 行](../packages/workflow-agent/README.md#L31-L43)

[返回问题索引](#index)

<a id="issue-41"></a>

### 41 · 双端 · 终端看不到工作台的项目任务，也难判断项目记忆是否可用

P2 · 会话与草稿 · 代码路径

**使用场景与问题**　用户在浏览器创建项目任务、审批项目记忆，回到终端输入 `/todo`，看到的是 Agent 在当前工作中拆出的步骤。没有对应的项目任务面板或记忆审批入口。

**为什么要处理**　两个列表都叫任务，用户容易以为进度丢失，也可能高估切换后模型能继承的项目经验。

**原因分析**　普通终端启动没有传入注册项目记忆工具所需的界面对象。打开记忆存储和默认要求审核，都不能证明终端模型能提出记忆建议。现有证据不支持“终端会持续积压待审记忆”。

**建议方案**　明确区分“项目任务”和“本轮步骤”。终端先提供项目任务查找、继续或跳转说明，展示实际记忆能力、来源和管理入口。复杂人设和团队管理可以保留在工作台。不要为了界面对齐自动扩大记忆读取范围。

**验收方法**　在相同工作目录和预设下，检查两端实际提供给模型的工具和界面说明。创建一个项目任务和一个同名执行步骤，用户能识别来源。受限模式下明确说明不可用原因。

**代码位置**　[`packages/workflow-agent/src/cli.ts` 第 202–222 行](../packages/workflow-agent/src/cli.ts#L202-L222) · [`packages/workflow-agent/src/runtime/host.ts` 第 157–171 行](../packages/workflow-agent/src/runtime/host.ts#L157-L171) · [`packages/workflow-agent/src/runtime/host.ts` 第 276–284 行](../packages/workflow-agent/src/runtime/host.ts#L276-L284) · [`packages/workflow-agent/src/runtime/tools.ts` 第 146–170 行](../packages/workflow-agent/src/runtime/tools.ts#L146-L170) · [`packages/workflow-agent/src/gui/worker.ts` 第 1197–1205 行](../packages/workflow-agent/src/gui/worker.ts#L1197-L1205) · [`packages/workflow-agent/src/tui/commands.ts` 第 417 行](../packages/workflow-agent/src/tui/commands.ts#L417)

[返回问题索引](#index)

<a id="issue-43"></a>

### 43 · GUI · 误建、取消或重复的任务无法从日常列表妥善移除

P2 · 交付与验收 · 能力缺口

**使用场景与问题**　一个项目中有重复需求、已放弃方案和待返工任务。用户可以编辑、等待或验收，却找不到取消、归档和恢复入口。标为完成会把未交付事项算进完成数。

**为什么要处理**　为了清理列表而假验收会污染项目进度，直接删除又可能损坏关联证据。

**原因分析**　现有项目操作包含任务阶段切换、会话关联和验收，没有取消或归档。已完成任务在界面上也没有重新打开按钮。

**建议方案**　把取消作为工作结论，归档作为列表显示选择。优先支持可恢复的归档，保留原状态、关联会话和依据。取消不计入完成，重新打开沿用 [15](#issue-15) 的版本规则。明确说明归档不等于停止仍在运行的任务。

**验收方法**　误建、重复、执行中、已验收四类任务分别归档和恢复。检查完成数、关注名额、历史依据及任务链接。取消原因能追溯，恢复归档不会自动派单。

**代码位置**　[`packages/workflow-ui-protocol/src/protocol.ts` 第 320–330 行](../packages/workflow-ui-protocol/src/protocol.ts#L320-L330) · [`packages/workflow-agent/src/project/store.ts` 第 110–157 行](../packages/workflow-agent/src/project/store.ts#L110-L157) · [`packages/workflow-agent/src/project/store.ts` 第 232–244 行](../packages/workflow-agent/src/project/store.ts#L232-L244) · [`packages/workflow-web/src/main.ts` 第 2496–2534 行](../packages/workflow-web/src/main.ts#L2496-L2534)

[返回问题索引](#index)

<a id="issue-45"></a>

### 45 · GUI · 查找会话时难以连续核对同一关键词的所有位置

P2 · 会话与草稿 · 代码路径

**使用场景与问题**　在一条长报告里多次提到同一文件。当前搜索可以展示多个消息结果，预览会高亮并定位。进入预览后搜索面板关闭，无法在原对话里逐处跳转。

**为什么要处理**　审查代码时用户常要比较同一个名称在多处的用法。只看到第一处，容易以为其他位置都没有提到。

**原因分析**　服务按每条消息取一次匹配。搜索框按回车发起搜索，点击结果打开预览，当前会话的查询词随搜索关闭而清空。

**建议方案**　保留跨会话结果预览。当前会话提供匹配序号、上一个和下一个，关闭后恢复滚动位置。明确区分匹配消息数与匹配次数，结合 [14](#issue-14) 支持加载长消息后半段。

**验收方法**　同一条消息放三个相同词，另一条放一个，其中一次在第 8,000 字符之后。应能依次定位全部四处，返回原位置不丢草稿，中文选字回车不误跳。

**代码位置**　[`packages/workflow-agent/src/gui/search.ts` 第 52–89 行](../packages/workflow-agent/src/gui/search.ts#L52-L89) · [`packages/workflow-web/src/main.ts` 第 613–629 行](../packages/workflow-web/src/main.ts#L613-L629) · [`packages/workflow-web/src/main.ts` 第 3192–3207 行](../packages/workflow-web/src/main.ts#L3192-L3207) · [`packages/workflow-web/src/main.ts` 第 3478–3484 行](../packages/workflow-web/src/main.ts#L3478-L3484) · [`packages/workflow-web/src/main.ts` 第 3701–3712 行](../packages/workflow-web/src/main.ts#L3701-L3712)

[返回问题索引](#index)

<a id="issue-46"></a>

### 46 · 双端 · 浏览器演示推荐了仅限终端的命令

P2 · 首次使用 · 他方实测

**使用场景与问题**　另一份审查在演示模式按助手提示输入 `/agent`，工作台却提示命令不存在。终端还观察到了“离线演示”和模型标识并列的情况。

**为什么要处理**　新用户第一次照着指引操作就收到错误，也可能误以为演示正在使用付费服务。

**原因分析**　通用演示回复直接写入终端命令。浏览器有 `/help`，没有 `/agent`。演示连接指向本机模拟服务，出现模型标识本身不能证明用了真实账号或显示了密钥。

**建议方案**　按入口提供可立即执行的下一步，浏览器引导打开设置或 `/help`，终端保留 `/agent`。演示状态与当前运行模型的位置一致。把演示建议逐条纳入两端的入门流程检查。

**验收方法**　分别从两端进入离线演示，照着回复完成第一步。每条推荐命令均能执行，没有未知命令提示，用户能判断是否使用真实模型。

**代码位置**　[`packages/workflow-agent/src/prompts/demo.md` 第 1 行](../packages/workflow-agent/src/prompts/demo.md#L1) · [`packages/workflow-web/src/slash-commands.ts` 第 1–18 行](../packages/workflow-web/src/slash-commands.ts#L1-L18) · [`packages/workflow-agent/src/models/controller.ts` 第 302–317 行](../packages/workflow-agent/src/models/controller.ts#L302-L317) · [`packages/workflow-agent/src/tui/ink-shell.ts` 第 29–36 行](../packages/workflow-agent/src/tui/ink-shell.ts#L29-L36)

[返回问题索引](#index)

<a id="issue-47"></a>

### 47 · GUI · 长回答生成完才排版，代码阅读位置可能变化

P2 · 交付与验收 · 代码路径

**使用场景与问题**　助手边生成边展示代码和列表时，用户先读到标记符号，完成时文本才转为排版后的内容。代码块有语言名和复制操作，缺少语法高亮。

**为什么要处理**　用户边看边核对时可能失去阅读位置。实际位移大小受文本和视口影响，本次没有测量。

**原因分析**　流式消息先走纯文本展示，结束后换成 Markdown 排版。代码块直接显示转义后的正文。

**建议方案**　优先保证滚动位置和复制内容稳定。只逐步排版已经结束的段落和代码块，未闭合内容保留为文本。增加可选高亮和换行，复制失败提供可选中的原文。

**验收方法**　用跨多次响应的代码围栏、表格和超长行测试。向上阅读时结束生成不应把视口拉回底部，复制结果与原文一致，内容被截断时明确标识。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 2641–2653 行](../packages/workflow-web/src/main.ts#L2641-L2653) · [`packages/workflow-web/src/markdown.ts` 第 20–45 行](../packages/workflow-web/src/markdown.ts#L20-L45)

[返回问题索引](#index)

<a id="issue-48"></a>

### 48 · TUI · 启动阶段连续输入可能让初始化失败

P2 · 输入与引导 · 代码路径

**使用场景与问题**　终端刚画出输入框，用户就持续粘贴日志。初始化后程序需要等输入暂停 50 毫秒，如果连续 2 秒等不到这个间隔，等待会报错。一次普通的大段粘贴不一定满足触发条件。

**为什么要处理**　用户可能需要重新启动，也不清楚哪些文字被忽略。直接取消保护又可能让启动前的残留按键被当成正式指令。

**原因分析**　启动阶段会拦截按键并清除尚未解析完成的输入。超过等待上限后抛出错误，未进入正常的输入就绪提示。未实测所有启动方式的最终退出行为。

**建议方案**　保持输入隔离，准备期间明确提示暂勿输入。连续输入超时后允许等待或重新开始输入，说明哪些内容被忽略，绝不自动提交。

**验收方法**　覆盖正常启动、短粘贴、持续输入超过两秒和未闭合的粘贴序列。停止输入后能恢复编辑，模型没有收到启动期间的残留文字。

**代码位置**　[`packages/workflow-agent/src/tui/startup-input.ts` 第 8–45 行](../packages/workflow-agent/src/tui/startup-input.ts#L8-L45)

[返回问题索引](#index)

<a id="issue-49"></a>

### 49 · GUI · 进入工作台后缺少新增供应商和退出账号的完整流程

P2 · 首次使用 · 能力缺口

**使用场景与问题**　用户已经完成首次登录，之后想换账号或新增服务。工作台能切换已有模型，也提示到终端使用 `/login`，但没有在当前页面完成新增或退出的入口。

**为什么要处理**　用户可能把切换模型理解成更换了账号。遇到登录失效时还需离开当前任务才能恢复。

**原因分析**　首次登录、已有模型选择和供应商账号管理各自走不同入口。浏览器设置暴露的是模型切换，终端另有登录、退出命令。

**建议方案**　分开显示当前连接、认证来源和账号管理动作。说明更改会影响哪些预设，保留当前草稿。暂不支持的账号操作给出准确的终端步骤和回到工作台后的验证方法。

**验收方法**　用模拟账号覆盖首次登录、增加第二个供应商、切换模型、登录失败和退出。核对当前连接、其他预设、草稿和失败后的可恢复性。不得把切换模型显示成退出账号。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 2374–2379 行](../packages/workflow-web/src/main.ts#L2374-L2379) · [`packages/workflow-web/src/slash-commands.ts` 第 1–18 行](../packages/workflow-web/src/slash-commands.ts#L1-L18) · [`packages/workflow-agent/src/tui/commands.ts` 第 51–52 行](../packages/workflow-agent/src/tui/commands.ts#L51-L52) · [`packages/workflow-agent/src/tui/commands.ts` 第 193–201 行](../packages/workflow-agent/src/tui/commands.ts#L193-L201)

[返回问题索引](#index)

<a id="issue-50"></a>

### 50 · GUI · 切换预设会重启工作进程，等待期间缺少明确进度

P2 · 会话与草稿 · 代码路径

**使用场景与问题**　用户在设置里选择另一个预设，界面提示切换会重启工作进程，选择后直接进入切换流程。请求等待上限为 260 秒，这个数字不能代表真实耗时。

**为什么要处理**　用户不确定当前处于保存草稿、准备新预设还是恢复会话阶段，超时后也难判断能否安全重试。

**原因分析**　现有实现会检查忙碌状态并先保存草稿，失败会阻止切换。剩余缺口在于过程反馈、超时后状态核对，以及切换前对重要变化的解释。

**建议方案**　切换前概述目标预设及权限变化。仅在有未保存内容或明显风险时额外确认。展示实际进度，超时后先核对已生效的预设和会话，再允许重试。

**验收方法**　覆盖快速切换、保存失败、启动缓慢、超时后迟到成功和途中断线。确认只激活一次，标明最终预设，原草稿能恢复，意外中断后不会自动重复执行任务。

**代码位置**　[`packages/workflow-web/src/main.ts` 第 2399–2405 行](../packages/workflow-web/src/main.ts#L2399-L2405) · [`packages/workflow-web/src/main.ts` 第 3358–3401 行](../packages/workflow-web/src/main.ts#L3358-L3401) · [`packages/workflow-web/src/main.ts` 第 4038–4041 行](../packages/workflow-web/src/main.ts#L4038-L4041)

[返回问题索引](#index)

<a id="comparison"></a>

## 两份审查的对照与取舍

第二份报告列出 15 项主要问题和 19 条体验观察。下表按用户实际遇到的情况归并。优先级按后果、可恢复性和替代路径判断。下表中“从 P2 提至 P1”均相对于本报告首版。第二份报告的四项 P0 中，只读窗口关联的草稿覆盖风险已在首轮实测，保留 P0。权限提升、审批信息和工作台撤销列为 P1，原因见下表。

| 第二份报告的主项 | 本版位置 | 复核结论与处理理由 |
| --- | --- | --- |
| [1 · 只读窗口](verification/ui-usability-review-2026-12-12.md#L29) | [02](#issue-02)、[12](#issue-12) | 接管覆盖新稿列 P0。只读审批和阅读限制列 P1，开放查询还需改服务端规则 |
| [2 · 完全访问](verification/ui-usability-review-2026-12-12.md#L56) | [24](#issue-24) | 从 P2 提至 P1。切换成功后有 6 秒警告，用户在扩大权限前缺少判断依据 |
| [3 · 审批](verification/ui-usability-review-2026-12-12.md#L74) | [38](#issue-38)、[03](#issue-03) | 文件已有差异预览，命令缺审核原因和拒绝理由。优先确保操作目标可见，避免盲批 |
| [4 · 撤销](verification/ui-usability-review-2026-12-12.md#L94) | [30](#issue-30)、[01](#issue-01) | 30 从 P2 提至 P1。现有取消失效风险应先解决，不能直接照搬终端流程 |
| [5 · 压缩与重试](verification/ui-usability-review-2026-12-12.md#L116) | [39](#issue-39) | 整理阶段提示缺失，重试已有反馈。优先验证是否存在误启用按钮的时间窗口 |
| [6 · 长任务控制](verification/ui-usability-review-2026-12-12.md#L135) | [27](#issue-27)、[36](#issue-36) | 两项从 P2 提至 P1。长任务失败后的安全续接和运行中的用量判断必须分别验收 |
| [7 · 终端长文档](verification/ui-usability-review-2026-12-12.md#L160) | [40](#issue-40) | 命令与操作面板存在两套阅读方式，优先统一阅读起点和取消行为 |
| [8 · 项目与记忆](verification/ui-usability-review-2026-12-12.md#L179) | [41](#issue-41)、[34](#issue-34) | 两端能力不同。普通终端没有注册该记忆工具，不采纳它会持续产生待审建议的推断 |
| [9 · 会话管理](verification/ui-usability-review-2026-12-12.md#L200) | [42](#issue-42) | 优先统一置顶、归档和空白会话的展示规则 |
| [10 · 任务清理](verification/ui-usability-review-2026-12-12.md#L218) | [43](#issue-43)、[15](#issue-15) | 先保护验收依据，再增加取消、可恢复归档和重新打开 |
| [11 · 资源管理](verification/ui-usability-review-2026-12-12.md#L235) | [44](#issue-44)、[25](#issue-25) | 能否查明和撤销临时授权列 P1，普通资源配置入口列 P2 |
| [12 · 通知](verification/ui-usability-review-2026-12-12.md#L258) | [21](#issue-21) | 跨会话残留成立。输入框保存状态、项目反馈和普通通知应分别处理 |
| [13 · 图片](verification/ui-usability-review-2026-12-12.md#L277) | [35](#issue-35) | 从 P2 提至 P1。截图既影响任务发起，也影响跨端复查和交付 |
| [14 · 搜索](verification/ui-usability-review-2026-12-12.md#L296) | [45](#issue-45)、[14](#issue-14) | 已能预览定位。缺少同一条消息内多次匹配的导航和长文本续读 |
| [15 · 离线演示](verification/ui-usability-review-2026-12-12.md#L314) | [46](#issue-46) | 有替代入口，建议尽快修正首次引导并加入命令可用性检查 |

### 其余 19 条观察的去向

按[第二份报告的清单顺序](verification/ui-usability-review-2026-12-12.md#L357)对应，重叠内容不重复计数。

| 原清单行序 | 归并位置 |
| --- | --- |
| 1–5 | [流式排版、代码高亮](#issue-47) · [文件预览上限和跳转](#issue-32) · [顶栏、抽屉关闭](#issue-20) |
| 6–10 | [继续会话的入口](#issue-42) · [控件禁用说明](#issue-36) · [问题卡回车](#issue-22) · [恢复列表的修改编号](#issue-30) · [启动输入](#issue-48) |
| 11–15 | [外部编辑快捷键](#issue-40) · [侧聊历史](#issue-11) · [轨迹隐私](#issue-06) · [授权名称](#issue-24)与[任务名称](#issue-41) · [依据历史](#issue-15) |
| 16–19 | [供应商管理](#issue-49) · [预设切换等待](#issue-50) · [演示模型标识](#issue-46) · [空会话和日期](#issue-42) |

[返回问题索引](#index)

<a id="tests"></a>

## 回归测试与未验证范围

以下结果来自首轮审查，保留用于定位当时的测试差异。本版没有重跑这些测试，统计也不表示 50 项建议已经通过验收。

| 检查 | 结果 | 对结论的影响 |
| --- | --- | --- |
| 第一组自动化测试 | 41 个文件，347 通过、1 失败、1 跳过 | 失败涉及普通美元符号输入，跳过项涉及终端沙箱长日志、非零退出和停止后台任务 |
| 第二组自动化测试 | 13 个文件，100 通过 | 两组合计 447 通过、1 失败、1 跳过 |
| 浏览器工作台端到端脚本 | 前 14 项通过，随后因找不到切换前的会话而中断 | 整套脚本未跑完，中断后的项目不能据此判定通过 |
| 单独运行会话控制检查 | 6 项通过 | 只覆盖该组操作，不能替代完整流程 |

### 需要单独跟进的两处测试差异

1. **普通文本输入的检查时机。** [输入测试](../packages/workflow-agent/test/skill-input.test.ts#L166) 期望 `${HOME}/project` 在输入事件之后已经写入 `userTask`。[测试辅助程序](../packages/workflow-agent/test/host-worker.ts#L352-L368) 只触发输入事件，实际还涉及[终端提交处理](../packages/workflow-agent/src/tui/extension.ts#L198-L200)和[运行时更新](../packages/workflow-agent/src/runtime/host.ts#L513-L525)。补测完整发送时，本机模拟模型收到了原文。建议把输入解析和提交后状态分别断言。这个失败不能用来证明普通变量会丢失，也不影响 [17](#issue-17) 中错误技能名导致草稿丢失的实测结果。
2. **空白会话是否保留。** 脚本[新建会话后才发消息](../packages/workflow-agent/scripts/gui-e2e.ts#L1597-L1618)，随后[要求列表中仍有切换前的会话](../packages/workflow-agent/scripts/gui-e2e.ts#L1765-L1774)。[历史记录逻辑](../packages/workflow-agent/src/gui/history.ts#L133-L151)会过滤未使用的空会话。建议先为切换前的会话写入一条可识别的测试消息，再验证切回。空会话保留规则另设一项检查，避免把过滤空会话误报成有内容的历史丢失。

### 仍需真实环境复核

- 未用真实订阅账号完成授权，未调用付费模型。首次登录检查覆盖入口和选项，模型错误与请求顺序使用本机模拟服务验证。
- 未覆盖 Windows、其他浏览器的完整操作、真实中文输入法跨页切换和读屏软件。尤其是 [16](#issue-16)，应先用真实输入法验证，再评估出现频率。
- 未做真实用户访谈、完成率统计或生产数据分析。优先级依据误操作后果、恢复成本和替代路径制定，属于处理建议。

[返回问题索引](#index)
