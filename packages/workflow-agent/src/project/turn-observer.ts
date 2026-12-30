import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import type { TaskAdmission } from "./dispatch";

/** Only an end from the turn opened by this idle prompt can finish its run.
 * A request to abort, a missing connection or a session switch is not an end. */
export async function observeTaskTurn(
	session: AgentSession,
	start: () => Promise<TaskAdmission>,
): Promise<TaskAdmission> {
	if (session.isStreaming) return { admitted: false, error: "执行端正在工作，说明仍在原输入区。" };
	const terminal = Promise.withResolvers<"finished" | "failed" | "stopped" | "interrupted">();
	let started = false;
	const release = session.subscribe(event => {
		if (event.type === "agent_start") {
			started = true;
			return;
		}
		if (!started || event.type !== "agent_end" || event.isTerminal === false) return;
		const answer = event.messages.findLast(message => message.role === "assistant");
		const reason = answer?.role === "assistant" ? answer.stopReason : undefined;
		release();
		terminal.resolve(
			reason === "aborted"
				? "stopped"
				: reason === "stop"
					? "finished"
					: reason === "error"
						? "failed"
						: "interrupted",
		);
	});
	try {
		const response = await start();
		if (!response.admitted) {
			release();
			return response;
		}
		return { ...response, turnEnd: terminal.promise };
	} catch (error) {
		release();
		throw error;
	}
}
