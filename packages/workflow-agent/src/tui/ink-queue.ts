import { snapshotEditorDraft, applyEditorDraft, type Draft } from "./session-drafts";
import type { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { RestoredQueuedMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isUserAuthoredQueuedMessage, queueChipText } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import { QueuedMessagesBand } from "@oh-my-pi/pi-tui/prompt/queued-messages";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { InkChoice } from "./ink-picker";

type Kind = "steering" | "followUp";
const labels = { steering: "引导", followUp: "后续" };
interface HeldMessage {
	kind: Kind;
	message: RestoredQueuedMessage;
}

interface Selection {
	action: "撤回" | "编辑" | "恢复";
	kind: Kind;
	take: () => RestoredQueuedMessage | undefined;
}

/** Withdrawn messages live only in this terminal. Never put them back onto an auto-draining queue. */
export class InkQueue {
	readonly #parked = new Map<string, Draft>();
	readonly #held = new Map<string, HeldMessage[]>();
	constructor(
		readonly mode: InteractiveMode,
		readonly edit: () => void,
	) {}

	get #sessionKey(): string {
		return this.mode.viewSession.sessionManager.getSessionId();
	}

	pause(steering: RestoredQueuedMessage[], followUp: RestoredQueuedMessage[]): void {
		if (!steering.length && !followUp.length) return;
		const key = this.mode.session.sessionManager.getSessionId();
		const held = this.#held.get(key) ?? [];
		for (const message of steering) held.push({ kind: "steering", message });
		for (const message of followUp) held.push({ kind: "followUp", message });
		this.#held.set(key, held);
	}

	#snapshot() {
		const queued = this.mode.viewSession.getQueuedMessages();
		const steering = [...queued.steering];
		const followUp = [...queued.followUp];
		if (!this.mode.focusedAgentId) {
			for (const entry of this.mode.compactionQueuedMessages) {
				(entry.mode === "steer" ? steering : followUp).push(entry.skillRecovery?.text ?? entry.text);
			}
		}
		return { steering, followUp, live: queued.liveSteered, held: this.#held.get(this.#sessionKey) ?? [] };
	}

	summary(): string {
		const { steering, followUp, held } = this.#snapshot();
		return [
			steering.length || followUp.length ? `引导 ${steering.length}，后续 ${followUp.length}` : "",
			held.length ? `暂存 ${held.length}（不会发送）` : "",
		]
			.filter(Boolean)
			.join(" · ");
	}

	render(): QueuedMessagesBand | undefined {
		const { steering, followUp, live, held } = this.#snapshot();
		const paused = (kind: Kind) => held.filter(entry => entry.kind === kind).map(entry => entry.message.text);
		const parked = this.#parked.get(this.#sessionKey);
		const groups = [
			{ label: "暂存草稿 · 仅本次终端保留", messages: parked ? [parked.text] : [] },
			{ label: "引导 · 正在接收，停止后可找回未送达内容", messages: steering.slice(0, live) },
			{ label: "引导 · 下一次可接收时", messages: steering.slice(live) },
			{ label: "后续 · 当前任务结束后", messages: followUp },
			{ label: "暂存引导 · 未发送，仅本次终端保留", messages: paused("steering") },
			{ label: "暂存后续 · 未发送，仅本次终端保留", messages: paused("followUp") },
		].filter(group => group.messages.length);
		if (!groups.length) return;
		for (const group of groups) group.messages = group.messages.map(text => sanitizeText(text) || "附件");
		const key = this.mode.keybindings.getKeys("app.message.dequeue")[0] ?? "alt+up";
		return new QueuedMessagesBand(groups, key, this.edit, "撤回、编辑或恢复");
	}

	async manage(choose: (title: string, items: readonly InkChoice[]) => Promise<string | undefined>): Promise<void> {
		const mode = this.mode;
		const session = mode.viewSession;
		const key = this.#sessionKey;
		const items: InkChoice[] = [];
		const actions = new Map<string, Selection>();
		const add = (kind: Kind, text: string, take: Selection["take"], paused = false) => {
			const options: Selection["action"][] = paused ? ["恢复"] : ["编辑", "撤回"];
			for (const action of options) {
				const value = String(items.length);
				items.push({
					value,
					label: `${action} ${labels[kind]} · ${text || "附件"}`,
					detail: action === "撤回" ? "移到本会话暂存，不再自动发送。" : "移到空白输入框，编辑后需手动发送。",
				});
				actions.set(value, { action, kind, take });
			}
		};
		for (const kind of ["steering", "followUp"] as const) {
			const queue = kind === "steering" ? session.agent.peekSteeringQueue() : session.agent.peekFollowUpQueue();
			for (const message of queue.filter(isUserAuthoredQueuedMessage)) {
				add(kind, queueChipText(message), () => session.takeQueuedMessage(message, kind));
			}
		}
		if (!mode.focusedAgentId) {
			for (const entry of mode.compactionQueuedMessages) {
				const text = entry.skillRecovery?.text ?? entry.text;
				add(entry.mode === "steer" ? "steering" : "followUp", text, () => {
					const index = mode.compactionQueuedMessages.indexOf(entry);
					if (index < 0) return;
					mode.compactionQueuedMessages.splice(index, 1);
					entry.skillRecovery?.reject();
					return { text, images: entry.images };
				});
			}
		}
		const held = this.#held.get(key);
		for (const entry of held ?? []) {
			add(
				entry.kind,
				entry.message.text,
				() => {
					const index = held!.indexOf(entry);
					if (index < 0) return;
					held!.splice(index, 1);
					if (!held!.length) this.#held.delete(key);
					return entry.message;
				},
				true,
			);
		}
		const occupied = () => !!(mode.editor.getText() || mode.editor.pendingImages.length);
		const parked = this.#parked.get(key);
		if (parked) items.push({ value: "retrieve", label: "取回暂存草稿", detail: "放回空白输入框，不发送。" });
		else if (occupied() && items.length)
			items.push({ value: "park", label: "暂存当前草稿", detail: "清空输入框以便编辑消息，草稿仅保留在本次终端。" });
		if (!items.length) {
			mode.showStatus(
				session.getQueuedMessages().liveSteered ? "正在接收引导，停止后可找回未送达内容。" : "没有待发消息。",
			);
			return;
		}
		const choice = await choose("管理待发消息 · 选择一条，暂存和恢复都不会发送", items);
		if (session !== mode.viewSession || key !== this.#sessionKey) return;
		if (choice === "park" && occupied() && !this.#parked.has(key)) {
			this.#parked.set(key, snapshotEditorDraft(mode.editor));
			mode.editor.clearDraft();
			mode.updatePendingMessagesDisplay();
			return;
		}
		if (choice === "retrieve" && parked && this.#parked.get(key) === parked) {
			if (occupied()) return mode.showStatus("输入框已有草稿，请先处理当前内容。");
			applyEditorDraft(mode.editor, parked);
			this.#parked.delete(key);
			mode.updatePendingMessagesDisplay();
			return;
		}
		const selected = actions.get(choice ?? "");
		if (!selected) return;
		const { action, kind, take } = selected;
		if (action !== "撤回" && (mode.editor.getText() || mode.editor.pendingImages.length)) {
			mode.showStatus("输入框已有草稿，请先处理草稿。所选消息保持原状态。");
			return;
		}
		const message = take();
		if (!message) {
			mode.showStatus("这条消息已离开待发列表，未做更改。");
			mode.updatePendingMessagesDisplay();
			return;
		}
		if (action !== "恢复")
			mode.locallySubmittedUserSignatures.delete(`${message.text}\u0000${message.images?.length ?? 0}`);
		if (action === "撤回") {
			const saved = this.#held.get(key) ?? [];
			saved.push({ kind, message });
			this.#held.set(key, saved);
			mode.showStatus(`已撤回${labels[kind]}，暂存于本会话，不会自动发送。`);
		} else {
			mode.editor.setDraft(message.text, message.images);
			mode.showStatus(
				`原${labels[kind]}已放入输入框，尚未发送。${session.isStreaming ? "请按提示选择发送时机。" : "发送后将开始新一轮。"}`,
			);
		}
		mode.updatePendingMessagesDisplay();
	}
}
