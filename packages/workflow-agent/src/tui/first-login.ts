import { ProcessTerminal, Text, TUI } from "@oh-my-pi/pi-tui";
import { LoginDialogComponent } from "@oh-my-pi/pi-tui/overlays/login-dialog";
import { ensureTheme } from "@oh-my-pi/pi-tui/theme";
import { openPath } from "@oh-my-pi/pi-coding-agent/utils/open";
import { PASTE_CODE_LOGIN_PROVIDERS } from "@oh-my-pi/pi-ai";
import { loginModel, loginProviders } from "../models/login";
import { ModelLoginBrokerError } from "../models/login-required";
import { InkPicker } from "./ink-picker";

export async function firstTerminalLogin(home: string, initialNotice?: string): Promise<boolean> {
	await ensureTheme();
	const terminal = new ProcessTerminal();
	const ui = new TUI(terminal);
	const providers = loginProviders().map(({ id, name }) => ({ value: id, label: name }));
	let notice = initialNotice;
	ui.start();
	try {
		while (true) {
			const pick = Promise.withResolvers<string | undefined>();
			const picker = new InkPicker("z9t · 登录模型供应商", providers, pick.resolve, () => terminal.rows - 2);
			ui.clear();
			if (notice) ui.addChild(new Text(notice, 1, 1));
			ui.addChild(picker);
			ui.setFocus(picker);
			ui.requestRender(true);
			const provider = await pick.promise;
			if (!provider) return false;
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
				notice =
					error instanceof ModelLoginBrokerError
						? error.message
						: dialog.signal.aborted
							? "登录已取消。"
							: "登录未完成，请重试或选择其他供应商。";
			}
		}
	} finally {
		ui.stop();
	}
}
