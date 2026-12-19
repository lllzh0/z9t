import "@material/web/button/filled-button.js";
import "@material/web/button/filled-tonal-button.js";
import "@material/web/button/outlined-button.js";
import "@material/web/button/text-button.js";
import "@material/web/chips/assist-chip.js";
import "@material/web/dialog/dialog.js";
import type { MdDialog } from "@material/web/dialog/dialog.js";
import "@material/web/focus/md-focus-ring.js";
import "@material/web/icon/icon.js";
import "@material/web/iconbutton/filled-icon-button.js";
import "@material/web/iconbutton/icon-button.js";
import "@material/web/progress/linear-progress.js";
import "@material/web/ripple/ripple.js";
import "@material/web/slider/slider.js";
import type { MdSlider } from "@material/web/slider/slider.js";
import "@material/web/textfield/outlined-text-field.js";
import type { MdOutlinedTextField } from "@material/web/textfield/outlined-text-field.js";
import { applyMaterialTheme, systemDark } from "./material-theme";

// Clickable workbench prototype with local fixture data and simulated replies.
const app = document.querySelector<HTMLElement>("#app")!;
const dialog = document.querySelector<MdDialog>("#dialog")!;
const feedback = document.querySelector<HTMLElement>("#feedback")!;
const destinations = [
	{ id: "chat", label: "会话", icon: "chat_bubble" },
	{ id: "project", label: "项目", icon: "lists" },
	{ id: "files", label: "文件", icon: "folder_open" },
	{ id: "settings", label: "设置", icon: "settings" },
] as const;
type Destination = (typeof destinations)[number]["id"];
type Message = { role: "user" | "agent"; text: string };
type Conversation = { draft: string; messages: Message[]; queued: string[]; attachments: string[] };
const sessions = [
	{ title: "工作台界面优化", time: "14:32", preview: "整理会话导航与输入区" },
	{ title: "排查模型登录流程", time: "11:06", preview: "检查首次授权与错误提示" },
	{ title: "整理项目记忆", time: "昨天", preview: "核对规则文件的加载范围" },
	{ title: "Windows 安装回归", time: "昨天", preview: "复查启动脚本与终端输入" },
];
const files = [
	{
		name: "main.ts",
		path: "packages/workflow-web/src/main.ts",
		added: 26,
		removed: 8,
		icon: "code",
		diff: [
			"@@ workbench layout @@",
			"- const panelMode = 'overlay';",
			"+ const panelMode = layout.detailsVisible ? 'inline' : 'dialog';",
			"+ return renderWorkbench({ panelMode, navigation, composer });",
		],
	},
	{
		name: "styles.css",
		path: "packages/workflow-web/src/styles.css",
		added: 48,
		removed: 19,
		icon: "description",
		diff: [
			"@@ app surface @@",
			"- background: #ffffff;",
			"+ background: var(--md-sys-color-surface);",
			"+ border-radius: var(--md-sys-shape-corner-large);",
		],
	},
];
const modelChoices = ["DeepSeek V4.1 Flash", "GPT-5.4", "Claude Sonnet 4.6"];
const compactModelNames = ["V4.1 Flash", "GPT-5.4", "Sonnet 4.6"];
const effortLabels = ["自动", "低", "高", "最高"];
const approvalModes = ["手动授权", "自动授权", "完整授权（无沙箱）"];
const conversations = new Map<number, Conversation>();
const mobile = window.matchMedia("(max-width: 743px)");
let active: Destination = "chat";
let sessionIndex = 0;
let dark = systemDark.matches;
let model = modelChoices[0]!;
let effort = 2;
let approvalMode = approvalModes[1]!;
let accepted = false;
let approval: "allowed" | "denied" | undefined;
let running = false;
let feedbackTimer = 0;
let runTimer = 0;

function conversation(): Conversation {
	let current = conversations.get(sessionIndex);
	if (!current) {
		current = { draft: "", messages: [], queued: [], attachments: [] };
		conversations.set(sessionIndex, current);
	}
	return current;
}

const esc = (text: string) =>
	text.replace(
		/[&<>"']/g,
		char =>
			({
				"&": "&amp;",
				"<": "&lt;",
				">": "&gt;",
				'"': "&quot;",
				"'": "&#39;",
			})[char]!,
	);
const icon = (name: string, slot = "") =>
	`<md-icon${slot ? ` slot="${slot}"` : ""} aria-hidden="true">${name}</md-icon>`;
const iconButton = (action: string, name: string, title: string) =>
	`<md-icon-button type="button" data-action="${action}" aria-label="${title}" title="${title}">${icon(name)}</md-icon-button>`;
const effects = "<md-ripple></md-ripple><md-focus-ring></md-focus-ring>";

function navigation() {
	return `<nav class="navigation surface-container" aria-label="主导航">${destinations
		.map(
			item => `
		<button type="button" class="destination" data-action="destination" data-value="${item.id}"
			${active === item.id ? 'aria-current="page"' : ""}>
			<span class="destination-icon"><md-ripple></md-ripple>${icon(item.icon)}</span>
			<md-focus-ring></md-focus-ring><span>${item.label}</span>
		</button>`,
		)
		.join("")}</nav>`;
}

function sessionItems(visible = sessions.map((_, index) => index)) {
	return visible.length
		? visible
				.map(index => {
					const session = sessions[index]!;
					return `<button type="button" class="session-item" data-action="session" data-value="${index}"
			${index === sessionIndex ? 'aria-current="true"' : ""}>${effects}
			${icon("chat_bubble")}<span class="session-text"><span class="session-title">${esc(session.title)}</span>
			<span class="supporting">${esc(session.preview)}</span></span><time>${session.time}</time>
		</button>`;
				})
				.join("")
		: '<p class="empty-line">没有匹配的会话</p>';
}

function sidebar() {
	return `<aside class="sessions surface-low" aria-label="会话">
		<div class="workspace-label"><span class="tile-icon">${icon("folder_open")}</span>
			<div><strong>z9t</strong><div class="supporting">本地工作区</div></div>
		</div>
		<md-filled-tonal-button class="new-session" data-action="new">${icon("add", "icon")}新建会话</md-filled-tonal-button>
		<div class="section-heading"><h2>最近会话</h2>${iconButton("search", "search", "查找会话")}</div>
		<div class="session-list">${sessionItems()}</div>
		<div class="demo-label">${icon("terminal")} 网页演示 · 示例数据</div>
	</aside>`;
}

function fileItems(short = false) {
	return files
		.map(
			(file, index) => `<button type="button" class="file-row" data-action="diff" data-value="${index}"
		aria-label="查看 ${file.name} 的差异">${effects}
		<span class="tile-icon">${icon(file.icon)}</span>
		<span class="file-name"><strong>${file.name}</strong><small>${short ? "src/" + file.name : file.path}</small></span>
		<span class="diff-count"><span>+${file.added}</span> <span>−${file.removed}</span></span>
	</button>`,
		)
		.join("");
}

function taskSummary() {
	return `<div class="task-card card">
		<div class="task-card-title"><h3>工作台界面优化</h3><span class="status-pill">${accepted ? "已验收" : "待验收"}</span></div>
		<p class="supporting">调整会话导航、输入区和任务侧栏。</p>
		<div class="checklist">
			<div>${icon("check_circle")} 会话和任务可以分开浏览</div>
			<div>${icon("check_circle")} 支持浅色和深色外观</div>
			<div class="review-line">${icon(accepted ? "check_circle" : "history")} ${accepted ? "已核对窄屏布局" : "核对窄屏布局"}</div>
		</div>
		<md-linear-progress value="${accepted ? 1 : 0.6667}" aria-label="${accepted ? "已完成" : "三项中已完成两项"}"></md-linear-progress>
		<div class="card-actions"><span class="supporting">${accepted ? "3" : "2"} / 3 项</span>
			${accepted ? "" : '<md-text-button data-action="accept">验收任务</md-text-button>'}</div>
	</div>`;
}

function inspector() {
	return `<aside class="inspector surface-low" aria-label="任务与变更">
		<h2>任务与变更</h2>${taskSummary()}
		<div class="section-heading inspector-files"><h3>本轮文件</h3><span class="supporting">2 个</span></div>
		<div class="file-list">${fileItems(true)}</div>
	</aside>`;
}

function agentHeader() {
	return `<div class="message-meta"><span class="agent-avatar">${icon("terminal")}</span><strong>z9t</strong><time>14:32</time></div>`;
}

function seedMessages() {
	if (sessionIndex !== 0)
		return sessionIndex < 4
			? `<div class="chat-user">${esc(sessions[sessionIndex]!.preview)}</div>
		<section class="chat-agent">${agentHeader()}<p>可以从下方继续这条演示会话。</p></section>`
			: '<div class="empty-chat"><h2>开始新会话</h2><p>描述你想完成的任务，或插入一个工作区文件引用。</p></div>';
	return `<div class="chat-user">先整理工作台的会话导航和输入区，保留审批、命令日志和文件变更入口。完成后给我看本轮差异。</div>
		<section class="chat-agent">
			${agentHeader()}
			<h2>工作台布局已调整</h2>
			<p>会话导航留在左侧，任务与文件变更放在右侧。输入区始终留在对话底部，窄屏可以从底部导航打开任务和文件。</p>
			<details class="activity card">
				<summary>${icon("code")}<span>读取 3 个文件，修改 2 个</span><span class="activity-state">${icon("check_circle")}完成</span>${icon("arrow_downward")}</summary>
				<div class="activity-detail">已读取工作台入口、样式与布局。示例差异可从文件列表打开。</div>
			</details>
			<md-text-button class="show-changes" data-action="overview">${icon("description", "icon")}查看本轮变更</md-text-button>
			<div class="approval card">
				<div class="approval-main"><span class="tile-icon">${icon("terminal")}</span><div>
					<h3>运行工作台测试</h3><code>bun --cwd packages/workflow-web test</code>
				</div></div>
				${
					approval
						? `<p class="supporting" role="status">${approval === "allowed" ? "示例操作已批准" : "示例操作已拒绝"}</p>`
						: `
				<div class="approval-footer"><span class="supporting">等待你的确认</span><div>
					<md-text-button data-action="deny">拒绝</md-text-button>
					<md-filled-tonal-button data-action="allow">仅本次允许</md-filled-tonal-button>
				</div></div>`
				}
			</div>
		</section>`;
}

function effortSlider(): string {
	const label = effortLabels[effort]!;
	return `<div class="effort-slider"><span>思考强度</span><md-slider id="effort-slider" aria-label="思考强度"
		min="0" max="${effortLabels.length - 1}" step="1" value="${effort}" ticks labeled value-label="${label}"></md-slider><output id="effort-label">${label}</output></div>`;
}

function composer() {
	const current = conversation();
	return `<div class="composer-region surface">
		<div class="composer card">
			${current.attachments.length ? `<div class="attachments">${current.attachments.map(name => `<md-assist-chip label="${esc(name)} ×" data-action="remove-attachment" data-value="${esc(name)}"></md-assist-chip>`).join("")}</div>` : ""}
			<md-outlined-text-field class="draft" id="draft" type="textarea" rows="2" label="给 z9t 发消息"
				value="${esc(current.draft)}" aria-label="给 z9t 发消息"></md-outlined-text-field>
			<div class="composer-toolbar">
				<div class="composer-settings">
					${iconButton("attach", "attach_file", "插入文件引用")}
					<md-assist-chip class="model-chip wide-control" label="${esc(model)}" data-action="model"></md-assist-chip>
					<md-assist-chip class="narrow-control" label="${esc(compactModelNames[modelChoices.indexOf(model)] ?? model)}" data-action="model" title="${esc(model)}"></md-assist-chip>
					${effortSlider()}
				</div>
				<div class="composer-actions">
					${running ? '<md-text-button data-action="stop">停止</md-text-button><md-filled-tonal-button data-action="steer">引导</md-filled-tonal-button>' : ""}
					<md-filled-button class="wide-control" data-action="send">${icon("send", "icon")}${running ? "排队" : "发送"}</md-filled-button>
					<md-filled-icon-button class="narrow-control" data-action="send" aria-label="${running ? "排队发送" : "发送"}" title="${running ? "排队发送" : "发送"}">${icon("send")}</md-filled-icon-button>
				</div>
			</div>
		</div>
		<div class="composer-caption"><span>${running ? "引导当前任务，普通发送会排队" : "Enter 发送 · Shift+Enter 换行"}</span><md-assist-chip label="${approvalMode}" data-action="approval-mode" title="切换示例授权"></md-assist-chip></div>
	</div>`;
}

function chat() {
	const current = conversation();
	return `<div class="chat-layout">
		<header class="content-header"><div class="content-heading">
			<p class="supporting page-context">会话 <span aria-hidden="true">/</span> z9t</p>
			<h1>${esc(sessions[sessionIndex]!.title)}</h1></div>
			${iconButton("overview", "view_sidebar", "查看任务与变更")}
		</header>
		<div class="transcript" id="transcript"><div class="transcript-inner">
			${seedMessages()}
			${current.messages
				.map(message =>
					message.role === "user"
						? `<div class="chat-user">${esc(message.text)}</div>`
						: `<section class="chat-agent">${agentHeader()}<p>${esc(message.text)}</p></section>`,
				)
				.join("")}
			${running ? '<div class="running-note"><md-linear-progress indeterminate></md-linear-progress><span>正在处理示例请求</span></div>' : ""}
			${current.queued.length ? `<p class="supporting">待发送 ${current.queued.length} 条 · ${esc(current.queued[0]!)}</p>` : ""}
		</div></div>
		${composer()}
	</div>`;
}

function secondaryPage() {
	const title = destinations.find(item => item.id === active)!.label;
	const settings = `<div class="settings-card card">
		<h2>外观</h2><div class="setting-row"><div><strong>主题</strong><div class="supporting">${dark ? "深色" : "浅色"}</div></div>
			<md-outlined-button data-action="theme">${dark ? "使用浅色" : "使用深色"}</md-outlined-button></div>
	</div><div class="settings-card card">
		<h2>会话设置</h2>
		<div class="setting-row"><div>模型<div class="supporting">${esc(model)}</div></div><md-text-button data-action="model">切换</md-text-button></div>
		<div class="setting-row">${effortSlider()}</div>
		<div class="setting-row"><div>授权方式<div class="supporting">${approvalMode}</div></div><md-text-button data-action="approval-mode">切换</md-text-button></div>
	</div>`;
	const content =
		active === "project"
			? taskSummary()
			: active === "files"
				? `<div class="file-list card">${fileItems()}</div>`
				: settings;
	return `<section class="standard-page"><header class="content-header"><div><p class="supporting page-context">z9t</p><h1>${title}</h1></div></header>
		<div class="standard-body">${content}</div></section>`;
}

function render(scrollToLatest = false) {
	app.innerHTML = `<header class="top-app-bar surface-container">
		<div class="brand"><span class="brand-mark">${icon("terminal")}</span><strong>z9t</strong><span class="app-name">工作台</span></div>
		<div class="top-actions"><span class="top-demo">网页演示</span>${iconButton("search", "search", "查找会话")}${iconButton(
			"theme",
			dark ? "light_mode" : "dark_mode",
			dark ? "切换浅色主题" : "切换深色主题",
		)}</div>
	</header>
	${navigation()}${sidebar()}<main class="main surface" aria-label="工作台正文">${active === "chat" ? chat() : secondaryPage()}</main>${inspector()}`;
	const transcript = document.querySelector<HTMLElement>("#transcript");
	if (transcript && scrollToLatest) transcript.scrollTop = transcript.scrollHeight;
	const draft = document.querySelector<MdOutlinedTextField>("#draft");
	draft?.addEventListener("input", () => {
		conversation().draft = draft.value;
	});
	draft?.addEventListener("keydown", event => {
		if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
		event.preventDefault();
		submit(running && (event.ctrlKey || event.metaKey));
	});
}

function showDialog(
	title: string,
	content: string,
	actions = '<md-text-button data-action="close">关闭</md-text-button>',
) {
	document.querySelector("#dialog-title")!.textContent = title;
	dialog.setAttribute("aria-label", title);
	document.querySelector("#dialog-content")!.innerHTML = content;
	document.querySelector("#dialog-actions")!.innerHTML = actions;
	if (!dialog.open) void dialog.show();
}

function showSessionSearch() {
	showDialog(
		"查找会话",
		`<md-outlined-text-field id="session-search" label="会话标题或内容" type="search" autofocus></md-outlined-text-field>
		<div class="session-list search-list" id="session-results">${sessionItems()}</div>
		<md-text-button data-action="new">${icon("add", "icon")}新建会话</md-text-button>`,
	);
	const field = document.querySelector<MdOutlinedTextField>("#session-search")!;
	field.addEventListener("input", () => {
		const term = field.value.trim().toLowerCase();
		document.querySelector("#session-results")!.innerHTML = sessionItems(
			sessions.flatMap((item, index) => ((item.title + item.preview).toLowerCase().includes(term) ? [index] : [])),
		);
	});
}

function choose(title: string, action: string, values: readonly string[], current = "") {
	showDialog(
		title,
		`<div class="choice-list">${values
			.map(
				value => `<md-text-button class="${value === current ? "selected-option" : ""}"
		data-action="${action}" data-value="${esc(value)}">${value === current ? icon("check_circle", "icon") : ""}${esc(value)}</md-text-button>`,
			)
			.join("")}</div>`,
	);
}

function notify(message: string) {
	window.clearTimeout(feedbackTimer);
	feedback.textContent = message;
	feedback.hidden = false;
	feedbackTimer = window.setTimeout(() => {
		feedback.hidden = true;
	}, 2700);
}

function finish(stopped: boolean) {
	window.clearTimeout(runTimer);
	running = false;
	conversation().messages.push({
		role: "agent",
		text: stopped ? "已停止本轮演示。" : "已收到。这条回复用于预览发送后的界面效果。",
	});
	render(true);
}

function submit(steer = false) {
	const current = conversation();
	const text = current.draft.trim();
	if (!text && !current.attachments.length) {
		document.querySelector<MdOutlinedTextField>("#draft")?.focus();
		return;
	}
	const message = [text, ...current.attachments.map(name => `引用 ${name}`)].filter(Boolean).join("\n");
	current.draft = "";
	current.attachments = [];
	if (running && !steer) {
		current.queued.push(message);
		render(true);
		notify("已加入演示发送队列");
		return;
	}
	current.messages.push({ role: "user", text: steer ? `引导 · ${message}` : message });
	if (steer) notify("已引导当前演示任务");
	window.clearTimeout(runTimer);
	running = true;
	render(true);
	runTimer = window.setTimeout(() => {
		finish(false);
		if (current.queued.length) {
			current.draft = current.queued.shift()!;
			submit();
		}
	}, 4200);
}

function selectSession(index: number) {
	if (sessionIndex !== index && running) finish(true);
	sessionIndex = index;
	active = "chat";
	void dialog.close();
	render();
}

document.addEventListener("input", event => {
	const slider = (event.target as Element).closest<MdSlider>("#effort-slider");
	if (!slider || slider.value === undefined) return;
	const label = effortLabels[slider.value];
	if (!label) return;
	effort = slider.value;
	slider.valueLabel = label;
	document.querySelector("#effort-label")!.textContent = label;
});

document.addEventListener("click", event => {
	const target = (event.target as Element).closest<HTMLElement>("[data-action]");
	if (!target) return;
	const { action, value = "" } = target.dataset;
	switch (action) {
		case "theme":
			dark = !dark;
			applyMaterialTheme(dark);
			render();
			document.querySelector<HTMLElement>(".top-actions [data-action=theme]")?.focus();
			break;
		case "destination":
			if (!destinations.some(item => item.id === value)) break;
			if (mobile.matches && active === "chat" && value === "chat") {
				showSessionSearch();
				break;
			}
			active = value as Destination;
			render();
			document.querySelector<HTMLElement>('.destination[aria-current="page"]')?.focus();
			break;
		case "search":
			showSessionSearch();
			break;
		case "session":
			selectSession(Number(value));
			break;
		case "new":
			sessions.push({ title: "新会话", time: "刚刚", preview: "尚未发送消息" });
			selectSession(sessions.length - 1);
			document.querySelector<MdOutlinedTextField>("#draft")?.focus();
			break;
		case "overview":
			showDialog("任务与变更", taskSummary() + '<div class="file-list">' + fileItems(true) + "</div>");
			break;
		case "diff": {
			const file = files[Number(value)];
			if (!file) break;
			showDialog(
				file.name,
				`<p class="supporting diff-path">${esc(file.path)}</p><pre class="diff">${file.diff
					.map(
						line =>
							`<span class="diff-line ${line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : ""}">${esc(line)}</span>`,
					)
					.join("")}</pre>`,
			);
			break;
		}
		case "model":
			choose("选择模型", "pick-model", modelChoices, model);
			break;
		case "pick-model":
			model = value;
			void dialog.close();
			render();
			notify(`已选择 ${value}`);
			break;
		case "approval-mode":
			choose("切换示例授权", "pick-approval-mode", approvalModes, approvalMode);
			break;
		case "pick-approval-mode":
			if (!approvalModes.includes(value)) break;
			if (value === approvalModes[2] && value !== approvalMode) {
				showDialog(
					"切换到完整授权？",
					"<p>正式工作台的完整授权会关闭命令沙箱，允许访问工作区外的文件和网络。这里仅演示确认步骤。</p>",
					'<md-text-button data-action="close">取消</md-text-button><md-filled-button data-action="confirm-full">确认</md-filled-button>',
				);
				break;
			}
			approvalMode = value;
			void dialog.close();
			render();
			break;
		case "confirm-full":
			approvalMode = approvalModes[2]!;
			void dialog.close();
			render();
			break;
		case "attach":
			choose(
				"插入文件引用",
				"attach-file",
				files.map(file => file.path),
			);
			break;
		case "attach-file":
			if (!conversation().attachments.includes(value)) conversation().attachments.push(value);
			void dialog.close();
			render();
			break;
		case "remove-attachment":
			conversation().attachments = conversation().attachments.filter(item => item !== value);
			render();
			break;
		case "send":
			submit();
			break;
		case "steer":
			submit(true);
			break;
		case "stop":
			finish(true);
			break;
		case "allow":
		case "deny":
			approval = action === "allow" ? "allowed" : "denied";
			render();
			break;
		case "accept":
			showDialog(
				"验收任务",
				"<p>将示例任务标记为已验收。</p>",
				'<md-text-button data-action="close">取消</md-text-button><md-filled-button data-action="confirm-accept">确认验收</md-filled-button>',
			);
			break;
		case "confirm-accept":
			accepted = true;
			void dialog.close();
			render();
			notify("示例任务已验收");
			break;
		case "close":
			void dialog.close();
			break;
	}
});

applyMaterialTheme(dark);
render();
