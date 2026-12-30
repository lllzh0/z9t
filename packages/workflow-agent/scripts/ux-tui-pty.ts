import { saveConfig } from "../src/config/config";
import { fixture } from "../test/helpers";
import { startLocalProjectTerminal } from "./tasks-pty";

const f = await fixture();
try {
	if (!f.config.model?.baseUrl?.startsWith("http://127.0.0.1:")) throw new Error("Expected loopback fixture");
	f.config.model = { ...f.config.model, key: "alpha" };
	f.config.models = [{ ...f.config.model, key: "beta" }];
	await saveConfig(f.home, f.config);
	for (const phase of ["switch", "restart"]) {
		const terminal = await startLocalProjectTerminal(f.home, f.cwd);
		let exitCode: number | undefined;
		try {
			const press = async (key: string, expected: RegExp) => {
				terminal.write(key);
				await terminal.wait(() => expected.test(terminal.screen()), expected.source);
				const lines =
					terminal
						.screen()
						.match(
							/选择模型连接 · 当前 \w+|当前模型[： ]\w+[^\n]*|模型连接 (?:alpha|beta) · 工具|❯ .*?\[(?:alpha|beta)\]/g,
						) ?? [];
				console.log(phase, JSON.stringify(key), lines);
				return lines;
			};
			if (phase === "switch") {
				await press("/model\r", /选择模型连接 · 当前 alpha/);
				await press("\x1b[B", /❯ .*\[beta\]/);
				await press("\r", /模型连接 beta · 工具/);
				const reopened = await press("/model\r", /选择模型连接 · 当前 beta/);
				await press("\r", /当前模型[： ](alpha|beta)[\s\S]*输入任务/);
				const current = await press("/model\r", /选择模型连接 · 当前/);
				await press("\x1b", /输入任务/);
				if (!reopened.some(line => /❯ .*\[beta\]/.test(line)) || !current.some(line => line.includes("当前 beta")))
					throw new Error("Reopening /model and pressing Enter switched the active connection");
			} else {
				await press("/model\r", /选择模型连接 · 当前 beta/);
				await press("\x1b", /输入任务/);
			}
		} finally {
			const result = await terminal.close();
			exitCode = result?.exitCode;
			console.log({ phase, result, requests: f.requestHeaders.length });
		}
		if (exitCode !== 0 || f.requestHeaders.length) throw new Error("Expected clean exit and zero requests");
	}
} finally {
	await f.close();
}
