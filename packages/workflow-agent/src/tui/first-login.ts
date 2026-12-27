import { ProcessTerminal, Text, TUI } from "@oh-my-pi/pi-tui";
import { LoginDialogComponent } from "@oh-my-pi/pi-tui/overlays/login-dialog";
import { ensureTheme } from "@oh-my-pi/pi-tui/theme";
import { openPath } from "@oh-my-pi/pi-coding-agent/utils/open";
import { PASTE_CODE_LOGIN_PROVIDERS } from "@oh-my-pi/pi-ai";
import type { ModelProviderGroup } from "@z9t/workflow-ui-protocol";
import { loginModel, loginErrorMessage } from "../models/login";
import { ModelLoginBrokerError } from "../models/login-required";
import { modelProviderGroupLabel, providerCatalog } from "../models/providers";
import { startupConnections } from "./connections";
import { InkPicker, type InkChoice } from "./ink-picker";

const OFFLINE_HINT = "离线体验：退出后在终端运行 z9t --demo（本地模拟回答，不调用真实服务）。";

function shortCredential(group: ModelProviderGroup): string {
	switch (group) {
		case "subscription":
			return "订阅账号";
		case "api-key":
			return "API key";
		case "local":
			return "本机服务";
		case "search":
			return "搜索服务";
	}
}

export function firstLoginChoices(): InkChoice[] {
	return providerCatalog().map(provider => {
		const group = modelProviderGroupLabel(provider.group);
		return {
			value: provider.id,
			label: provider.name,
			group,
			description: shortCredential(provider.group),
			detail: `${provider.description}\n需要：${provider.credential} 作用：${provider.enables}`,
		};
	});
}

export async function firstTerminalLogin(
	home: string,
	initialNotice?: string,
	focusConnections = false,
): Promise<boolean> {
	await ensureTheme();
	const terminal = new ProcessTerminal();
	const ui = new TUI(terminal);
	const catalog = providerCatalog();
	const choices = firstLoginChoices();
	choices.push({
		value: ":custom",
		label: "管理自定义模型服务",
		group: "自定义连接",
		description: "API 地址和模型编号",
	});
	let notice = initialNotice;
	let failedProvider = focusConnections ? ":custom" : undefined;
	ui.start();
	try {
		while (true) {
			const pick = Promise.withResolvers<string | undefined>();
			const picker = new InkPicker("z9t · 登录模型供应商", choices, pick.resolve, () => terminal.rows - 2, {
				initialValue: failedProvider,
				notice: OFFLINE_HINT,
			});
			ui.clear();
			if (notice) ui.addChild(new Text(notice, 1, 1));
			ui.addChild(picker);
			ui.setFocus(picker);
			ui.requestRender(true);
			const provider = await pick.promise;
			if (!provider) return false;
			if (provider === ":custom") {
				await startupConnections(home, ui);
				notice = "自定义连接需重启后生效。按 Esc 退出，或继续登录。";
				continue;
			}
			const name = catalog.find(choice => choice.id === provider)?.name ?? provider;
			const dialog = new LoginDialogComponent(ui, provider, () => {}, openPath);
			ui.clear();
			ui.addChild(dialog);
			ui.setFocus(dialog);
			ui.requestRender(true);
			try {
				await loginModel(home, provider, {
					signal: dialog.signal,
					onAuth: ({ url, instructions, launchUrl }) => dialog.showAuth(url, instructions, launchUrl),
					onProgress: message => dialog.showProgress(message),
					onPrompt: prompt => dialog.showPrompt(prompt),
					onManualCodeInput: PASTE_CODE_LOGIN_PROVIDERS.has(provider)
						? signal =>
								dialog.showManualInput("粘贴授权码或完整回调地址，然后按 Enter。", signal, { secret: true })
						: undefined,
				});
				return true;
			} catch (error) {
				failedProvider = provider;
				const detail = loginErrorMessage(error);
				notice =
					error instanceof ModelLoginBrokerError
						? `${name}：${detail}（可重试同一个供应商，或选择其他供应商）`
						: dialog.signal.aborted
							? `${name}：登录已取消。可重试同一个供应商，或按 Esc 退出后运行 z9t --demo。`
							: `${name}：登录未完成${detail ? `（${detail}）` : ""}。可重试同一个供应商，或选择其他供应商。`;
			}
		}
	} finally {
		ui.stop();
	}
}
