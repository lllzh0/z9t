# TUI 与 GUI 复查交接 · 2026-12-28

复查时记录的 14 项问题已在本地修复并补入定向回归。按编号查看[第一批 R1–R3](#batch-1-retest)、[第二批 R4–R9](#batch-2-retest)和[第三批 R10、R11、S1–S3](#batch-3-retest)的复测记录。原始场景表保留复查时的判断。

审查基线为 [main 的 34424a2caf](https://github.com/lllzh0/z9t/commit/34424a2caf85cf57c3079f2e8169f3952a83843c)，[对照改动前的 d42999bd75](https://github.com/lllzh0/z9t/compare/d42999bd75...34424a2caf)。下文源码链接固定在复查版本，接手时先用 `git status -sb` 和 `git log -1 --oneline` 核对当前版本。如果相关代码已经改变，先按复现步骤检查现状。

前一轮对照了 [DeepSeek Harness 开源快照](https://github.com/deepseek-ai/deepseek-harness/tree/a27af8b2726eccfcbdbffc1c79b5100248bb81bc) 和 [ZCode 开源部分](https://github.com/zai-org/ZCode/tree/82a618d43999f50b22115cfba5d602ec2c6b9e8b)。沿用当时的 13 个用户场景，其中 5 项达到核心验收条件，8 项仍有缺口或新增风险。下面将同一根因合并、不同修复拆开，共 11 项功能与体验问题（R）和 3 项界面与工程问题（S）。

## 接手顺序

| 批次 | 待处理 | 重点验收 |
| --- | --- | --- |
| [第一批](#batch-1) | R1–R3，共 3 项 | 预览与实际发送一致，备用配置不阻断旧会话，编辑保留原连接能力 |
| [第二批](#batch-2) | R4–R9，共 6 项 | 编辑可取消、引用可复核、计划版本准确、确认前能看见发送目标 |
| [第三批](#batch-3) | R10、R11、S1–S3，共 5 项 | 手动终端的输入与权限一致，弹窗层级正确，两端展示同一组连接能力 |

P1 建议下次发布前解决。P2 会打断工作或导致误操作。P3 是维护建议。每项先用临时数据复现，再把失败条件写成回归测试。复测记录保留问题编号、修复提交、测试命令与结果、未验证环境。已有测试和需要新增的检查见[复测方法](#checks)。

<a id="batch-1-retest"></a>

## 第一批复测记录

修复位于本地工作区，尚未提交。下文的原始场景表和复现记录保留复查时的结论。

- **R1** 虚拟终端预览后取消，本地模拟服务收到 0 个请求。再次确认后收到 1 个请求，只包含普通文件的差异。工作台另测附言和二次读取，所有消息都未出现测试凭据原文。暂存与未暂存内容同时变化时，命中规则的文件整份排除。
- **R2** 默认、bare、自定义预设在新增和编辑无密钥备用连接后，都能继续原会话。变更联网权限、启用中的模型地址或禁用工具仍会阻止恢复。旧版签名若已包含备用项，需要原配置能还原该签名。
- **R3** 用目录模型只调低最大输出，保存后原 API 协议、图片输入和推理能力均保留。终端和工作台确认页显示继承来源与参数变化，取消时保留旧配置。

在仓库根目录运行以下定向检查。Windows 下使用隔离配置、本地模拟服务、虚拟终端和工作台 DOM。仍需在真实终端与 Edge 中复核交互，未调用外部模型。

```powershell
bun --no-env-file test ./packages/workflow-agent/test/review.test.ts ./packages/workflow-agent/test/gui-worker.test.ts -t 'review omits a sensitive|review removes credential markers|review sends a frozen diff|Git review checks|committed branch changes can be reviewed'
bun --no-env-file test ./packages/workflow-agent/test/diff.test.ts ./packages/workflow-agent/test/gui-workbench.test.ts -t 'one sensitive stage|review confirmation shows|Git base and file'
bun --no-env-file test ./packages/workflow-agent/test/preset-host.test.ts ./packages/workflow-agent/test/gui-workbench-settings.test.ts -t 'saving and editing an inactive|resume accepts pre-upgrade|startup settings keep older'
bun --no-env-file test ./packages/workflow-agent/test/model-connections.test.ts ./packages/workflow-agent/test/gui-model-login-panel.test.ts ./packages/workflow-agent/test/model-controller.test.ts
```

<a id="batch-2-retest"></a>

## 第二批复测记录

以下修复在本地工作区，尚未提交。每项沿用原问题编号，原始复现步骤见[第二批](#batch-2)。

| 编号 | 已验证的行为 |
| --- | --- |
| R4 | 模拟控制权转移后，最近请求和暂停消息的文字仍在，替换第二张图片后保存顺序正确。切换会话再返回可找回原编辑稿。另一窗口替换原消息时只能复制、另存图片或放弃本页修改。 |
| R5 | 独立编辑两条暂停项中的第一条，取消后原位置、两张图片、主草稿和光标保持原样。保存后仍暂停，发送被拒时保留原项，接收后移除。 |
| R6 | 同一比较基准下保留筛选。改变基准时，取消会回到原基准，保留和清空会分别按选定的排除范围重新请求预览。 |
| R7 | 相同时间和大小下等长替换会拦截发送。可核对当前位置、更新引用或保留历史摘录，选择后仍需手动发送。覆盖刷新恢复与跨页中文选段。 |
| R8 | 计划 A 提交后，追问、拒绝和解释均保留 A。明确提交 B、再次追问并重启后，仍仅允许核对并启动 B 一次。终端测试还覆盖请求被拒后继续只读。 |
| R9 | 40 列虚拟终端可滚动核对完整地址和凭据环境变量名。取消时本机服务收到 0 次请求，确认后只收到 1 次模型列表请求。工作台 DOM 覆盖成功和失败后手填型号。 |

在仓库根目录复跑以下定向用例。工作台采用模拟控制权事件、DOM 和本机工作进程。终端队列使用独立编辑器和虚拟终端。Windows 跳过两个依赖 PTY 的中断用例和一个终端计划审阅用例。真实终端按键、真实浏览器双窗口接管和实际服务推理待实机核对。

```powershell
bun --no-env-file test ./packages/workflow-agent/test/gui-workbench.test.ts -t 'sent prompt edit|changed sent prompt|editing a paused image|a replaced pause|a tab keeps|Git base and file|quoted file selection|later UTF-8|submitting the latest reply|plan review preserves'
bun --no-env-file test ./packages/workflow-agent/test/ink-queue.test.ts ./packages/workflow-agent/test/ink-interrupt.test.ts
bun --no-env-file test ./packages/workflow-agent/test/ink-acceptance.test.ts -t 'review a plan before sending an approved version'
bun --no-env-file test ./packages/workflow-agent/test/commands.test.ts ./packages/workflow-agent/test/gui-worker.test.ts -t 'versioned plans reject|a refused plan stays|effort and plan commands'
bun --no-env-file test ./packages/workflow-agent/test/model-connections.test.ts ./packages/workflow-agent/test/gui-model-login-panel.test.ts -t '40-column|browser discovery'
bun --no-env-file test ./packages/workflow-ui-protocol/test
```

<a id="batch-3-retest"></a>

## 第三批复测记录

本批改动在本地工作区，尚未提交。原始复现步骤见[第三批](#batch-3)。

| 编号 | 已验证的行为 |
| --- | --- |
| R10 | Windows 工作进程启动一条只读一行并回显的命令。进入计划模式后暂停输入，日志和停止操作仍可用。退出后显式确认恢复原进程，保留草稿，单独发送后只收到一次回显。切换授权再切回，旧进程仍拒绝输入。 |
| R11 | 待执行命令绑定目录、会话、运行代次、授权方式及授权版本。关闭终端、直接切到项目再返回、切计划、授权往返或控制权转移后须重新核对。服务拒绝旧版本、旧目录、旧窗口令牌和过期会话。 |
| S1 | Edge 在 360 和 1440 像素宽度分别检查明暗主题。实际预览弹窗背景不透明，计划、命令日志和草稿用临时元素检查实际主题计算色。 |
| S2 | 同一组视口和主题下，本地预览和模型连接弹窗分别用 Esc、关闭按钮退出。弹窗打开时强制重绘工作台，关闭后保留下层面板并回到新渲染的打开按钮。 |
| S3 | 服务返回编辑、设为默认和读取模型列表的可用性。40 列终端和工作台共用列表请求目标与不可用原因。测试覆盖支持读取、仅可手填、缺凭据和目录默认地址，取消时本地模拟服务收到 0 次请求。旧连接若使用外部 HTTP 地址或旧凭据文件，两端都禁用编辑和读取列表。服务拒绝将旧凭据文件连接设为默认，并保留原启动配置。 |

在仓库根目录执行以下检查。Edge 脚本需先将 `MY_AGENT_TEST_BROWSER` 指向浏览器可执行文件。

```powershell
bun --no-env-file test ./packages/workflow-agent/test/processes.test.ts -t 'leaving plan mode requires'
bun --no-env-file test ./packages/workflow-agent/test/gui-worker.test.ts -t 'user terminal worker rejects'
bun --no-env-file test ./packages/workflow-agent/test/gui-server.test.ts -t 'read-only windows may'
bun --no-env-file test ./packages/workflow-agent/test/gui-workbench.test.ts -t 'terminal review expires|terminal input pauses|terminal log'
bun --no-env-file test ./packages/workflow-agent/test/model-connections.test.ts ./packages/workflow-agent/test/gui-model-login-panel.test.ts ./packages/workflow-ui-protocol/test/protocol.test.ts
bun run --cwd packages/workflow-web build
bun --no-env-file packages/workflow-agent/scripts/gui-e2e.ts --dialogs
```

2026-12-29 复查时，直接从终端切到项目再返回，首次点击曾发出 1 次运行请求。修复后首次点击只显示核对信息，启动请求为 0。终端与控制权检查 7 项通过，连接与协议检查 75 项通过。Edge 覆盖 4 组主题配色和 16 组弹窗交互。窗口交接用模拟工作台和两个真实 WebSocket 客户端验证。真实浏览器双窗口接管、非 Windows 进程和外部模型服务推理待核对。

## 13 个原始场景的验收结果

“通过”表示本轮验证了原目标的核心路径。既有能力、有意保留的限制和后续产品建议分开说明。TUI 指交互终端，GUI 指浏览器工作台。

| 原编号 | 核心目标 | 本轮判断 | 证据与剩余问题 |
| --- | --- | --- | --- |
| 01 | 发送审查前看清范围 | 有缺口 | 空差异、取消、预览后文件变化均有保护。TUI 有一类内容预览时遮住，确认后按原文发送。见 R1。 |
| 02 | 找回已付费的审查 | 通过 | 模拟刷新失败仍可读旧报告，实际切换和重启后记录仍在。按原会话文件重启可读报告，未增加请求。每次最多显示近期 20 份，界面标注旧版本。 |
| 03 | 暂停、换图、切走 | 有缺口 | GUI 换第二张图、取消和主草稿隔离通过。编辑途中失去控制权会丢未保存修改。TUI 没有等价取消。见 R4、R5。 |
| 04 | 比较本地分支、筛选文件 | 有缺口 | 干净工作区比较 main 的用例通过，选中和排除内容符合预期。换比较对象仍会继承旧排除项。见 R6。 |
| 05 | 复制、修改上一条、分支 | 有缺口 | 短答复制、附件重发、取消后保留主草稿和分支后不自动发送通过。窗口被接管时编辑稿消失。见 R4。 |
| 06 | 组合引用并核对内容 | 有缺口 | 路径和会话只插入文字，摘录可单独移除。等长替换并保留时间时，旧摘录仍被发出。见 R7。 |
| 07 | 从旧轮次开分支、单独恢复文件 | 通过 | 真实终端选择旧回复后，后续轮次未带入，手改文件不变。取消恢复未写文件。命令、Git 和外部操作仍需另行核对。 |
| 08 | 先改计划再按版本执行 | 有缺口 | 重启保留多个版本，旧版和重复确认会被拒。普通追问也会成为唯一可执行的新版本。见 R8。 |
| 09 | 知道按键后果、重复开启计划不反转 | 通过 | 两端有运行时操作提示和状态查询。默认 Enter 仍分别用于终端引导、工作台排队。浏览器可改键，未见专门的首次跨端提醒，属后续优化。 |
| 10 | 按正文找旧会话 | 通过 | 实际输入仅见于历史正文的词，能看到片段、标题、时间并二次确认。55×16 下确认页顶端会被挤出，上一页仍能核对。 |
| 11 | 自建模型配置和恢复 | 有缺口 | 可保存、探测和手填。备用配置影响旧会话，编辑会覆写继承值，窄终端看不全探测目的地。见 R2、R3、R9。 |
| 12 | A 运行时给 B 起草 | 通过 | F2 起草、GUI 返回 A 处理请求、等待后台结束、跨窗口草稿冲突用例通过。TUI 限本次进程，GUI 需明确保存才能写入目标会话。同目录仍禁止两个会话并发写文件。 |
| 13 | 用户复跑、输入、摘录、预览 | 有缺口 | 新增手动执行与可编辑日志。模式切换后输入失效，确认未绑定权限，本地预览有弹窗问题。见 R10、R11、S1、S2。 |

<a id="batch-1"></a>

## 第一批 · 保护发送内容和已有配置

R1 可独立处理。R2 与 R3 都会改连接管理，建议共用一套旧配置样例，分别验证新增备用项和编辑已有项。不要通过关闭整个会话兼容检查或要求用户删除历史来绕开问题。

### R1 · P1 · 01 · 终端预览与实际传出内容不同

**真实终端和本地模型复现。** 在普通源码文件写入符合遮盖规则的假标记。打开 `/review` 的完整差异，界面显示 `[REDACTED]`，未见原文，请求为 0。返回并确认后，本地模型收到 1 次请求，其中包含原始标记。没有使用真实密钥。不能据此推断真实用户已经发生泄露。

[终端预览](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/tui/review.ts#L12)对显示正文做了遮盖，[发送端](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/review/runner.ts#L172)直接序列化原始快照。[快照校验](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/review/diff.ts#L272)可以拦住文件变化，但这两个步骤使用了不同的文本。原审查实现已有原文发送行为，本次新增的预览会让人误以为内容已被移除。

**建议** 两端从同一份最终发送内容生成预览和确认标识。补丁、逐文件差异、附言和后续读文件都需要一致的保护。发现疑似敏感内容时默认排除对应文件，或让用户单独核对。验收时检查模拟服务实际收到的全部消息，不能只看界面中的遮盖符。

### R2 · P1 · 11 · 只存备用连接，旧会话就无法恢复

**真实会话加载复现。** 分别建立默认 legacy 和 bare 预设会话，关闭后均可重新打开。保存一个没有密钥、没有启用的备用连接，主模型未变，再打开同一个会话，两者都报“恢复配置与旧会话不一致”。默认会话在影响列表中为 0，无法核对数也为 0。原记录仍在磁盘，未发现被删除。

[保存备用连接](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/models/connections.ts#L241)修改了配置。[恢复校验](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/runtime/resources.ts#L37)将完整配置计入签名，只对少数启动偏好作例外。[预设编译](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/presets/presets.ts#L206)复制了这部分数据。[依赖扫描](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/models/connections.ts#L78)又跳过缺少 runtime 的记录，而[默认会话](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/runtime/session-snapshot.ts#L28)恰好不写这个字段。

**建议** 只对影响实际运行的配置做兼容校验，兼容已保存的旧签名，保留工具和权限检查。保存前按同一规则预告受影响会话。回归覆盖默认、内置和自定义预设的新增、编辑备用项及重启恢复。

### R3 · P1 · 11 · 修改输出长度可能顺带改掉通信协议和能力

**用真实目录数据和配置保存逻辑复现。** 选用目录里的 anthropic/claude-fable-5，旧配置保留自建地址和长度限制，协议、图片和推理能力沿用目录。原值为 anthropic-messages、支持图片、支持推理。管理接口返回空协议和两个 false。模拟表单按默认值提交，仅主动调低最大输出，实际保存为 openai-completions、仅文字、关闭推理。未请求远端服务。

[实际运行](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/models/controller.ts#L210)会继承目录能力，[编辑数据](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/models/connections.ts#L27)只看显式字段。[GUI](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-web/src/connection-dialog.ts#L32)和[TUI](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/tui/connections.ts#L35)缺少当前协议时都容易选到第一个选项，[保存](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/models/connections.ts#L133)再写成显式值。

**建议** 复用运行时解析结果，显示“继承自模型目录”，只写用户修改的字段。确认页单列协议、地址和能力的变化。验收只调长度后，实际运行协议及输入能力应保持原样。

<a id="batch-2"></a>

## 第二批 · 保住编辑稿和用户选择

先处理 R4、R5 的取消与恢复，再验证 R6、R7 的范围变化和内容变化。R8 需要两端共用同一个计划版本判定。R9 复用第一批保留下来的连接信息。

### R4 · P2 · 03、05 · 工作台失去控制权时丢失编辑稿

**模拟工作台复现。** 主输入框保留 MAIN，分别编辑暂停消息和已发送请求。模拟另一个窗口接管再交还，主草稿仍在，两种编辑框重新打开都只剩原文。已保存的原消息没有损坏，丢的是尚未保存的修改。测试直接验证了文字，[编辑缓存](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-web/src/paused-editor.ts#L12)中的换图也会随同一对象被清空，这是源码推断。

[渲染时直接清空编辑对象](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-web/src/main.ts#L4164)。建议失去控制时保留当前标签页的临时副本并转为只读。重新接管后核对会话、消息和原版本，冲突时允许复制或放弃，禁止自动重发。用两个窗口交替接管，验收换掉第二张图后仍可恢复编辑。

### R5 · P2 · 03 · 终端暂存能腾出输入框，但不能取消并还原暂停消息

**源码确认。** 先暂存主草稿，再恢复暂停项。[菜单只提供恢复](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/tui/ink-queue.ts#L91)，[恢复时移出列表](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/tui/ink-queue.ts#L120)，再[放到普通编辑器](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/tui/ink-queue.ts#L168)。改错后没有“取消并回到原暂停项”，取回主草稿又要求空输入框。进程退出也会丢失内存暂存，界面已说明这一点。

**建议** 编辑期间保留原消息和原队列位置。提供“保存并保持暂停”“取消编辑”，确认发送或丢弃后再移除。用主草稿加两张图、两条暂停消息，检查取消前后文字、图片顺序与队列位置。

### R6 · P2 · 04 · 重新选择比较基准仍继承上一次排除项

**模拟工作台复现。** 在未提交差异里排除 a.ts，再将基准改为 main 并刷新。第二次请求仍携带 a.ts 的排除规则。界面列出了已排除文件，可以手动恢复。风险是用户开启另一轮审查时漏掉关键文件，不是文件被意外多发。

[排除项保存在面板状态](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-web/src/main.ts#L12012)，[构建下一次请求](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-web/src/main.ts#L4968)时沿用。建议区分“同一范围刷新”和“开始新的比较”。改变基准时明确询问是否沿用排除，并在确认按钮旁显示排除数量。切勿静默重新加入用户曾刻意排除的文件。

### R7 · P2 · 06 · 文件内容已变，旧摘录仍能发出

**模拟工作台复现。** 从 notes.ts 选取 OLD-X，发送时让文件预览返回 NEW-X，路径、大小、修改时间不变。工作台仍创建了含 OLD-X 的发送请求。通常编辑会改变时间，因此这是同步工具保留时间、时间精度不足或文件替换等条件下的缺口。

[引用仅保存路径、时间和大小](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-web/src/main.ts#L3046)，[发送前](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-web/src/main.ts#L3088)拿到新正文却只核对上述信息。建议保存预览内容的版本标识或选区和上下文，变化时允许查看差异、更新或明确保留历史摘录。保留其余引用和草稿。

### R8 · P2 · 08 · 普通追问变成唯一可执行的计划

**两个预设、真实会话和重启复现。** 计划模式下第一轮返回“步骤一 检查项目，然后修复界面”，第二轮返回“需要同时修复两端吗？”。两条被登记成第 1、2 版，重启后仍为第 2 版，执行提示能以问句生成，第 1 版则不再允许确认。测试只生成提示，未要求模型执行文件操作。用户仍需点击确认，未发现自动越过写入审批。

[每次回答结束时记录](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/runtime/host.ts#L527)，[登记](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/runtime/plan-documents.ts#L18)只要求是完整文字答复，[执行](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/runtime/plan-documents.ts#L62)只认最新版本。建议明确“将此回复设为待审计划”，或使用明确的计划提交动作。追问和反馈保留为聊天，只有提交修订版才使上一版失效。补测问句、拒绝、解释和完整方案混排。

### R9 · P2 · 11 · 窄终端确认探测时无法核对目标地址

**40 列真实终端复现。** 使用长连接名运行 `z9t connections`，详情标题只剩连接名前半段。选择获取模型列表，确认标题只显示“使用对应凭据读取模型列表，不发起推理 ·…”。测试停在确认前，没有向外部服务发请求。

[地址被放到标题末尾](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/tui/connections.ts#L99)，[启动向导](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/tui/connections.ts#L183)使用的[选择器](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/tui/ink-picker.ts#L98)会折叠换行并截成一行。建议用可滚动预览显示完整协议、主机、端口、路径和凭据变量名，核对后再确认。另需在连接管理里明确区分配置可读、模型列表可读、推理已验证。当前可列模型、可手填，未见独立的主动推理验证步骤。

**验证范围**　模型列表探测与真实推理分开验证。列不到模型时要能手填。若未来增加实际推理测试，需用户主动触发并事先说明可能产生费用。

<a id="batch-3"></a>

## 第三批 · 处理终端权限和界面一致性

R10 和 R11 一起检查正在运行的进程与尚未启动的命令，避免自动重跑。S1、S2 需要真实浏览器验证。S3 是消除重复判断的建议，可随连接管理调整一并处理。

### R10 · P2 · 13 · 切换计划模式后命令仍在等输入，用户无法继续

**工作台模拟加真实进程复现。** 在临时工作区启动只读一行并回显的命令。开启计划后，输入按钮仍可点，服务拒绝输入。退出计划后再次输入，服务仍拒绝并要求重启命令。任务可能已执行了若干步骤，重启会重复副作用。

[切换计划](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/gui/worker.ts#L1581)会[更新终端授权版本](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/policy/policy.ts#L149)，[进程输入](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/processes/supervisor.ts#L292)仍持有旧版本，[前端](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-web/src/user-terminal.ts#L58)只看进程是否在运行。建议进入只读时暂停输入。退出后若权限不变，允许明确重新授权原进程。确实不能恢复时，在切换前告知，切换后禁用输入并提供停止操作。

### R11 · P2 · 13 · 运行命令的待确认状态没有绑定授权模式

**模拟工作台复现。** 手动授权下点“核对并运行”，关面板，模拟授权切换为完整授权，再打开终端。按钮仍是“确认在本机执行”，下一次点击直接提交 terminal.run。此时提示已显示完整授权。没有自动执行，也没有证据表明可以绕过切换完整授权所需的独立确认。

[待确认值只保存命令字符串](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-web/src/main.ts#L8939)，[真正执行](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/processes/supervisor.ts#L162)按当时的权限选择执行环境。建议将目录、会话、命令和授权版本一起绑定。任一变化均回到核对步骤，服务也核对版本。验收覆盖手动转完整、切回手动和换窗口。

### S1 · P2 · 13 · 真实 Edge 中本地预览背景透明

[新增样式](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-web/src/styles.css#L2701)用了未定义的 `--surface`。实际打开本地页面，Edge 计算出的弹窗背景为 rgba(0, 0, 0, 0)，标题和提示可能与底层内容重叠。计划面板、终端日志、预览草稿也引用同一变量。若干新增圆角、遮罩色直接写死，违反仓库统一主题变量的要求。建议复用已有面板色、圆角和遮罩变量，增加浅色、深色和窄屏断言。直接测到透明的是本地预览弹窗。

### S2 · P2 · 13 · Esc 先关闭下层面板

**真实 Edge 复现。** 终端打开本地网址后，按一次 Esc。预览弹窗仍是打开状态，底下的终端已关闭。[全局键盘处理](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-web/src/main.ts#L12126)没有识别[原生弹窗](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-web/src/user-terminal.ts#L30)，[先关闭了面板](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-web/src/main.ts#L12188)。连接管理同样使用原生弹窗，存在类似风险，未单独按键复现。建议顶层弹窗先处理 Esc，关闭后焦点回到打开它的控件。

### S3 · P3 · 11 · 多处各自判断模型服务能力

**维护建议。** [服务层](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/models/connections.ts#L149)、[终端](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-agent/src/tui/connections.ts#L95)和[工作台](https://github.com/lllzh0/z9t/blob/34424a2caf85cf57c3079f2e8169f3952a83843c/packages/workflow-web/src/connection-dialog.ts#L20)重复列出能获取模型列表的协议。当前三处没有发现不同的协议清单。建议由服务统一返回可用操作和不可用原因，避免以后出现一端能点、另一端拒绝。

**验收**　对支持探测、需要手填、缺凭据三类连接分别打开终端和工作台。可用操作和不可用原因应一致，列出模型仍需用户确认。

<a id="checks"></a>

## 复测方法

从仓库根目录执行。先读[项目约定](../../AGENTS.md)和[两端操作说明](../workflow-agent-daily-use.md)。用临时工作目录、隔离的数据目录和本地模拟服务。用假标记核对请求正文，避免把真实密钥或会话内容写进测试和日志。

### 现有回归入口

以下命令用于接手后重跑，测试数只对应下方历史记录。新增用例前，原有测试全部通过也不能证明 14 项已解决。

```sh
# 第一批及 R9、S3 的审查、连接和会话兼容检查
bun --no-env-file test ./packages/workflow-agent/test/review.test.ts ./packages/workflow-agent/test/model-connections.test.ts ./packages/workflow-agent/test/gui-model-login-panel.test.ts ./packages/workflow-agent/test/resume.test.ts

# 编辑、暂停、计划、终端输入和跨会话操作
bun --no-env-file test ./packages/workflow-agent/test/gui-workbench.test.ts ./packages/workflow-agent/test/gui-paused-persistence.test.ts ./packages/workflow-agent/test/gui-worker.test.ts ./packages/workflow-agent/test/processes.test.ts
bun --no-env-file test ./packages/workflow-agent/test/ink-acceptance.test.ts ./packages/workflow-agent/test/ink-interrupt.test.ts

# 共享协议和工作台回归
bun --no-env-file test ./packages/workflow-ui-protocol/test ./packages/workflow-web/test
git diff --check
```

浏览器检查见[自动化步骤](local-gui-automated-checks.md)与[人工清单](local-gui-manual-checklist.md)。运行 [gui-e2e.ts](../../packages/workflow-agent/scripts/gui-e2e.ts) 时将 `MY_AGENT_TEST_BROWSER` 指向本机 Chromium 系浏览器可执行文件。未启用浏览器时，只能报告实际运行的检查。

### 按原场景复核

| 问题 | 建议验证位置与完成条件 |
| --- | --- |
| R1 | 在真实终端确认前后分别统计本地模拟服务请求。取消为零次，确认后所有发出的文本与预览一致，排除项不能通过额外读取带回。 |
| R2、R3 | 保留旧版配置及会话样例。分别用 legacy、bare 和自定义预设关闭再恢复。比较保存前后实际协议、输入和推理能力。另测不兼容的资源变动仍被拒绝。 |
| R4、R5 | 两窗口接管、终端暂存和取消均检查主草稿、两张图片、暂停队列顺序以及模型请求数。 |
| R6、R7 | 先排除文件再换基准，另测文件等长替换且时间相同。检查实际发送的差异及摘录，确认用户能选择保留或更新。 |
| R8 | 方案 A、追问、修订 B、重启、确认、拒绝重试。追问不占版本，旧版本不可代替新版，审批仍生效。 |
| R9、S3 | 用 40 列终端和工作台核对同一连接。用户能看到完整目标，取消不发请求。 |
| R10、R11 | 用只读取一行并回显的临时进程，切换计划和授权方式。确认输入控件与服务行为一致，过期确认不能直接启动，命令不被重复执行。 |
| S1、S2 | 真实浏览器下检查明暗主题和窄屏。依次打开终端、预览，按一次 Esc 只关闭预览，焦点回到打开按钮。另测设置中的连接弹窗。 |

## 复查时的证据与边界

- macOS，使用项目本地模拟模型。重新运行 7 个文件中 291 项工作台、模型、审查和暂停消息相关测试，真实终端 11 项，含 Microsoft Edge 的端到端脚本 137 项，均通过。覆盖范围有重叠，未把它们当作 439 个独立用户场景。
- 额外使用真实终端、工作台模拟页面、临时 Git 仓库、本地模型请求记录、进程输入、会话重启和 Edge 弹窗实测。模拟页面能证明前端产生了什么请求，不能单独证明服务已执行。完整授权测试只在隔离目录运行读一行并回显的本地测试命令。
- 原复查未改项目源码。本次交接仅整理文档。未验证 Windows、真实付费服务、真实网络中断、所有输入法和其他浏览器。连接管理的继承值测试使用真实本地目录和保存逻辑，按表单默认值构造请求，没有对线上服务试发。
- 本轮没有把支持多会话同时写代码、全屏终端程序或内置通用浏览器列为未达标。原报告先要求安全起草和一次测试失败后的复跑反馈，这些更重的能力留待独立产品决策。
