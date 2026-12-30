import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PtySession, type PtyRunResult } from "@oh-my-pi/pi-natives";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { saveConfig } from "../src/config/config";
import { ProjectStore } from "../src/project/store";
import { fixture } from "../test/helpers";

type ExitStatus = "passed" | "failed";

interface TerminalSpec {
	application: string;
	args: string[];
	cwd: string;
	env: Record<string, string>;
	cols: number;
	rows: number;
	timeoutMs: number;
}

interface LayoutMetrics {
	lineCount: number;
	maxLineWidth: number;
	widthWithinBounds: boolean;
	rowsWithinBounds: boolean;
	replacementChars: number;
	controlChars: number;
}

interface SizeResult {
	cols: number;
	rows: number;
	status: ExitStatus;
	error?: string;
	checks: Record<string, boolean>;
	notes?: Record<string, boolean>;
	metrics: LayoutMetrics;
	evidence: string[];
}

interface SizeMatrixPhase {
	phase: string;
	status: ExitStatus;
	sizes: SizeResult[];
}

interface ProbeResult {
	status: ExitStatus;
	child: string;
	roundTrip: string;
	details: Record<string, string | number | boolean | null>;
	error?: string;
}

interface MatrixDocument {
	generatedAt: string;
	platform: string;
	bunVersion: string;
	command: string;
	environment: {
		pty: string;
		renderer: string;
		model: string;
		home: string;
		network: string;
	};
	probe: ProbeResult;
	scenarios: Record<string, unknown>;
	cleanup: Record<string, unknown>;
	limitations: string[];
	failures: string[];
	status: ExitStatus;
	error?: string;
}

const SIZES: readonly [number, number][] = [
	[120, 32],
	[100, 16],
	[99, 16],
	[80, 24],
	[60, 16],
	[40, 9],
];

const DRAFT = "中文编辑稿：红绿灯备注";
const TASK_TITLES = ["整理中文编辑稿", "复核终端布局"];
const APPROVAL_FILE = "approval-target.txt";
const reportIndex = process.argv.indexOf("--report");
if (reportIndex >= 0 && !process.argv[reportIndex + 1]) throw new Error("--report 需要指定文件路径");
const MATRIX_PATH = reportIndex >= 0 ? path.resolve(process.argv[reportIndex + 1]!) : undefined;
const PROBE_CHILD = `
process.stdout.write("PTY_PROBE_READY\\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
	buffer += chunk;
	if (buffer.includes("PROBE_INPUT")) {
		process.stdout.write("PTY_PROBE_ECHO:" + buffer.replace(/[^A-Z_]/g, "") + "\\n");
		setTimeout(() => process.exit(0), 50);
	}
});
`;

function normalize(value: string): string {
	return Bun.stripANSI(value).replace(/\s+/g, "");
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function sanitizedOutput(value: string): string {
	return Bun.stripANSI(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

function measureScreen(screen: string, cols: number, rows: number): LayoutMetrics {
	const lines = screen.split("\n");
	const widths = lines.map(line => Bun.stringWidth(line));
	const controls = screen.replace(/[\n\r\t]/g, "").match(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g);
	const replacements = screen.match(/\uFFFD/g);
	return {
		lineCount: lines.length,
		maxLineWidth: widths.length ? Math.max(...widths) : 0,
		widthWithinBounds: widths.every(width => width <= cols),
		rowsWithinBounds: lines.length <= rows,
		replacementChars: replacements?.length ?? 0,
		controlChars: controls?.length ?? 0,
	};
}

function evidenceExcerpt(screen: string): string[] {
	const lines = screen
		.split("\n")
		.map(line => line.trimEnd())
		.filter(line => line.trim().length > 0);
	const selected =
		lines.length <= 8 ? lines : [...lines.slice(0, 6), `…(${lines.length - 8} lines)…`, ...lines.slice(-2)];
	return selected.map(line => line.slice(0, 140));
}

function isolatedEnv(): Record<string, string> {
	const keep = [
		"PATH",
		"Path",
		"SystemRoot",
		"SYSTEMROOT",
		"WINDIR",
		"ComSpec",
		"COMSPEC",
		"PATHEXT",
		"TEMP",
		"TMP",
		"USERPROFILE",
		"HOMEDRIVE",
		"HOMEPATH",
		"APPDATA",
		"LOCALAPPDATA",
		"NUMBER_OF_PROCESSORS",
		"PROCESSOR_ARCHITECTURE",
		"OS",
	];
	const env: Record<string, string> = {};
	for (const key of keep) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	env.HOME = os.homedir();
	env.TERM = "xterm-256color";
	env.PRODUCT_TEST_KEY = "terminal-local-key";
	return env;
}

class LocalPtyTerminal {
	readonly #pty = new PtySession();
	readonly #vt: VirtualTerminal;
	readonly #cols: number;
	readonly #rows: number;
	readonly #spec: TerminalSpec;
	#output = "";
	#run: Promise<PtyRunResult> | undefined;
	#exited = false;
	#result: PtyRunResult | undefined;
	#callbackError: string | undefined;
	#closed = false;

	constructor(spec: TerminalSpec) {
		this.#spec = spec;
		this.#cols = spec.cols;
		this.#rows = spec.rows;
		this.#vt = new VirtualTerminal(spec.cols, spec.rows);
	}

	get output(): string {
		return this.#output;
	}

	get exited(): boolean {
		return this.#exited;
	}

	get size(): { cols: number; rows: number } {
		return { cols: this.#cols, rows: this.#rows };
	}

	async start(): Promise<void> {
		const started = Promise.withResolvers<{ error: Error | null; pid: number }>();
		const run = this.#pty.startArgv(
			{
				application: this.#spec.application,
				args: this.#spec.args,
				cwd: this.#spec.cwd,
				env: this.#spec.env,
				timeoutMs: this.#spec.timeoutMs,
				cols: this.#cols,
				rows: this.#rows,
			},
			(error, chunk) => {
				if (error) this.#callbackError = error.message;
				if (!chunk) return;
				this.#output += chunk;
				this.#vt.write(chunk);
			},
			(error, pid) => started.resolve({ error, pid }),
		);
		this.#run = run.then(
			result => {
				this.#exited = true;
				this.#result = result;
				return result;
			},
			error => {
				this.#exited = true;
				this.#callbackError = errorText(error);
				const result: PtyRunResult = { exitCode: 1, cancelled: false, timedOut: false };
				this.#result = result;
				return result;
			},
		);
		const timeout = Bun.sleep(15_000).then(() => {
			throw new Error("PTY start callback timed out");
		});
		const outcome = await Promise.race([started.promise, timeout]);
		if (outcome.error) throw outcome.error;
		if (!Number.isFinite(outcome.pid) || outcome.pid <= 0) throw new Error("PTY reported no child PID");
		this.#vt.start(
			text => this.#pty.write(text),
			() => {},
		);
	}

	idle(): boolean {
		return !this.normalized().includes(normalize("停止（立即中止）"));
	}

	screen(): string {
		return Bun.stripANSI(this.#vt.getViewport().join("\n"));
	}

	normalized(): string {
		return normalize(this.screen());
	}

	write(text: string): void {
		this.#pty.write(text);
	}

	resize(cols: number, rows: number): void {
		this.#pty.resize(cols, rows);
		this.#vt.resize(cols, rows);
		this.#vt.write("");
	}

	async wait(predicate: () => boolean, label: string, timeoutMs = 20_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (!predicate()) {
			if (this.#callbackError) throw new Error(`${label}: PTY stream: ${this.#callbackError}`);
			if (this.#exited) {
				const excerpt = evidenceExcerpt(this.screen()).join("\n");
				throw new Error(`${label}: process exited before condition\n${excerpt}`);
			}
			if (Date.now() >= deadline) {
				const excerpt = evidenceExcerpt(this.screen()).join("\n");
				throw new Error(`${label}: timed out after ${timeoutMs}ms\n${excerpt}`);
			}
			await Bun.sleep(30);
		}
	}

	completion(): Promise<PtyRunResult> {
		if (!this.#run) throw new Error("PTY was not started");
		return this.#run;
	}

	async exitWithin(timeoutMs: number): Promise<PtyRunResult | undefined> {
		if (!this.#run) return undefined;
		return await Promise.race([this.#run, Bun.sleep(timeoutMs).then(() => undefined)]);
	}

	async quit(timeoutMs = 8_000): Promise<PtyRunResult | undefined> {
		if (!this.#exited) {
			try {
				this.#pty.write("/quit\r");
			} catch (error) {
				this.#callbackError = errorText(error);
			}
			await this.exitWithin(timeoutMs);
		}
		if (!this.#exited) {
			try {
				this.#pty.kill();
			} catch (error) {
				this.#callbackError = errorText(error);
			}
			await this.exitWithin(12_000);
		}
		this.#vt.stop();
		this.#closed = true;
		return this.#result;
	}

	async close(): Promise<PtyRunResult | undefined> {
		if (this.#closed) return this.#result;
		if (!this.#exited) {
			if (this.idle()) return this.quit();
			try {
				this.#pty.kill();
			} catch (error) {
				this.#callbackError = errorText(error);
			}
			await this.exitWithin(12_000);
		}
		this.#vt.stop();
		this.#closed = true;
		return this.#result;
	}
}

async function startTerminal(spec: TerminalSpec): Promise<LocalPtyTerminal> {
	const terminal = new LocalPtyTerminal(spec);
	try {
		await terminal.start();
		return terminal;
	} catch (error) {
		await terminal.close();
		throw error;
	}
}

async function runMatrix(
	terminal: LocalPtyTerminal,
	phase: string,
	options: {
		required: (cols: number, rows: number) => string[];
		checks?: (context: { screen: string; normalized: string; cols: number; rows: number }) => Record<string, boolean>;
		notes?: (context: { screen: string; normalized: string; cols: number; rows: number }) => Record<string, boolean>;
		timeoutMs?: number;
	},
): Promise<SizeMatrixPhase> {
	const sizes: SizeResult[] = [];
	let failed = false;
	for (const [cols, rows] of SIZES) {
		terminal.resize(cols, rows);
		const required = options.required(cols, rows).map(normalize);
		let error: string | undefined;
		try {
			await terminal.wait(
				() => {
					const current = terminal.normalized();
					return required.every(part => current.includes(part));
				},
				`${phase} ${cols}x${rows}`,
				options.timeoutMs ?? 8_000,
			);
			await Bun.sleep(90);
		} catch (caught) {
			error = errorText(caught);
		}
		const screen = terminal.screen();
		const normalized = normalize(screen);
		const metrics = measureScreen(screen, cols, rows);
		const baseChecks: Record<string, boolean> = {
			requestedContent: required.every(part => normalized.includes(part)),
			noReplacementCharacters: metrics.replacementChars === 0,
			noControlCharacters: metrics.controlChars === 0,
			widthWithinBounds: metrics.widthWithinBounds,
		};
		const extra = options.checks?.({ screen, normalized, cols, rows }) ?? {};
		const checks = { ...baseChecks, ...extra };
		const notes = options.notes?.({ screen, normalized, cols, rows });
		const passed = !error && metrics.rowsWithinBounds && Object.values(checks).every(Boolean);
		if (!passed) failed = true;
		sizes.push({
			cols,
			rows,
			status: passed ? "passed" : "failed",
			...(error ? { error } : {}),
			checks,
			...(notes ? { notes } : {}),
			metrics,
			evidence: evidenceExcerpt(screen),
		});
	}
	return { phase, status: failed ? "failed" : "passed", sizes };
}

function createMatrix(): MatrixDocument {
	return {
		generatedAt: new Date().toISOString(),
		platform: process.platform,
		bunVersion: Bun.version,
		command: "bun packages/workflow-agent/scripts/tasks-pty.ts",
		environment: {
			pty: "real local PTY via @oh-my-pi/pi-natives PtySession.startArgv",
			renderer: "VirtualTerminal (kitty-vt-wasm) reading PTY output",
			model: "fixture() local 127.0.0.1 mock model server, isolated --home/--cwd",
			home: "temporary fixture home and workspace; no real account or user profile config",
			network: "only the fixture's loopback mock model server",
		},
		probe: { status: "failed", child: "", roundTrip: "", details: {} },
		scenarios: {},
		cleanup: {},
		limitations: [
			"Only the local PTY and loopback model fixture are exercised.",
			"Windows closes the project list with Ctrl+C before raw Chinese input. ConPTY can add an Alt prefix after a standalone Esc.",
			"Only the 120x32, 100x16, 99x16, 80x24, 60x16, 40x9 terminal sizes listed in B-07 are exercised.",
		],
		failures: [],
		status: "failed",
	};
}

async function writeMatrix(matrix: MatrixDocument): Promise<void> {
	const report = `${JSON.stringify(matrix, null, 2)}\n`;
	if (MATRIX_PATH) await Bun.write(MATRIX_PATH, report);
	else process.stdout.write(report);
}

async function runProbe(): Promise<ProbeResult> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "z9t-pty-probe-"));
	let terminal: LocalPtyTerminal | undefined;
	try {
		terminal = await startTerminal({
			application: process.execPath,
			args: ["--no-env-file", "-e", PROBE_CHILD],
			cwd: directory,
			env: isolatedEnv(),
			cols: 80,
			rows: 24,
			timeoutMs: 20_000,
		});
		await terminal.wait(() => terminal!.output.includes("PTY_PROBE_READY"), "PTY probe ready", 10_000);
		terminal.write("PROBE_INPUT\r");
		await terminal.wait(
			() => terminal!.output.includes("PTY_PROBE_ECHO:PROBE_INPUT"),
			"PTY probe input echo",
			10_000,
		);
		const result = await terminal.exitWithin(5_000);
		const passed = result?.exitCode === 0;
		return {
			status: passed ? "passed" : "failed",
			child: "bun -e local stdin/stdout echo child",
			roundTrip: "PTY input PROBE_INPUT -> child stdin -> PTY output PTY_PROBE_ECHO:PROBE_INPUT",
			details: {
				exitCode: result?.exitCode ?? null,
				cancelled: result?.cancelled ?? null,
				timedOut: result?.timedOut ?? null,
				outputExcerpt: sanitizedOutput(terminal.output).slice(-500),
			},
			...(passed ? {} : { error: `Probe child exit status was ${String(result?.exitCode ?? "unknown")}` }),
		};
	} catch (error) {
		return {
			status: "failed",
			child: "bun -e local stdin/stdout echo child",
			roundTrip: "not completed",
			details: {
				outputExcerpt: terminal ? sanitizedOutput(terminal.output).slice(-500) : "",
			},
			error: errorText(error),
		};
	} finally {
		await terminal?.close();
		await fs.rm(directory, { recursive: true, force: true });
	}
}

function launcherSpec(home: string, cwd: string, cols: number, rows: number): TerminalSpec {
	return {
		application: process.execPath,
		args: [
			"--no-env-file",
			path.resolve(import.meta.dir, "../src/launcher.ts"),
			"--home",
			home,
			"--cwd",
			cwd,
		],
		cwd,
		env: isolatedEnv(),
		cols,
		rows,
		timeoutMs: 360_000,
	};
}

async function waitIdle(terminal: LocalPtyTerminal, label: string, timeoutMs = 30_000): Promise<void> {
	await terminal.wait(() => terminal.idle(), label, timeoutMs);
}

async function scrollForText(
	terminal: LocalPtyTerminal,
	needles: readonly string[],
	maxSteps: number,
): Promise<{ found: boolean; steps: number; matched: string[] }> {
	const normalizedNeedles = needles.map(normalize);
	for (let step = 0; step <= maxSteps; step++) {
		const current = terminal.normalized();
		const matched = normalizedNeedles.filter(needle => current.includes(needle));
		if (matched.length > 0) return { found: true, steps: step, matched };
		if (step === maxSteps) break;
		terminal.write("\x1b[B");
		await Bun.sleep(90);
	}
	return { found: false, steps: maxSteps, matched: [] };
}

async function main(): Promise<void> {
	const probeOnly = process.argv.includes("--probe-only");
	const matrix = createMatrix();
	const failures: string[] = [];
	const check = (condition: boolean, label: string): boolean => {
		if (!condition) failures.push(label);
		return condition;
	};
	const probe = await runProbe();
	matrix.probe = probe;
	if (!check(probe.status === "passed", `PTY probe failed: ${probe.error ?? "unknown error"}`)) {
		matrix.failures = failures;
		matrix.status = "failed";
		if (!probeOnly) await writeMatrix(matrix);
		else process.stdout.write(`${JSON.stringify(probe, null, 2)}\n`);
		process.exitCode = 1;
		return;
	}
	if (probeOnly) {
		process.stdout.write(`${JSON.stringify(probe, null, 2)}\n`);
		return;
	}
	let enabledTerminal: LocalPtyTerminal | undefined;
	let disabledTerminal: LocalPtyTerminal | undefined;
	let fixtureClosed = false;
	const enabledCleanup: Record<string, unknown> = {};
	const disabledCleanup: Record<string, unknown> = {};
	try {
		const f = await fixture();
		try {
			await saveConfig(f.home, f.config);
			f.respond(request => {
				const lastUserIndex = request.messages.findLastIndex(message => message.role === "user");
				const content = JSON.stringify(request.messages[lastUserIndex]?.content ?? "");
				const afterUser = request.messages.slice(lastUserIndex + 1);
				const tools = afterUser.filter(message => message.role === "tool");
				if (content.includes("SETUP_TASKS")) {
					if (tools.length === 0)
						return { call: { name: "task_list", arguments: { titles: TASK_TITLES } } };
					if (tools.length === 1)
						return {
							call: {
								name: "task_update",
								arguments: { index: 0, status: "completed", evidence: "已核对编辑稿" },
							},
						};
					return { text: "SETUP_TASKS_DONE" };
				}
				if (content.includes("APPROVAL_WRITE")) {
					if (tools.length === 0)
						return {
							call: {
								name: "write",
								arguments: { path: APPROVAL_FILE, content: "MUST_NOT_EXIST\n" },
							},
						};
					return { text: "APPROVAL_WRITE_DONE" };
				}
				return { text: "REAL_PTY_ROUNDTRIP_OK" };
			});

			enabledTerminal = await startTerminal(launcherSpec(f.home, f.cwd, 120, 32));
			await enabledTerminal.wait(() => enabledTerminal!.output.includes("输入已就绪"), "terminal input ready", 140_000);
			await waitIdle(enabledTerminal, "terminal idle");

			const initialRequests = f.requests.length;
			enabledTerminal.write("FIRST_REAL_PTY_INPUT\r");
			await enabledTerminal.wait(
				() =>
					f.requests.length === initialRequests + 1 &&
					enabledTerminal!.normalized().includes("REAL_PTY_ROUNDTRIP_OK") &&
					enabledTerminal!.idle(),
				"first real input roundtrip",
				90_000,
			);
			const firstWire = JSON.stringify(f.requests[0]?.messages ?? []);
			const sessionId = f.requestHeaders[0]?.sessionId ?? "";
			const roundtripChecks: Record<string, boolean> = {
				requestSentToLocalFixture: f.requests.length === initialRequests + 1,
				promptReachedModel: firstWire.includes("FIRST_REAL_PTY_INPUT"),
				replyRenderedInPtyScreen: enabledTerminal.normalized().includes("REAL_PTY_ROUNDTRIP_OK"),
				sessionIdObserved: sessionId.length > 0,
			};
			for (const [name, passed] of Object.entries(roundtripChecks)) check(passed, `roundtrip: ${name}`);
			matrix.scenarios["real-input-roundtrip"] = {
				status: Object.values(roundtripChecks).every(Boolean) ? "passed" : "failed",
				checks: roundtripChecks,
				screenExcerpt: evidenceExcerpt(enabledTerminal.screen()),
			};
			if (!sessionId) throw new Error("No session id observed from fixture request headers");

			const setupBase = f.requests.length;
			enabledTerminal.write("SETUP_TASKS\r");
			await enabledTerminal.wait(
				() =>
					f.requests.length >= setupBase + 3 &&
					enabledTerminal!.normalized().includes("SETUP_TASKS_DONE") &&
					enabledTerminal!.idle(),
				"workflow task_list setup",
				90_000,
			);
			const workflowFile = path.join(f.home, "state", sessionId, "workflow.json");
			let workflowEvidence: unknown = null;
			try {
				workflowEvidence = await Bun.file(workflowFile).json();
			} catch (error) {
				workflowEvidence = { unavailable: errorText(error), file: workflowFile };
			}

			const store = await ProjectStore.open(f.home, await fs.realpath(f.cwd));
			let snapshot = await store.read();
			snapshot = await store.apply(
				{
					type: "create",
					title: "登录页中文验收任务",
					nextStep: "核对中文编辑稿与审批按键",
					acceptance: ["中文编辑稿在 resize 后保留", "审批拒绝仅影响本次"],
				},
				snapshot.revision,
			);
			const task = snapshot.tasks.at(-1);
			if (!task) throw new Error("Project task was not created");
			snapshot = await store.apply(
				{ type: "linkSession", taskId: task.id, session: { presetId: "legacy", sessionId } },
				snapshot.revision,
			);
			snapshot = await store.apply({ type: "stage", taskId: task.id, stage: "active" }, snapshot.revision);

			enabledTerminal.write("/project\r");
			await enabledTerminal.wait(
				() =>
					enabledTerminal!.normalized().includes(normalize("项目任务 · 列表")) &&
					enabledTerminal!.normalized().includes("T1"),
				"project overview",
				30_000,
			);
			const projectPhase = await runMatrix(enabledTerminal, "project-overview", {
				required: cols => {
					if (cols >= 80)
						return ["项目任务 · 列表", "T1 · 登录页中文验收任务", "下一步：核对中文编辑稿与审批按键"];
					if (cols >= 60) return ["项目任务 · 列表", "进度：已完成 0/1", "进行中 · 1"];
					return ["项目任务 · 列表"];
				},
				checks: ({ normalized, cols }) => ({
					projectProgressVisible: cols < 60 || normalized.includes(normalize("进度：已完成 0/1")),
					notMisreportedEmpty: !normalized.includes(normalize("还没有项目文件")),
				}),
				notes: ({ normalized }) => ({
					taskNumberVisible: normalized.includes("T1"),
					progressVisible: normalized.includes(normalize("进度：已完成 0/1")),
					recoveryHintVisible: normalized.includes("Esc"),
				}),
			});
			matrix.scenarios["project-overview"] = projectPhase;
			if (projectPhase.status === "failed") failures.push("project-overview resize matrix failed");

			enabledTerminal.resize(120, 32);
			await enabledTerminal.wait(
				() =>
					enabledTerminal!.normalized().includes(normalize("项目任务 · 列表")) &&
					enabledTerminal!.normalized().includes("T1"),
				"project overview restored",
				10_000,
			);
			// ConPTY can prefix the next non-ASCII key with a second ESC (Alt).
			// Use the document's other close key here. Exercise Esc on /todo and approval below.
			enabledTerminal.write(process.platform === "win32" ? "\x03" : "\x1b");
			await enabledTerminal.wait(
				() => !enabledTerminal!.normalized().includes(normalize("项目任务 · 列表")),
				"project overview closed",
				10_000,
			);
			await waitIdle(enabledTerminal, "project overview closed idle");
			let activeTaskVisible = true;
			try {
				await enabledTerminal.wait(
					() => {
						const current = enabledTerminal!.normalized();
						return (
							current.includes("T1") &&
							current.includes(normalize("登录页中文验收任务")) &&
							current.includes(normalize("本轮步骤 1/2"))
						);
					},
					"active task header",
					10_000,
				);
			} catch {
				activeTaskVisible = false;
			}
			check(activeTaskVisible, "active task number and round progress visible in sidebar/header");
			matrix.scenarios["active-task-summary"] = {
				status: activeTaskVisible ? "passed" : "failed",
				taskNumber: "T1",
				taskTitle: "登录页中文验收任务",
				roundProgress: "本轮步骤 1/2",
				workflowFile: workflowEvidence,
				screenExcerpt: evidenceExcerpt(enabledTerminal.screen()),
			};

			const requestsBeforeDraft = f.requests.length;
			enabledTerminal.write(DRAFT);
			await enabledTerminal.wait(
				() => enabledTerminal!.normalized().includes(normalize(DRAFT)),
				"chinese draft visible",
				10_000,
			);
			const draftPhase = await runMatrix(enabledTerminal, "chinese-draft-resize", {
				required: () => [DRAFT],
				checks: ({ normalized, cols }) => ({
					noNewModelRequest: f.requests.length === requestsBeforeDraft,
					hintVisible: normalized.includes(normalize("F3 资源")) || normalized.includes("操作"),
					permissionHintVisible: cols < 100 || normalized.includes(normalize("手动授权")),
				}),
			});
			matrix.scenarios["chinese-draft-resize"] = draftPhase;
			if (draftPhase.status === "failed") failures.push("chinese-draft-resize matrix failed");
			enabledTerminal.resize(120, 32);
			await enabledTerminal.wait(
				() => enabledTerminal!.normalized().includes(normalize(DRAFT)),
				"draft restored at 120x32",
				10_000,
			);
			enabledTerminal.write("\x03");
			await enabledTerminal.wait(
				() => !enabledTerminal!.normalized().includes(normalize(DRAFT)),
				"draft cleared",
				10_000,
			);
			check(f.requests.length === requestsBeforeDraft, "draft interactions sent no model request");

			const requestsBeforeTodo = f.requests.length;
			enabledTerminal.write("/todo\r");
			await enabledTerminal.wait(
				() => {
					const current = enabledTerminal!.normalized();
					return (
						current.includes(normalize("本轮步骤")) &&
						current.includes(normalize("整理中文编辑稿")) &&
						current.includes(normalize("复核终端布局"))
					);
				},
				"todo document",
				30_000,
			);
			const todoPhase = await runMatrix(enabledTerminal, "todo-resize", {
				required: cols =>
					cols >= 60 ? ["本轮步骤", "整理中文编辑稿", "复核终端布局", "/project"] : ["本轮步骤", "整理中文编辑稿"],
				checks: ({ normalized }) => ({
					noNewModelRequest: f.requests.length === requestsBeforeTodo,
					distinctFromProjectBoard: !normalized.includes(normalize("项目任务（浏览器工作台")),
					escapeHintVisible: normalized.includes("Esc"),
				}),
			});
			matrix.scenarios["todo-resize"] = todoPhase;
			if (todoPhase.status === "failed") failures.push("todo-resize matrix failed");
			enabledTerminal.resize(120, 32);
			await enabledTerminal.wait(
				() => enabledTerminal!.normalized().includes(normalize("本轮步骤")),
				"todo restored",
				10_000,
			);
			enabledTerminal.write("\x1b");
			await enabledTerminal.wait(
				() => !enabledTerminal!.normalized().includes(normalize("本轮步骤（Agent 在当前会话拆出的")),
				"todo closed",
				10_000,
			);
			await waitIdle(enabledTerminal, "todo closed idle");

			const requestsBeforeApproval = f.requests.length;
			enabledTerminal.write("APPROVAL_WRITE\r");
			await enabledTerminal.wait(
				() => {
					const current = enabledTerminal!.normalized();
					return (
						f.requests.length === requestsBeforeApproval + 1 &&
						current.includes(normalize("创建新文件")) &&
						current.includes(normalize("仅本次允许")) &&
						current.includes(normalize("Esc 拒绝本次"))
					);
				},
				"approval visible",
				60_000,
			);
			const approvalFileBeforeMatrix = await Bun.file(path.join(f.cwd, APPROVAL_FILE)).exists();
			const approvalPhase = await runMatrix(enabledTerminal, "approval-resize", {
				required: cols =>
					cols >= 60
						? ["创建新文件", "仅本次允许", "Esc 拒绝本次"]
						: ["批准 write", "创建新文件"],
				checks: () => ({ noWriteBeforeDecision: !approvalFileBeforeMatrix }),
				notes: ({ normalized }) => ({
					selectedChoiceVisible: normalized.includes(normalize("仅本次允许")),
					escapeHintVisible: normalized.includes(normalize("Esc 拒绝本次")),
				}),
			});
			matrix.scenarios["approval-resize"] = approvalPhase;
			if (approvalPhase.status === "failed") failures.push("approval-resize matrix failed");

			enabledTerminal.resize(120, 32);
			await enabledTerminal.wait(
				() =>
					enabledTerminal!.normalized().includes(normalize("Esc 拒绝本次")) &&
					enabledTerminal!.normalized().includes(normalize("创建新文件")),
				"approval restored at 120x32",
				10_000,
			);
			const approvalFileAfterMatrix = await Bun.file(path.join(f.cwd, APPROVAL_FILE)).exists();
			check(!approvalFileAfterMatrix, "approval resize matrix did not approve or write file");
			enabledTerminal.write("LEAK_SHOULD_BE_IGNORED");
			await Bun.sleep(250);
			const leakVisibleDuringApproval = enabledTerminal.normalized().includes("LEAK_SHOULD_BE_IGNORED");
			enabledTerminal.write("\x1b");
			await enabledTerminal.wait(
				() =>
					f.requests.length >= requestsBeforeApproval + 2 &&
					enabledTerminal!.normalized().includes("APPROVAL_WRITE_DONE") &&
					!enabledTerminal!.normalized().includes(normalize("创建新文件")) &&
					enabledTerminal!.idle(),
				"denied approval completes",
				60_000,
			);
			await Bun.sleep(120);
			const approvalFileExists = await Bun.file(path.join(f.cwd, APPROVAL_FILE)).exists();
			const leakAfterDenial = enabledTerminal.normalized().includes("LEAK_SHOULD_BE_IGNORED");
			const leakSentToModel = JSON.stringify(f.requests).includes("LEAK_SHOULD_BE_IGNORED");
			const isolationChecks: Record<string, boolean> = {
				typedKeysIgnoredDuringApproval: !leakVisibleDuringApproval,
				typedKeysNotLeftInDraft: !leakAfterDenial,
				typedKeysNotSentToModel: !leakSentToModel,
				escapeDeniedWithoutWritingFile: !approvalFileExists,
				modelTurnContinuedAfterDenial: enabledTerminal.normalized().includes("APPROVAL_WRITE_DONE"),
				onlyExpectedRequestDelta: f.requests.length === requestsBeforeApproval + 2,
			};
			for (const [name, passed] of Object.entries(isolationChecks))
				check(passed, `approval isolation: ${name}`);
			matrix.scenarios["approval-key-isolation"] = {
				status: Object.values(isolationChecks).every(Boolean) ? "passed" : "failed",
				checks: isolationChecks,
				requestsBefore: requestsBeforeApproval,
				requestsAfter: f.requests.length,
				screenExcerpt: evidenceExcerpt(enabledTerminal.screen()),
			};

			await Bun.write(store.file, "{ this is not valid project json");
			const beforeCorruptTodo = f.requests.length;
			enabledTerminal.write("/todo\r");
			await enabledTerminal.wait(
				() => enabledTerminal!.normalized().includes(normalize("本轮步骤（Agent 在当前会话拆出的")),
				"todo with corrupt project",
				30_000,
			);
			const todoScreen = enabledTerminal.normalized();
			const corruptTodo = {
				showsBothSteps: TASK_TITLES.every(title => todoScreen.includes(normalize(title))),
				keepsProjectEntry: todoScreen.includes("/project"),
				noProjectError: !todoScreen.includes(normalize("项目文件无法读取")),
				noNewModelRequest: f.requests.length === beforeCorruptTodo,
			};
			for (const [name, passed] of Object.entries(corruptTodo)) check(passed, `corrupt todo: ${name}`);
			matrix.scenarios["corrupt-todo"] = {
				status: Object.values(corruptTodo).every(Boolean) ? "passed" : "failed",
				checks: corruptTodo,
				screenExcerpt: evidenceExcerpt(enabledTerminal.screen()),
			};
			enabledTerminal.write("\x1b");
			await enabledTerminal.wait(
				() => !enabledTerminal!.normalized().includes(normalize("本轮步骤（Agent 在当前会话拆出的")),
				"corrupt todo closed",
				10_000,
			);
			await waitIdle(enabledTerminal, "corrupt todo closed idle");
			enabledTerminal.write("/project\r");
			await enabledTerminal.wait(
				() => enabledTerminal!.normalized().includes(normalize("项目文件无法读取")),
				"corrupt project overview",
				30_000,
			);
			const corruptInitial = enabledTerminal.normalized();
			const corruptChecks: Record<string, boolean> = {
				reportsUnreadableFile: corruptInitial.includes(normalize("项目文件无法读取")),
				explainsRecovery: corruptInitial.includes(normalize("请在工作台「项目」面板重新读取")),
				doesNotMisreportEmpty: !corruptInitial.includes(normalize("还没有项目文件")),
				doesNotMisreportNoTasks: !corruptInitial.includes(normalize("但还没有项目任务")),
			};
			const corruptPhase = await runMatrix(enabledTerminal, "corrupt-project-resize", {
				required: cols =>
					cols >= 60 ? ["项目文件无法读取", "请在工作台「项目」面板重新读取"] : ["项目文件无法读取"],
				checks: ({ normalized }) => ({
					notMisreportedEmpty: !normalized.includes(normalize("还没有项目文件")),
					notMisreportedNoTasks: !normalized.includes(normalize("但还没有项目任务")),
					recoveryTextPreserved: !normalized.includes("\uFFFD"),
				}),
				notes: ({ normalized }) => ({
					preservedOriginalMentioned: normalized.includes(normalize("原件已保留")),
				}),
			});
			const corruptKeys = Object.entries(corruptChecks);
			for (const [name, passed] of corruptKeys) check(passed, `corrupt project: ${name}`);
			if (corruptPhase.status === "failed") failures.push("corrupt-project-resize matrix failed");
			matrix.scenarios["corrupt-project"] = {
				status: corruptPhase.status === "passed" && corruptKeys.every(([, passed]) => passed) ? "passed" : "failed",
				checks: corruptChecks,
				matrix: corruptPhase,
				screenExcerpt: evidenceExcerpt(enabledTerminal.screen()),
			};
			enabledTerminal.resize(120, 32);
			await enabledTerminal.wait(
				() => enabledTerminal!.normalized().includes(normalize("项目文件无法读取")),
				"corrupt project restored at 120x32",
				10_000,
			);
			enabledTerminal.write("\x1b");
			await enabledTerminal.wait(
				() => !enabledTerminal!.normalized().includes(normalize("项目文件无法读取")),
				"corrupt project closed",
				10_000,
			);
			await waitIdle(enabledTerminal, "corrupt project closed idle");
			const enabledExit = await enabledTerminal.quit();
			enabledCleanup.exitCode = enabledExit?.exitCode ?? null;
			enabledCleanup.cancelled = enabledExit?.cancelled ?? null;
			enabledCleanup.timedOut = enabledExit?.timedOut ?? null;
			enabledCleanup.exited = enabledTerminal.exited;
			check(enabledExit?.exitCode === 0, "enabled terminal exited cleanly via /quit");
			enabledTerminal = undefined;

			f.config.workbench = { ...f.config.workbench, projectTasks: false };
			await saveConfig(f.home, f.config);
			await Bun.write(store.file, "{ this is not valid project json");

			disabledTerminal = await startTerminal(launcherSpec(f.home, f.cwd, 120, 32));
			await disabledTerminal.wait(
				() => disabledTerminal!.output.includes("输入已就绪"),
				"disabled terminal input ready",
				140_000,
			);
			await waitIdle(disabledTerminal, "disabled terminal idle");

			const disabledSetupBase = f.requests.length;
			disabledTerminal.write("SETUP_TASKS\r");
			await disabledTerminal.wait(
				() =>
					f.requests.length >= disabledSetupBase + 3 &&
					disabledTerminal!.normalized().includes("SETUP_TASKS_DONE") &&
					disabledTerminal!.idle(),
				"disabled terminal workflow setup",
				90_000,
			);

			const disabledTodoBase = f.requests.length;
			disabledTerminal.write("/todo\r");
			await disabledTerminal.wait(
				() => {
					const current = disabledTerminal!.normalized();
					return (
						current.includes(normalize("本轮步骤")) &&
						current.includes(normalize("整理中文编辑稿")) &&
						current.includes(normalize("/project"))
					);
				},
				"todo with disabled integration",
				30_000,
			);
			const disabledTodoScreen = disabledTerminal.normalized();
			const disabledTodoChecks: Record<string, boolean> = {
				roundStepsStillShown: disabledTodoScreen.includes(normalize("整理中文编辑稿")),
				pointsToProjectEntry: disabledTodoScreen.includes("/project"),
				doesNotClaimProjectDisabledInTodo: !disabledTodoScreen.includes(normalize("项目任务集成已关闭")),
				noNewModelRequest: f.requests.length === disabledTodoBase,
			};
			for (const [name, passed] of Object.entries(disabledTodoChecks))
				check(passed, `disabled todo: ${name}`);
			matrix.scenarios["disabled-todo"] = {
				status: Object.values(disabledTodoChecks).every(Boolean) ? "passed" : "failed",
				checks: disabledTodoChecks,
				screenExcerpt: evidenceExcerpt(disabledTerminal.screen()),
			};
			disabledTerminal.write("\x1b");
			await disabledTerminal.wait(
				() => !disabledTerminal!.normalized().includes(normalize("本轮步骤（Agent 在当前会话拆出的")),
				"disabled todo closed",
				10_000,
			);
			await waitIdle(disabledTerminal, "disabled todo closed idle");

			disabledTerminal.write("/project\r");
			await disabledTerminal.wait(
				() => {
					const current = disabledTerminal!.normalized();
					return (
						current.includes(normalize("项目任务 · 集成已关闭")) &&
						current.includes(normalize("项目任务集成已关闭")) &&
						current.includes("workbench.projectTasks")
					);
				},
				"disabled project recovery guidance",
				30_000,
			);
			const disabledScreen = disabledTerminal.normalized();
			const disabledChecks: Record<string, boolean> = {
				titleExplainsDisabled: disabledScreen.includes(normalize("项目任务 · 集成已关闭")),
				bodyExplainsIntegrationClosed: disabledScreen.includes(normalize("项目任务集成已关闭")),
				mentionsSetting: disabledScreen.includes("workbench.projectTasks"),
				explainsRecovery: disabledScreen.includes(normalize("请在浏览器工作台「设置」中开启")),
				doesNotReadCorruptFile: !disabledScreen.includes(normalize("项目文件无法读取")),
				doesNotMisreportEmpty: !disabledScreen.includes(normalize("还没有项目文件")),
				doesNotMisreportNoTasks: !disabledScreen.includes(normalize("但还没有项目任务")),
			};
			const disabledPhase = await runMatrix(disabledTerminal, "disabled-project-resize", {
				required: cols =>
					cols >= 60
						? ["项目任务 · 集成已关闭", "项目任务集成已关闭", "workbench.projectTasks"]
						: ["项目任务 · 集成已关闭"],
				checks: ({ normalized }) => ({
					doesNotReadCorruptFile: !normalized.includes(normalize("项目文件无法读取")),
					doesNotMisreportEmpty: !normalized.includes(normalize("还没有项目文件")),
					doesNotMisreportNoTasks: !normalized.includes(normalize("但还没有项目任务")),
				}),
				notes: ({ normalized }) => ({
					bodyClosedVisible: normalized.includes(normalize("项目任务集成已关闭")),
					recoveryVisible: normalized.includes("workbench.projectTasks"),
				}),
			});
			const disabledScroll = await scrollForText(disabledTerminal, ["workbench.projectTasks"], 18);
			const disabledKeys = Object.entries(disabledChecks);
			for (const [name, passed] of disabledKeys) check(passed, `disabled project: ${name}`);
			if (disabledPhase.status === "failed") failures.push("disabled-project-resize matrix failed");
			check(disabledScroll.found, "disabled recovery guidance reachable by scrolling at 40x9");
			matrix.scenarios["disabled-project"] = {
				status:
					disabledPhase.status === "passed" && disabledScroll.found && disabledKeys.every(([, passed]) => passed)
						? "passed"
						: "failed",
				checks: disabledChecks,
				matrix: disabledPhase,
				scrollAt40x9: disabledScroll,
				screenExcerpt: evidenceExcerpt(disabledTerminal.screen()),
			};
			disabledTerminal.write("\x1b");
			await disabledTerminal.wait(
				() => !disabledTerminal!.normalized().includes(normalize("项目任务 · 集成已关闭")),
				"disabled project closed",
				10_000,
			);
			await waitIdle(disabledTerminal, "disabled project closed idle");
			const disabledExit = await disabledTerminal.quit();
			disabledCleanup.exitCode = disabledExit?.exitCode ?? null;
			disabledCleanup.cancelled = disabledExit?.cancelled ?? null;
			disabledCleanup.timedOut = disabledExit?.timedOut ?? null;
			disabledCleanup.exited = disabledTerminal.exited;
			check(disabledExit?.exitCode === 0, "disabled terminal exited cleanly via /quit");
			disabledTerminal = undefined;

			const b07Phases = [
				projectPhase,
				draftPhase,
				todoPhase,
				approvalPhase,
				corruptPhase,
				disabledPhase,
			];
			matrix.scenarios["B-07"] = {
				status:
					b07Phases.every(phase => phase.status === "passed") &&
					matrix.scenarios["active-task-summary"] &&
					(matrix.scenarios["active-task-summary"] as { status?: string }).status === "passed" &&
					(matrix.scenarios["approval-key-isolation"] as { status?: string }).status === "passed"
						? "passed"
						: "failed",
				sizes: SIZES.map(([cols, rows]) => `${cols}x${rows}`),
				phases: {
					"project-overview": projectPhase,
					"chinese-draft-resize": draftPhase,
					"todo-resize": todoPhase,
					"approval-resize": approvalPhase,
					"corrupt-project-resize": corruptPhase,
					"disabled-project-resize": disabledPhase,
				},
				taskNumberAndRoundProgress: {
					status: activeTaskVisible ? "passed" : "failed",
					taskNumber: "T1",
					roundProgress: "本轮步骤 1/2",
				},
				approvalKeyIsolation: matrix.scenarios["approval-key-isolation"],
			};
			matrix.scenarios["B-08"] = {
				status:
					(matrix.scenarios["corrupt-project"] as { status?: string }).status === "passed" &&
					(matrix.scenarios["corrupt-todo"] as { status?: string }).status === "passed" &&
					(matrix.scenarios["disabled-project"] as { status?: string }).status === "passed" &&
					(matrix.scenarios["disabled-todo"] as { status?: string }).status === "passed"
						? "passed"
						: "failed",
				corruptFile: matrix.scenarios["corrupt-project"],
				todoWithCorruptFile: matrix.scenarios["corrupt-todo"],
				disabledIntegration: matrix.scenarios["disabled-project"],
				todoWhileDisabled: matrix.scenarios["disabled-todo"],
			};
		} finally {
			if (enabledTerminal) {
				const exit = await enabledTerminal.close();
				enabledCleanup.exitCode = exit?.exitCode ?? null;
				enabledCleanup.exited = enabledTerminal.exited;
			}
			if (disabledTerminal) {
				const exit = await disabledTerminal.close();
				disabledCleanup.exitCode = exit?.exitCode ?? null;
				disabledCleanup.exited = disabledTerminal.exited;
			}
			await f.close();
			fixtureClosed = true;
		}
	} catch (error) {
		matrix.error = errorText(error);
		failures.push(`unexpected error: ${matrix.error}`);
	} finally {
		if (enabledTerminal) {
			const exit = await enabledTerminal.close();
			enabledCleanup.exitCode = exit?.exitCode ?? null;
			enabledCleanup.exited = enabledTerminal.exited;
		}
		if (disabledTerminal) {
			const exit = await disabledTerminal.close();
			disabledCleanup.exitCode = exit?.exitCode ?? null;
			disabledCleanup.exited = disabledTerminal.exited;
		}
		matrix.cleanup = {
			enabledTerminal: enabledCleanup,
			disabledTerminal: disabledCleanup,
			fixtureClosed,
		};
		matrix.failures = failures;
		matrix.status = failures.length === 0 && matrix.probe.status === "passed" ? "passed" : "failed";
		matrix.generatedAt = new Date().toISOString();
		await writeMatrix(matrix);
		if (matrix.status === "failed") process.exitCode = 1;
	}
}

export async function startLocalProjectTerminal(home:string,cwd:string){
	const terminal=await startTerminal(launcherSpec(home,cwd,128,39));
	try{
		await terminal.wait(()=>terminal.output.includes("输入已就绪"),"等待本地隔离终端启动",140_000);
		await waitIdle(terminal,"当前终端空闲");
		return terminal;
	}catch(error){
		await terminal.close();
		throw error;
	}
}

if(import.meta.main)await main();
