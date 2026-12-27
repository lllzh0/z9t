#!/usr/bin/env bun
/**
 * GUI service process. This entry never imports the SDK: it starts the local
 * HTTP/WebSocket server and spawns one preset-scoped worker that owns the Host.
 * The launcher starts it with application-scoped config directories; the worker
 * client re-maps them per preset.
 */
import { startGuiServer, type GuiServer } from "./server";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type WorkerSpawnOptions } from "./worker-client";
import { GuiWorkerSupervisor } from "./worker-supervisor";
import { resolveProductCwd, resolveProductHome } from "../config/paths";
import { DEFAULT_GUI_PORT } from "../cli-options";
import { loadConfig } from "../config/config";
import { manageConnections } from "../models/connections";
import { rememberWorkspace } from "./workspaces";
import { ModelLoginRequiredError } from "../models/login-required";

function optional(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

function permissionsOf(value: string | undefined): WorkerSpawnOptions["permissions"] {
	return value === "manual" || value === "auto" || value === "full" ? value : undefined;
}

const home = await resolveProductHome();
const cwd = await fs.realpath(resolveProductCwd());
const preset = optional(process.env.MY_AGENT_GUI_PRESET);
const resume = optional(process.env.MY_AGENT_GUI_RESUME);
const permissions = permissionsOf(optional(process.env.MY_AGENT_GUI_PERMISSIONS));
const port = Number(process.env.MY_AGENT_GUI_PORT ?? DEFAULT_GUI_PORT);

const spawn: WorkerSpawnOptions = {
	home,
	cwd,
	preset,
	resume,
	permissions,
	light: process.env.MY_AGENT_GUI_LIGHT === "1",
	demo: process.env.MY_AGENT_GUI_DEMO === "1",
	plan: process.env.MY_AGENT_GUI_PLAN === "1",
};
let worker: GuiWorkerSupervisor | undefined;
let server: GuiServer | undefined;
let stopping = false;

async function shutdown(code: number): Promise<void> {
	if (stopping) return;
	stopping = true;
	try {
		await Promise.all([server?.stop(), worker?.close()]);
	} finally {
		process.exit(code);
	}
}

process.on("SIGTERM", () => void shutdown(0));
process.on("SIGINT", () => void shutdown(0));
async function startWorker(): Promise<GuiWorkerSupervisor> {
	const candidate = new GuiWorkerSupervisor({ spawn });
	worker = candidate;
	try {
		await candidate.waitReady();
	} catch (error) {
		await candidate.close();
		if (worker === candidate) worker = undefined;
		throw error;
	}
	// Initial startup failures are handled by the caller, including first login.
	candidate.onExit(code => {
		if (stopping) return;
		process.stderr.write(
			`GUI worker 意外退出（${code}）${candidate.stderrTail ? `：${candidate.stderrTail.trim()}` : ""}\n`,
		);
		void shutdown(1);
	});
	return candidate;
}

try {
	try {
		await startWorker();
	} catch (error) {
		if (!(error instanceof ModelLoginRequiredError)) throw error;
	}
	// Serve the same checkout as the API, even if an older build still exists on disk.
	const { outputs } = await Bun.build({
		entrypoints: [path.resolve(import.meta.dir, "../../../workflow-web/index.html")],
		target: "browser",
		minify: true,
		env: "disable",
	});
	const webAssets = new Map(outputs.map(file => [path.normalize(file.path), file]));
	const { loginModel } = await import("../models/login");
	const { providerCatalogWithStatus } = await import("../models/providers");
	let providers = await providerCatalogWithStatus(home);
	const modelLogin: Parameters<typeof startGuiServer>[0]["modelLogin"] = {
		initialNotice:
			!worker && (await loadConfig(home)).model
				? "自定义模型缺少凭据。请打开“自定义模型服务”核对密钥环境变量、切换连接或切回原生登录，然后重启。"
				: undefined,
		get providers() {
			return providers;
		},
		signIn: (provider, flow) => loginModel(home, provider, flow),
		startWorker,
		async reloadProviders() {
			providers = await providerCatalogWithStatus(home);
			return providers;
		},
	};
	server = await startGuiServer({
		worker,
		modelLogin,
		connections: request => manageConnections(home, request),
		port,
		title: "z9t — 本地工作台",
		webAssets,
	});
	await rememberWorkspace(home, cwd).catch(() => {});
	process.stdout.write(`${server.url}\n`);
} catch (error) {
	const message =
		(error as { code?: string } | null)?.code === "EADDRINUSE"
			? `本地工作台端口 ${port} 已被占用。可关闭占用进程，或用 --gui-port 指定其他端口。`
			: error instanceof Error
				? error.message
				: String(error);
	process.stderr.write(`${message}\n`);
	await shutdown(1);
}

const lifetime = Promise.withResolvers<never>();
await lifetime.promise;
