import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isTerminalTextAssistantAnswer } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import { prompt, sanitizeText } from "@oh-my-pi/pi-utils";
import { digest, redact } from "../storage";
import executePlan from "../prompts/execute-plan.md" with { type: "text" };

const REPLY = "z9t.plan.reply";
const PLAN = "z9t.plan.answer";
const APPLIED = "z9t.plan.started";
export interface PlanDocument {
	id: string;
	version: number;
	text: string;
	started?: boolean;
}

// Store references, not a second copy of the conversation. The marker is
// never sent to a model and only makes sense on the originating branch.
export function recordPlanReply(manager: SessionManager): void {
	const entry = manager.getBranchView().findLast(item => item.type === "message");
	if (entry?.type !== "message" || !isTerminalTextAssistantAnswer(entry.message)) return;
	manager.appendCustomEntry(REPLY, entry.id);
}

export function submitPlan(manager: SessionManager, replyId: string | undefined, inPlan: boolean): void {
	if (!inPlan) throw new Error("请先用 /plan on 进入只读计划模式。");
	if (!replyId || replyId !== planReplyId(manager))
		throw new Error("请核对最新完整回复，已提交或过期的回复不能再次提交。");
	manager.appendCustomEntry(PLAN, replyId);
}

const cache = new WeakMap<SessionManager, { leaf: string | null; docs: PlanDocument[]; replyId?: string }>();
function planState(manager: SessionManager) {
	const leaf = manager.getLeafId();
	const previous = cache.get(manager);
	if (previous && previous.leaf === leaf) return previous;
	const docs: PlanDocument[] = [];
	let replyId: string | undefined;
	let lastMessageId: string | undefined;
	for (const marker of manager.getBranchView()) {
		if (marker.type === "message") {
			lastMessageId = marker.id;
			replyId = undefined;
			continue;
		}
		if (marker.type !== "custom" || typeof marker.data !== "string") continue;
		if (marker.customType === APPLIED) {
			const last = docs.at(-1);
			if (last && last.id === marker.data) last.started = true;
			continue;
		}
		if (marker.customType !== PLAN && marker.customType !== REPLY) continue;
		if (marker.customType === REPLY && marker.data !== lastMessageId) continue;
		const entry = manager.getEntry(marker.data);
		if (entry?.type !== "message" || !isTerminalTextAssistantAnswer(entry.message)) continue;
		const raw = entry.message.content
			.filter(item => item.type === "text")
			.map(item => item.text)
			.join("\n");
		const text = sanitizeText(String(redact(raw))).trim();
		if (!text) continue;
		if (marker.customType === REPLY) {
			if (text.length <= 128000) replyId = entry.id;
			continue;
		}
		replyId = undefined;
		const id = digest(JSON.stringify([manager.getSessionId(), marker.id, text]));
		docs.push({ id, version: docs.length + 1, text });
	}
	const state = { leaf, docs, replyId };
	cache.set(manager, state);
	return state;
}

export function planReplyId(manager: SessionManager) {
	return planState(manager).replyId;
}

export function planDocuments(manager: SessionManager) {
	return planState(manager).docs;
}

export function latestPlan(manager: SessionManager) {
	const doc = planDocuments(manager).at(-1);
	return doc && { id: doc.id, version: doc.version, started: doc.started };
}

export function readPlan(manager: SessionManager, id: string) {
	const docs = planDocuments(manager);
	const document = docs.find(doc => doc.id === id);
	if (!document) throw new Error("找不到该版本的计划，请重新打开。");
	if (document.text.length > 128000) throw new Error("计划过长，请查看原回复并让模型缩短后重新提交。");
	return { document, versions: docs.map(({ id, version, started }) => ({ id, version, started })) };
}

export function executionPrompt(manager: SessionManager, id: string): string {
	const latest = latestPlan(manager);
	if (!latest || latest.id !== id || latest.started) throw new Error("计划已更新或执行过，请重新核对最新版本。");
	const { document } = readPlan(manager, id);
	// Model-generated @paths must not be interpreted as user requests to attach local files.
	const text = JSON.stringify(document.text).replaceAll("@", "\\u0040");
	return prompt.render(executePlan, { version: document.version, text });
}

export function markStarted(manager: SessionManager, id: string): void {
	manager.appendCustomEntry(APPLIED, id);
}
