import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import { Input, ProcessTerminal, Text, TUI, replaceTabs } from "@oh-my-pi/pi-tui";
import { ensureTheme } from "@oh-my-pi/pi-tui/theme";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import {
	connectionImpact,
	connectionDefaults,
	connectionStatus,
	connectionProbePreview,
	connectionPreview,
	type ConnectionRequest,
	type ConnectionView,
	type SavedConnection,
	type ConnectionDraft,
} from "@z9t/workflow-ui-protocol";
import { manageConnections } from "../models/connections";
import { InkDocument } from "./ink-document";
import { InkPicker } from "./ink-picker";
import { showProductDocument } from "./product-document";

interface WizardUI {
	select(title: string, labels: string[]): Promise<string | undefined>;
	input(title: string, value?: string): Promise<string | undefined>;
	preview(title: string, text: string): Promise<void>;
}

const clean = (text: string) => replaceTabs(sanitizeText(text));
async function edit(
	ui: WizardUI,
	view: ConnectionView,
	old?: SavedConnection,
	choice?: string,
): Promise<ConnectionDraft | undefined> {
	const key = old?.key ?? (await ui.input("独立连接名（例如 lab）"));
	if (!key) return;
	const provider = await ui.input("服务商编号", old?.provider ?? "custom");
	if (!provider) return;
	const baseUrl = old?.baseUrl || (await ui.input("API 基础地址，包含版本路径，不要粘贴密钥"));
	if (!baseUrl) return;
	const api = await ui.select(
		old?.inherited?.includes("api") ? "选择 API 协议（首项继承自模型目录）" : "选择 API 协议",
		old?.api
			? [old.api, ...view.apis.filter(a => a !== old.api)]
			: old
				? ["暂不修改，请先核对协议", ...view.apis]
				: view.apis,
	);
	if (!api || !view.apis.includes(api)) return;
	const id = await ui.input("模型编号", choice ?? old?.id);
	if (!id) return;
	const contextWindow = await ui.input("上下文长度", String(old?.contextWindow || 65536));
	if (!contextWindow) return;
	const maxTokens = await ui.input("最大输出", String(old?.maxTokens || 8192));
	if (!maxTokens) return;
	const images = await ui.select("输入能力", old?.images ? ["文字和图片", "仅文字"] : ["仅文字", "文字和图片"]);
	if (!images) return;
	const reasoning = await ui.select("是否支持推理", old?.reasoning ? ["支持", "不支持"] : ["不支持", "支持"]);
	if (!reasoning) return;
	return {
		key,
		provider,
		baseUrl,
		id,
		api,
		contextWindow: Number(contextWindow),
		maxTokens: Number(maxTokens),
		images: images === "文字和图片",
		reasoning: reasoning === "支持",
	};
}

async function wizard(home: string, ui: WizardUI, signal?: AbortSignal): Promise<void> {
	let view = await manageConnections(home, { action: "read" });
	const ask = async (title: string) => (await ui.select(clean(title), ["取消", "确认"])) === "确认";
	while (!signal?.aborted) {
		const rows = view.items.map(
			(item, i) =>
				String(i + 1) +
				" · " +
				clean(item.key) +
				" · " +
				clean(item.id) +
				(item.active ? " · 启动默认" : "") +
				(item.configured ? "" : " · 缺少凭据"),
		);
		const add = "添加自定义连接";
		const native = "切回原生登录";
		const choice = await ui.select("模型服务 · 重启后生效", [
			add,
			...rows,
			...(view.mode === "custom" ? [native] : []),
			"返回",
		]);
		if (!choice || choice === "返回") return;
		const item = view.items[rows.indexOf(choice)];
		const meta = { revision: view.revision, confirmed: true } as const;
		let request: ConnectionRequest;
		let modelChoice: string | undefined;
		try {
			if (choice === native) request = { ...meta, action: "native" };
			else {
				if (item) {
					const { actions } = item;
					const details = clean(
						[
							item.key,
							item.baseUrl || "使用目录默认地址。自定义地址请另建连接。",
							connectionDefaults(item),
							"密钥环境变量名 · " + item.apiKeyEnv,
							connectionStatus(item),
						]
							.filter(Boolean)
							.join("\n"),
					);
					const action = await ui.select(details, [
						actions.edit ? "编辑连接" : add,
						...(actions.probe.available ? ["获取模型列表"] : []),
						"查看连接详情",
						...(actions.use ? ["设为启动默认"] : []),
						"返回",
					]);
					if (!action || action === "返回") continue;
					if (action === "查看连接详情") {
						await ui.preview("连接详情", details);
						continue;
					}
					if (action === "设为启动默认") request = { ...meta, action: "use", key: item.key };
					else {
						if (action === "获取模型列表") {
							await ui.preview("核对模型列表请求", clean(connectionProbePreview(item)));
							if (!(await ask("确认读取模型列表？"))) continue;
							signal?.throwIfAborted();
							const result = await manageConnections(home, { ...meta, action: "probe", key: item.key });
							modelChoice = await ui.select("模型列表可读 · 推理未验证", result.models ?? []);
							if (!modelChoice) continue;
						}
						const source = action === add ? undefined : item;
						const value = await edit(ui, view, source, modelChoice);
						if (!value) continue;
						request = { ...meta, action: "save", value, edit: source?.key };
					}
				} else {
					const value = await edit(ui, view);
					if (!value) continue;
					request = { ...meta, action: "save", value };
				}
			}
			const summary =
				request.action === "save" ? connectionPreview(request.value, request.edit ? item : undefined) : choice;
			await ui.preview("核对配置与影响范围", clean(summary + "\n\n" + connectionImpact(view, request)));
			if (!(await ask(request.action === "save" ? "保存连接配置？" : "切换启动配置？"))) continue;
			signal?.throwIfAborted();
			view = await manageConnections(home, request);
			const savedKey = request.action === "save" ? request.value.key : undefined;
			const changed = view.items.find(row => row.key === savedKey);
			await ui.preview(
				"已保存，重启后生效",
				changed
					? clean(
							"密钥环境变量名 " +
								changed.apiKeyEnv +
								"\n只在启动环境中设置密钥。新连接先存为备用，重启后在本向导设为启动默认。",
						)
					: "请重启 z9t。现有会话与凭据已保留。",
			);
		} catch (error) {
			signal?.throwIfAborted();
			await ui.preview("操作未完成", clean(error instanceof Error ? error.message : "请重新读取连接。"));
			view = await manageConnections(home, { action: "read" });
		}
	}
}

export async function connectionMenu(home: string, ctx: ExtensionContext): Promise<void> {
	if (!ctx.hasUI) throw new Error("请使用交互终端，或运行 z9t connections。");
	await wizard(
		home,
		{
			select: (title, labels) => ctx.ui.select(title, labels, { signal: ctx.signal }),
			async input(title, value) {
				const input = await ctx.ui.input(value ? title + "（留空保持原值）" : title, value && clean(value), {
					signal: ctx.signal,
				});
				return input === "" ? value : input;
			},
			preview: (title, text) => showProductDocument(ctx.ui, title, text, ctx),
		},
		ctx.signal,
	);
}

export async function startupConnections(home: string, terminal: TUI): Promise<void> {
	const rows = () => Math.max(5, terminal.terminal.rows - 2);
	await wizard(home, {
		select(title, labels) {
			const result = Promise.withResolvers<string | undefined>();
			const choices = labels.map((label, i) => ({ value: String(i), label }));
			const picker = new InkPicker(
				title,
				choices,
				choice => result.resolve(choice === undefined ? undefined : labels[Number(choice)]),
				rows,
			);
			terminal.clear();
			terminal.addChild(picker);
			terminal.setFocus(picker);
			terminal.requestRender(true);
			return result.promise;
		},
		input(title, value) {
			const result = Promise.withResolvers<string | undefined>();
			const input = new Input();
			if (value) input.setValue(clean(value));
			input.onSubmit = result.resolve;
			input.onEscape = () => result.resolve(undefined);
			terminal.clear();
			terminal.addChild(new Text(title, 1, 1));
			terminal.addChild(input);
			terminal.setFocus(input);
			terminal.requestRender(true);
			return result.promise;
		},
		preview(title, text) {
			const result = Promise.withResolvers<void>();
			const document = new InkDocument(title, text, rows, () => result.resolve());
			terminal.clear();
			terminal.addChild(document);
			terminal.setFocus(document);
			terminal.requestRender(true);
			return result.promise;
		},
	});
}

export async function runConnections(home: string): Promise<void> {
	if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("请在交互终端运行 z9t connections。");
	await ensureTheme();
	const terminal = new TUI(new ProcessTerminal());
	terminal.start();
	try {
		await startupConnections(home, terminal);
	} finally {
		terminal.stop();
	}
}
