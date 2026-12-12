import type { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";

/** Startup input never reaches the editor: bytes typed while hooks and the
 *  product input loop come up would otherwise be submitted as a real prompt. */
const QUIET_INTERVAL_MS = 50;
/** Continuous input must not fail the whole app; after this point the gate
 *  stays closed (nothing is submitted) but tells the user what is happening. */
const MAX_WAIT_MS = 2000;
/** After the budget, require a longer pause: a slow paste can gap its chunks. */
const OVERFLOW_QUIET_INTERVAL_MS = 250;

/**
 * Keep startup keys out of the editor until hooks and the product input loop are ready.
 *
 * Continuous input no longer rejects startup. The gate keeps discarding until the
 * terminal is quiet, then releases the editor and says that the startup bytes were
 * ignored, so nothing is auto-submitted and the next real input is accepted.
 */
export async function initializeProductInput(
	mode: InteractiveMode,
	initialize: () => Promise<void>,
	closed: Promise<void>,
	readySuffix?: () => string | undefined,
): Promise<void> {
	/** Any startup byte was consumed by the gate, not typed into the editor. */
	let discarded = false;
	/** Input did not stop within MAX_WAIT_MS; the user must retype it. */
	let overflowed = false;
	const removeGate = mode.ui.addInputListener(() => {
		discarded = true;
		return { consume: true };
	});
	let idleTimer: NodeJS.Timeout | undefined;
	let deadline: NodeJS.Timeout | undefined;
	const settled = Promise.withResolvers<void>();
	let waiting = false;
	const activity = () => {
		if (idleTimer) clearTimeout(idleTimer);
		idleTimer = setTimeout(() => settled.resolve(), overflowed ? OVERFLOW_QUIET_INTERVAL_MS : QUIET_INTERVAL_MS);
	};
	try {
		await initialize();
		// A painted editor does not mean the OS has delivered its cooked-mode
		// backlog yet. Drain until input has been quiet for one parser interval.
		waiting = true;
		void closed.then(() => {
			if (waiting) settled.reject(new Error("会话已关闭。"));
		});
		process.stdin.on("data", activity);
		activity();
		deadline = setTimeout(() => {
			overflowed = true;
			// Never reject: the app keeps initializing while the gate discards.
			// Re-evaluate the current burst against the longer overflow interval.
			activity();
			mode.showStatus("启动期间的输入仍在继续，已忽略；停止输入后会恢复编辑，请稍后重新输入。");
		}, MAX_WAIT_MS);
		await settled.promise;
		// Incomplete escape/paste sequences otherwise flush on a later timer,
		// after the gate opens, and contaminate the first actual prompt.
		mode.ui.terminal.discardPendingInput?.();
	} finally {
		waiting = false;
		if (idleTimer) clearTimeout(idleTimer);
		if (deadline) clearTimeout(deadline);
		process.stdin.removeListener("data", activity);
		removeGate();
	}
	const suffix = readySuffix?.();
	if (overflowed)
		mode.showStatus(`输入已恢复 · 启动期间的输入已忽略，请重新输入。${suffix ? ` · ${suffix}` : ""} / 命令 · $ 技能`);
	else if (discarded)
		mode.showStatus(`输入已就绪；已忽略启动期间的按键，请重新输入。${suffix ? ` · ${suffix}` : ""} / 命令 · $ 技能`);
	else mode.showStatus(`输入已就绪${suffix ? ` · ${suffix}` : ""} · / 命令 · $ 技能`);
}
