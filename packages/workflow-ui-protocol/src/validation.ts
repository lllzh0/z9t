import {
	GUI_FORBIDDEN_PAYLOAD_KEYS,
	GUI_PROTOCOL_VERSION,
	MAX_APPROVAL_PARAMETERS_CHARS,
	MAX_APPROVAL_REASON_CHARS,
	MAX_APPROVAL_REVIEW_CHARS,
	MAX_APPROVAL_TARGET_CHARS,
	MAX_APPROVAL_TOOL_CHARS,
	MAX_CHAT_MESSAGE_CHARS,
	MAX_INTERACTION_DETAIL_CHARS,
	MAX_INTERACTION_OPTION_CHARS,
	MAX_INTERACTION_OPTIONS,
	MAX_INTERACTION_TITLE_CHARS,
	MAX_SESSION_TITLE_CHARS,
	MAX_IMAGE_ATTACHMENTS,
	MAX_IMAGE_ATTACHMENT_BYTES,
	MAX_IMAGE_ATTACHMENT_TOTAL_BYTES,
	MAX_IMAGE_ATTACHMENT_NAME_CHARS,
	IMAGE_ATTACHMENT_MIME_TYPES,
	type ApprovalMode,
	type ApprovalSummary,
	type CodeMode,
	type GuiCommand,
	type GuiInteractionAnswer,
	type PendingInteraction,
	type ProjectApplyCommandWire,
	type RuntimeScope,
	type UiStateUpdateWire,
} from "./protocol";

import { MAX_TASK_NEXT_STEP_CHARS } from "@z9t/tasks-core";
import { MAX_PROJECT_MEMORY_CHARS, PROJECT_MEMORY_MODES } from "./project-memory";
import { UI_MODES } from "./intelligent-ui/contract";
import { MAX_PERSONAL_MEMORY_CHARS, PERSONAL_MEMORY_KINDS } from "./personal-memory";
import { CHAT_SOULS } from "./chat-soul";

const MAX_ID_CHARS = 200;
const MAX_MESSAGE_CHARS = MAX_CHAT_MESSAGE_CHARS;
const MAX_PROMPT_CHARS = 20_000;
const MAX_TICKET_CHARS = 512;
const MAX_WORKSPACE_PATH_CHARS = 4096;
const MAX_FILE_PREVIEW_DIFF_CHARS = 2_000_000;

export type GuiProtocolErrorCode =
	| "not_object"
	| "bad_version"
	| "bad_field"
	| "bad_target"
	| "unknown_command"
	| "forbidden_payload";

/** Thrown by the command parser; `path` points at the first invalid field. */
export class GuiProtocolError extends Error {
	readonly code: GuiProtocolErrorCode;
	readonly path: string;

	constructor(code: GuiProtocolErrorCode, path: string, message: string) {
		super(message);
		this.name = "GuiProtocolError";
		this.code = code;
		this.path = path;
	}
}

function fail(code: GuiProtocolErrorCode, path: string, message: string): never {
	throw new GuiProtocolError(code, path, message);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: Record<string, unknown>, key: string, path: string, maxLength: number): string {
	const raw = value[key];
	if (typeof raw !== "string" || raw.trim().length === 0)
		fail("bad_field", `${path}.${key}`, `${key} 必须是非空字符串`);
	if (raw.length > maxLength) fail("bad_field", `${path}.${key}`, `${key} 超出长度上限`);
	// Reject control characters: ids travel in URLs/socket frames and must stay printable.
	if (/[\u0000-\u001f\u007f]/.test(raw)) fail("bad_field", `${path}.${key}`, `${key} 包含控制字符`);
	return raw;
}

function optionalString(value: Record<string, unknown>, key: string, path: string, maxLength: number): void {
	const raw = value[key];
	if (raw === undefined) return;
	if (typeof raw !== "string" || raw.length === 0 || raw.length > maxLength)
		fail("bad_field", `${path}.${key}`, `${key} 必须是非空字符串`);
}

function optionalNonNegativeInteger(value: Record<string, unknown>, key: string, path: string): void {
	const raw = value[key];
	if (raw === undefined) return;
	if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0)
		fail("bad_field", `${path}.${key}`, `${key} 必须是非负整数`);
}

function requireBoolean(value: Record<string, unknown>, key: string, path: string): void {
	if (typeof value[key] !== "boolean") fail("bad_field", `${path}.${key}`, `${key} 必须是布尔值`);
}

function optionalBoolean(value: Record<string, unknown>, key: string, path: string): void {
	if (value[key] !== undefined) requireBoolean(value, key, path);
}

/** Free text may contain newlines (commands, reasons); IDs use requireString. */
function requireText(value: Record<string, unknown>, key: string, path: string, maxLength: number): string {
	const raw = value[key];
	if (typeof raw !== "string" || raw.trim().length === 0)
		fail("bad_field", `${path}.${key}`, `${key} 必须是非空字符串`);
	if (raw.length > maxLength) fail("bad_field", `${path}.${key}`, `${key} 超出长度上限`);
	if (raw.includes("\0")) fail("bad_field", `${path}.${key}`, `${key} 包含无效字符`);
	return raw;
}

function requireBoundedText(value: Record<string, unknown>, key: string, path: string, maxLength: number): string {
	const raw = value[key];
	if (typeof raw !== "string") fail("bad_field", `${path}.${key}`, `${key} 必须是字符串`);
	if (raw.length > maxLength) fail("bad_field", `${path}.${key}`, `${key} 超出长度上限`);
	if (raw.includes("\0")) fail("bad_field", `${path}.${key}`, `${key} 包含无效字符`);
	return raw;
}

/**
 * Chat text is free text: line endings normalize to LF, tabs and newlines are
 * allowed, but other C0 controls, C1 controls, and bidi overrides are not.
 * Zero-width joiners are intentionally allowed so Chinese text and emoji
 * sequences keep rendering correctly.
 */
const CHAT_UNSAFE_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0080-\u009f\u202a-\u202e\u2066-\u2069]/;

function requireChatText(
	value: Record<string, unknown>,
	key: string,
	path: string,
	maxLength: number,
	allowEmpty: boolean,
): string {
	const raw = value[key];
	if (typeof raw !== "string") fail("bad_field", `${path}.${key}`, `${key} 必须是字符串`);
	const text = raw.replace(/\r\n?/g, "\n");
	if (!allowEmpty && text.trim().length === 0)
		fail("bad_field", `${path}.${key}`, `${key} 必须是非空字符串`);
	if (text.length > maxLength) fail("bad_field", `${path}.${key}`, `${key} 超出长度上限`);
	if (CHAT_UNSAFE_CHARS.test(text))
		fail("bad_field", `${path}.${key}`, `${key} 包含控制字符或双向覆盖字符`);
	value[key] = text;
	return text;
}

function requireEnum(value: Record<string, unknown>, key: string, path: string, allowed: readonly string[]): void {
	const raw = value[key];
	if (typeof raw !== "string" || !allowed.includes(raw))
		fail("bad_field", `${path}.${key}`, `${key} 必须是 ${allowed.join(" / ")} 之一`);
}

function requireOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) fail("bad_field", `${path ? `${path}.` : ""}${key}`, `不允许的字段：${key}`);
	}
}

function requireSession(value: Record<string, unknown>, path: string): void {
	const raw = value.session;
	if (!isObject(raw)) fail("bad_field", `${path}.session`, "session 必须是对象");
	requireOnlyKeys(raw, ["presetId", "sessionId"], `${path}.session`);
	requireString(raw, "presetId", `${path}.session`, MAX_ID_CHARS);
	requireString(raw, "sessionId", `${path}.session`, MAX_ID_CHARS);
	requireNoForbiddenKeys(raw, `${path}.session`);
}

function requireModel(value: Record<string, unknown>, path: string): void {
	const raw = value.model;
	if (!isObject(raw)) fail("bad_field", `${path}.model`, "model 必须是对象");
	requireOnlyKeys(raw, ["provider", "id", "key", "thinkingLevel"], `${path}.model`);
	requireString(raw, "provider", `${path}.model`, MAX_ID_CHARS);
	requireString(raw, "id", `${path}.model`, MAX_ID_CHARS);
	if (raw.key !== undefined) requireString(raw, "key", `${path}.model`, MAX_ID_CHARS);
	optionalString(raw, "thinkingLevel", `${path}.model`, MAX_ID_CHARS);
	requireNoForbiddenKeys(raw, `${path}.model`);
}

const APPROVAL_DECISIONS = ["once", "session", "deny"] as const;
const ACCESS_DECISIONS = ["once", "run", "deny"] as const;
const INTERACTION_KINDS = ["approval", "tool-access", "resource-access", "question"] as const;
const APPROVAL_SUMMARY_KINDS = ["read", "write", "execute", "network", "external", "unknown"] as const;
const APPROVAL_RISK_LEVELS = ["low", "medium", "high", "unknown"] as const;
const FILE_PREVIEW_OPERATIONS = ["create", "overwrite", "replace"] as const;
const APPROVAL_SENSITIVE_PARAMETER_KEYS =
	/^(?:apiKey|auth|authorization|credentials|env|token|password|secret)$/i;
const APPROVAL_PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function requireAnswer(value: Record<string, unknown>, path: string): void {
	const raw = value.answer;
	if (!isObject(raw)) fail("bad_field", `${path}.answer`, "answer 必须是对象");
	const kind = raw.kind;
	if (typeof kind !== "string") fail("bad_field", `${path}.answer.kind`, "answer.kind 缺失");
	switch (kind) {
		case "approval":
			requireOnlyKeys(raw, ["kind", "decision", "reason"], `${path}.answer`);
			requireEnum(raw, "decision", `${path}.answer`, APPROVAL_DECISIONS);
			if (raw.reason !== undefined) {
				// A reason only narrows a denial; attaching it to an approval would
				// let the browser send instructions the card never displayed.
				if (raw.decision !== "deny")
					fail("bad_field", `${path}.answer.reason`, "只有拒绝答复可以携带理由");
				if (typeof raw.reason !== "string")
					fail("bad_field", `${path}.answer.reason`, "拒绝理由必须是字符串");
				const reason = raw.reason.trim();
				if (!reason) fail("bad_field", `${path}.answer.reason`, "拒绝理由不能为空；不说明时请直接拒绝");
				if (raw.reason.length > MAX_APPROVAL_REASON_CHARS)
					fail("bad_field", `${path}.answer.reason`, "拒绝理由超出长度上限");
				if (raw.reason.includes("\0")) fail("bad_field", `${path}.answer.reason`, "拒绝理由包含无效字符");
			}
			break;
		case "tool-access":
		case "resource-access":
			requireOnlyKeys(raw, ["kind", "decision"], `${path}.answer`);
			requireEnum(raw, "decision", `${path}.answer`, ACCESS_DECISIONS);
			break;
		case "question":
			if (raw.status === "cancelled") {
				requireOnlyKeys(raw, ["kind", "status"], `${path}.answer`);
				break;
			}
			if (raw.status !== "answered")
				fail("bad_field", `${path}.answer.status`, "question 结果必须是 answered 或 cancelled");
			requireOnlyKeys(raw, ["kind", "status", "value"], `${path}.answer`);
			if (typeof raw.value !== "string") fail("bad_field", `${path}.answer.value`, "question 回答必须是字符串");
			if (raw.value.length > MAX_PROMPT_CHARS)
				fail("bad_field", `${path}.answer.value`, "question 回答超出长度上限");
			break;
		default:
			fail("bad_field", `${path}.answer.kind`, "未知的交互类型");
	}
	requireNoForbiddenKeys(raw, `${path}.answer`);
}

/**
 * Approval parameters are display data: sensitive keys must already carry the
 * redaction marker, while prototype-pollution keys are never displayable.
 */
function validateApprovalParameters(value: unknown, path: string, depth = 0): void {
	if (depth > 20) fail("bad_field", path, "parameters 嵌套过深");
	if (Array.isArray(value)) {
		for (const [index, entry] of value.entries()) validateApprovalParameters(entry, `${path}.${index}`, depth + 1);
		return;
	}
	if (!isObject(value)) return;
	for (const [key, entry] of Object.entries(value)) {
		const normalizedKey = key.trim();
		if (APPROVAL_PROTOTYPE_KEYS.has(normalizedKey))
			fail("forbidden_payload", `${path}.${key}`, "参数不允许原型污染字段");
		if (APPROVAL_SENSITIVE_PARAMETER_KEYS.test(normalizedKey)) {
			if (entry !== "[REDACTED]")
				fail("forbidden_payload", `${path}.${key}`, "敏感参数必须先遮盖为 [REDACTED]");
			continue;
		}
		validateApprovalParameters(entry, `${path}.${key}`, depth + 1);
	}
}

/**
 * Validates the structured approval context before a workbench renders it.
 * `manual` summaries are allowed to carry an unknown risk; they still need a
 * reason because that reason is what the card explains.
 */
export function parseApprovalSummary(input: unknown, path = "approvalSummary"): ApprovalSummary {
	if (!isObject(input)) fail("not_object", path, "授权摘要必须是对象");
	requireOnlyKeys(
		input,
		["tool", "kind", "target", "cwd", "parameters", "sandboxed", "networkAllowed", "timeoutMs", "review"],
		path,
	);
	requireString(input, "tool", path, MAX_APPROVAL_TOOL_CHARS);
	requireEnum(input, "kind", path, APPROVAL_SUMMARY_KINDS);
	requireText(input, "target", path, MAX_APPROVAL_TARGET_CHARS);
	requireString(input, "cwd", path, MAX_WORKSPACE_PATH_CHARS);
	if (input.parameters !== undefined) {
		if (!isObject(input.parameters)) fail("bad_field", `${path}.parameters`, "parameters 必须是对象");
		let serialized: string | undefined;
		try {
			serialized = JSON.stringify(input.parameters);
		} catch {
			fail("bad_field", `${path}.parameters`, "parameters 必须是可序列化的对象");
		}
		if (typeof serialized !== "string") fail("bad_field", `${path}.parameters`, "parameters 必须是可序列化的对象");
		if (serialized.length > MAX_APPROVAL_PARAMETERS_CHARS)
			fail("bad_field", `${path}.parameters`, "parameters 超出长度上限");
		validateApprovalParameters(input.parameters, `${path}.parameters`);
	}
	requireBoolean(input, "sandboxed", path);
	requireBoolean(input, "networkAllowed", path);
	optionalNonNegativeInteger(input, "timeoutMs", path);
	const review = input.review;
	if (!isObject(review)) fail("bad_field", `${path}.review`, "review 必须是对象");
	requireOnlyKeys(review, ["risk", "reason", "manual"], `${path}.review`);
	requireEnum(review, "risk", `${path}.review`, APPROVAL_RISK_LEVELS);
	// A reviewer is allowed to return an empty reason; the card can still say why.
	requireBoundedText(review, "reason", `${path}.review`, MAX_APPROVAL_REVIEW_CHARS);
	requireBoolean(review, "manual", `${path}.review`);
	return { ...input } as unknown as ApprovalSummary;
}

function validateFilePreview(input: unknown, path: string): void {
	if (!isObject(input)) fail("bad_field", path, "filePreview 必须是对象");
	requireOnlyKeys(
		input,
		[
			"target",
			"operation",
			"diff",
			"addedLines",
			"removedLines",
			"replaceAll",
			"truncated",
			"redacted",
			"hiddenControls",
		],
		path,
	);
	requireText(input, "target", path, MAX_APPROVAL_TARGET_CHARS);
	requireEnum(input, "operation", path, FILE_PREVIEW_OPERATIONS);
	requireBoundedText(input, "diff", path, MAX_FILE_PREVIEW_DIFF_CHARS);
	optionalNonNegativeInteger(input, "addedLines", path);
	optionalNonNegativeInteger(input, "removedLines", path);
	optionalBoolean(input, "replaceAll", path);
	requireBoolean(input, "truncated", path);
	optionalBoolean(input, "redacted", path);
	optionalBoolean(input, "hiddenControls", path);
}

function requireRuntimeScope(value: unknown, path: string): void {
	if (!isObject(value)) fail("bad_target", path, "交互作用域必须是对象");
	requireOnlyKeys(value, ["kind", "projectId", "presetId", "sessionId", "generation"], path);
	if (value.kind !== "runtime") fail("bad_target", `${path}.kind`, "交互作用域必须是 runtime");
	requireString(value, "projectId", path, MAX_ID_CHARS);
	requireString(value, "presetId", path, MAX_ID_CHARS);
	requireString(value, "sessionId", path, MAX_ID_CHARS);
	requireNonNegativeInteger(value, "generation", path);
}

/**
 * Machine-checked shape for a pending interaction. An omitted `approvalSummary`
 * is valid so an older worker can still ask questions; when present, the
 * structured fields are validated rather than trusted because the card renders
 * them as the reason a human is being asked.
 */
export function parsePendingInteraction(input: unknown): PendingInteraction {
	const path = "interaction";
	if (!isObject(input)) fail("not_object", path, "交互请求必须是对象");
	requireOnlyKeys(
		input,
		[
			"requestId",
			"scope",
			"kind",
			"title",
			"sideChannelId",
			"detail",
			"filePreview",
			"approvalSummary",
			"options",
			"createdAt",
		],
		path,
	);
	requireString(input, "requestId", path, MAX_ID_CHARS);
	requireRuntimeScope(input.scope, `${path}.scope`);
	requireEnum(input, "kind", path, INTERACTION_KINDS);
	requireText(input, "title", path, MAX_INTERACTION_TITLE_CHARS);
	if (input.sideChannelId !== undefined) requireString(input, "sideChannelId", path, MAX_ID_CHARS);
	if (input.detail !== undefined) requireText(input, "detail", path, MAX_INTERACTION_DETAIL_CHARS);
	if (input.filePreview !== undefined) validateFilePreview(input.filePreview, `${path}.filePreview`);
	if (input.approvalSummary !== undefined) parseApprovalSummary(input.approvalSummary, `${path}.approvalSummary`);
	if (input.options !== undefined) {
		if (!Array.isArray(input.options) || input.options.length > MAX_INTERACTION_OPTIONS)
			fail("bad_field", `${path}.options`, `options 必须是最多 ${MAX_INTERACTION_OPTIONS} 项的数组`);
		for (const [index, option] of input.options.entries()) {
			const optionPath = `${path}.options.${index}`;
			if (!isObject(option)) fail("bad_field", optionPath, "选项必须是对象");
			requireOnlyKeys(option, ["value", "label", "description"], optionPath);
			requireString(option, "value", optionPath, MAX_INTERACTION_OPTION_CHARS);
			requireString(option, "label", optionPath, MAX_INTERACTION_OPTION_CHARS);
			optionalString(option, "description", optionPath, MAX_INTERACTION_OPTION_CHARS);
		}
	}
	requireNonNegativeInteger(input, "createdAt", path);
	// approvalSummary.parameters is display data whose sensitive keys were
	// redacted by the producer; the generic credential-key guard would reject
	// legitimate model argument names such as env/auth/token.
	const withoutSummary = { ...input };
	delete withoutSummary.approvalSummary;
	requireNoForbiddenKeys(withoutSummary, path);
	return { ...input } as unknown as PendingInteraction;
}

function requireTarget(value: Record<string, unknown>, kind: "workspace" | "runtime"): void {
	const raw = value.target;
	if (!isObject(raw)) fail("bad_target", "target", "target 必须是对象");
	if (raw.kind !== kind) fail("bad_target", "target.kind", `该命令需要 ${kind} 作用域`);
	requireOnlyKeys(
		raw,
		kind === "runtime" ? ["kind", "projectId", "presetId", "sessionId", "generation"] : ["kind", "projectId"],
		"target",
	);
	requireString(raw, "projectId", "target", MAX_ID_CHARS);
	if (kind === "runtime") {
		requireString(raw, "presetId", "target", MAX_ID_CHARS);
		requireString(raw, "sessionId", "target", MAX_ID_CHARS);
		if (typeof raw.generation !== "number" || !Number.isSafeInteger(raw.generation) || raw.generation < 0)
			fail("bad_target", "target.generation", "generation 必须是非负整数");
	}
	requireNoForbiddenKeys(raw, "target");
}

function requireNoForbiddenKeys(value: unknown, path: string, depth = 0): void {
	if (depth > 6 || !isObject(value)) return;
	for (const [key, nested] of Object.entries(value)) {
		if ((GUI_FORBIDDEN_PAYLOAD_KEYS as readonly string[]).includes(key))
			fail("forbidden_payload", `${path}.${key}`, "GUI 协议不允许携带凭据/环境字段");
		requireNoForbiddenKeys(nested, `${path}.${key}`, depth + 1);
	}
}

/**
 * Validates image attachments before they reach the worker. The browser may
 * downscale, but the server enforces the same closed mime list and byte caps;
 * `data` is base64 without a data: prefix so URLs/credentials cannot pose as bytes.
 */
function parseImageAttachments(value: Record<string, unknown>, path: string): number {
	const images = value.images;
	if (images === undefined) return 0;
	if (!Array.isArray(images)) fail("bad_field", `${path}.images`, "images 必须是数组");
	if (!images.length) fail("bad_field", `${path}.images`, "images 不能为空数组");
	if (images.length > MAX_IMAGE_ATTACHMENTS)
		fail("bad_field", `${path}.images`, `每条消息最多 ${MAX_IMAGE_ATTACHMENTS} 张图片`);
	let total = 0;
	for (const [index, raw] of images.entries()) {
		const itemPath = `${path}.images[${index}]`;
		if (!isObject(raw)) fail("bad_field", itemPath, "图片附件必须是对象");
		requireOnlyKeys(raw, ["mimeType", "data", "name"], itemPath);
		requireEnum(raw, "mimeType", itemPath, IMAGE_ATTACHMENT_MIME_TYPES);
		const data = raw.data;
		if (typeof data !== "string" || data.length === 0) fail("bad_field", `${itemPath}.data`, "缺少图片数据");
		const maxBase64 = Math.ceil((MAX_IMAGE_ATTACHMENT_BYTES * 4) / 3) + 4;
		if (data.length > maxBase64) fail("bad_field", `${itemPath}.data`, "图片超过单张大小上限");
		if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data))
			fail("bad_field", `${itemPath}.data`, "图片数据必须是 base64");
		const bytes = Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
		if (bytes <= 0) fail("bad_field", `${itemPath}.data`, "图片数据为空");
		total += bytes;
		if (raw.name !== undefined) {
			const name = raw.name;
			if (
				typeof name !== "string" ||
				name.length > MAX_IMAGE_ATTACHMENT_NAME_CHARS ||
				/[\u0000-\u001f\u007f]/.test(name)
			)
				fail("bad_field", `${itemPath}.name`, "图片名称无效");
		}
	}
	if (total > MAX_IMAGE_ATTACHMENT_TOTAL_BYTES)
		fail("bad_field", `${path}.images`, "图片总量超过每条消息上限");
	return images.length;
}

/**
 * Parses one browser command. Throws {@link GuiProtocolError}; the server must
 * reject rather than repair, because a repaired command could approve a
 * different action than the one the browser displayed.
 */
export function parseGuiCommand(input: unknown): GuiCommand {
	if (!isObject(input)) fail("not_object", "", "命令必须是 JSON 对象");
	if (input.v !== GUI_PROTOCOL_VERSION) fail("bad_version", "v", `协议版本必须是 ${GUI_PROTOCOL_VERSION}`);
	requireString(input, "commandId", "", MAX_ID_CHARS);
	requireString(input, "controllerId", "", MAX_ID_CHARS);
	const type = input.type;
	if (typeof type !== "string") fail("unknown_command", "type", "缺少命令类型");
	requireNoForbiddenKeys(input, "");

	switch (type) {
		case "sessions.list":
		case "resources.read":
		case "traces.list":
		case "settings.read":
		case "memory.read":
		case "ui.read":
		case "files.openRoot":
		case "jobs.list":
		case "sessions.new":
			requireTarget(input, "workspace");
			if(type==="sessions.new"&&input.reviewTask!==undefined){
				const review=input.reviewTask;
				if(!isObject(review))fail("bad_field","reviewTask","请明确指定任务和执行");
				requireString(review,"taskId","reviewTask",MAX_ID_CHARS);
				requireString(review,"runId","reviewTask",MAX_ID_CHARS);
				requireNonNegativeInteger(review,"expectedRevision","reviewTask");
			}
			break;
		case "terminal.run": {
			requireTarget(input, "runtime");
			requireOnlyKeys(
				input,
				[
					"v",
					"type",
					"commandId",
					"controllerId",
					"target",
					"command",
					"confirmed",
					"cwd",
					"permissions",
					"terminalRevision",
				],
				"",
			);
			requireString(input, "cwd", "", MAX_WORKSPACE_PATH_CHARS);
			requireEnum(input, "permissions", "", ["manual", "auto", "full"] satisfies ApprovalMode[]);
			requireNonNegativeInteger(input, "terminalRevision", "");
			const text = requireText(input, "command", "", 16000);
			if (CHAT_UNSAFE_CHARS.test(text) || /\r/.test(text)) fail("bad_field", "command", "命令含不可显示的字符");
			if (input.confirmed !== true) fail("bad_field", "confirmed", "请核对命令后再执行");
			break;
		}
		case "terminal.resumeInput":
		case "terminal.input": {
			requireTarget(input, "runtime");
			const resume = input.type === "terminal.resumeInput";
			requireOnlyKeys(
				input,
				[
					"v",
					"type",
					"commandId",
					"controllerId",
					"target",
					"jobId",
					"terminalRevision",
					resume ? "confirmed" : "line",
				],
				"",
			);
			requireNonNegativeInteger(input, "terminalRevision", "");
			requireString(input, "jobId", "", MAX_ID_CHARS);
			if (resume) {
				if (input.confirmed !== true) fail("bad_field", "confirmed", "请确认恢复原进程输入");
				break;
			}
			const line = requireBoundedText(input, "line", "", 4096);
			if (CHAT_UNSAFE_CHARS.test(line) || /[\r\n]/.test(line)) fail("bad_field", "line", "每次只能输入一行");
			break;
		}
		case "workspaces.browse":
		case "workspaces.select":
		case "workspaces.sessions":
			requireTarget(input, "workspace");
			requireOnlyKeys(
				input,
				[
					"v",
					"type",
					"commandId",
					"controllerId",
					"target",
					"path",
					...(type === "workspaces.select" ? ["session"] : []),
				],
				"",
			);
			if (type !== "workspaces.browse" || input.path !== undefined)
				requireString(input, "path", "", MAX_WORKSPACE_PATH_CHARS);
			if (type === "workspaces.select" && input.session !== undefined) requireSession(input, "");
			break;
		case "files.list":
		case "files.preview":
		case "files.open":
			requireTarget(input, "workspace");
			requireOnlyKeys(
				input,
				[
					"v",
					"type",
					"commandId",
					"controllerId",
					"target",
					"path",
					...(type === "files.list" ? ["query", "offset"] : []),
					...(type === "files.preview" ? ["offset"] : []),
				],
				"",
			);
			if (type !== "files.list" || input.path !== undefined)
				requireString(input, "path", "", MAX_WORKSPACE_PATH_CHARS);
			if (type === "files.list" && input.query !== undefined) requireString(input, "query", "", 200);
			if (type !== "files.open" && input.offset !== undefined) {
				if (typeof input.offset !== "number" || !Number.isSafeInteger(input.offset) || input.offset < 0)
					fail("bad_field", "offset", "offset 必须是非负整数");
			}
			break;
		case "changes.list":
			requireTarget(input, "workspace");
			requireOnlyKeys(input, ["v", "type", "commandId", "controllerId", "target"], "");
			break;
		case "changes.preview":
			requireTarget(input, "workspace");
			requireOnlyKeys(input, ["v", "type", "commandId", "controllerId", "target", "turn", "path"], "");
			requireString(input, "turn", "", MAX_ID_CHARS);
			if (input.path !== undefined) requireString(input, "path", "", MAX_WORKSPACE_PATH_CHARS);
			break;
		case "changes.restore":
			requireTarget(input, "workspace");
			requireOnlyKeys(
				input,
				["v", "type", "commandId", "controllerId", "target", "turn", "path", "revision", "confirmed"],
				"",
			);
			requireString(input, "turn", "", MAX_ID_CHARS);
			if (input.path !== undefined) requireString(input, "path", "", MAX_WORKSPACE_PATH_CHARS);
			requireString(input, "revision", "", MAX_ID_CHARS);
			// Restoring without an explicit preview confirmation is never accepted,
			// even if a caller constructs the command by hand.
			if (input.confirmed !== true) fail("bad_field", "confirmed", "恢复文件需要先预览并确认");
			break;
		case "research.list": {
			requireTarget(input, "workspace");
			requireOnlyKeys(input, ["v", "type", "commandId", "controllerId", "target", "offset", "limit"], "");
			if (input.offset !== undefined) {
				if (typeof input.offset !== "number" || !Number.isSafeInteger(input.offset) || input.offset < 0)
					fail("bad_field", "offset", "offset 必须是非负整数");
			}
			if (input.limit !== undefined) {
				if (
					typeof input.limit !== "number" ||
					!Number.isSafeInteger(input.limit) ||
					input.limit < 1 ||
					input.limit > 50
				)
					fail("bad_field", "limit", "limit 范围为 1–50");
			}
			break;
		}
		case "research.read":
			requireTarget(input, "workspace");
			requireOnlyKeys(
				input,
				["v", "type", "commandId", "controllerId", "target", "sourceId", "offset", "limit", "page"],
				"",
			);
			requireString(input, "sourceId", "", MAX_ID_CHARS);
			for (const key of ["offset", "limit", "page"] as const) {
				const value = input[key];
				if (value === undefined) continue;
				if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
					fail("bad_field", key, `${key} 必须是正整数`);
				if (key === "limit" && value > 12_000) fail("bad_field", "limit", "limit 最大 12000");
			}
			break;
		case "attachments.read":
			requireTarget(input, "workspace");
			requireOnlyKeys(
				input,
				["v", "type", "commandId", "controllerId", "target", "session", "sourceId", "imageIndex"],
				"",
			);
			requireSession(input, "");
			requireString(input, "sourceId", "", MAX_ID_CHARS);
			if (
				typeof input.imageIndex !== "number" ||
				!Number.isSafeInteger(input.imageIndex) ||
				input.imageIndex < 0 ||
				input.imageIndex > 1_024
			)
				fail("bad_field", "imageIndex", "imageIndex 必须是非负整数");
			break;
		case "sessions.fork":
			requireTarget(input, "workspace");
			requireOnlyKeys(input, ["v", "type", "commandId", "controllerId", "target", "session", "sourceId"], "");
			requireSession(input, "");
			if (input.sourceId !== undefined) requireString(input, "sourceId", "", MAX_ID_CHARS);
			break;
		case "settings.save": {
			requireTarget(input, "workspace");
			requireOnlyKeys(input, ["v", "type", "commandId", "controllerId", "target", "revision", "values"], "");
			requireString(input, "revision", "", MAX_ID_CHARS);
			const values = input.values;
			if (!isObject(values)) fail("bad_field", "values", "缺少设置值");
			requireOnlyKeys(values, ["approval", "searchLimit", "answerUi", "projectTasks"], "values");
			requireEnum(values, "approval", "values", ["manual", "auto"]);
			const limit = values.searchLimit;
			if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 10)
				fail("bad_field", "values.searchLimit", "搜索结果数须为 1 到 10 的整数");
			if (values.answerUi !== undefined) requireEnum(values, "answerUi", "values", UI_MODES);
			if (values.projectTasks !== undefined && typeof values.projectTasks !== "boolean")
				fail("bad_field", "values.projectTasks", "projectTasks 必须是布尔值");
			break;
		}
		case "project.read": {
			requireTarget(input,"workspace");
			if(input.brief!==undefined){
				if(!isObject(input.brief)||!isObject(input.brief.session))fail("bad_field","brief","任务说明需要明确的目标会话");
				requireString(input.brief,"taskId","brief",MAX_ID_CHARS);
				requireString(input.brief.session,"presetId","brief.session",MAX_ID_CHARS);
				requireString(input.brief.session,"sessionId","brief.session",MAX_ID_CHARS);
			}
			break;
		}
		case "project.apply":
			requireTarget(input, "workspace");
			requireNonNegativeInteger(input, "expectedRevision", "");
			if (isObject(input.command) && input.command.type === "reconcileRun") {
				const check = input.command;
				requireString(check, "taskId", "command", MAX_ID_CHARS);
				requireString(check, "requestId", "command", MAX_ID_CHARS);
				requireEnum(check, "observed", "command", ["accepted", "rejected","interrupted"]);
				requireString(check, "note", "command", 1000);
				if (check.confirmed !== true) fail("bad_field","command.confirmed","请核对会话并明确确认结果");
			} else parseProjectApplyCommand(input.command);
			break;
		case "memory.apply":
			requireTarget(input, "workspace");
			requireNonNegativeInteger(input, "expectedRevision", "");
			validateProjectMemoryCommand(input.command);
			break;
		case "ui.save":
			requireTarget(input, "workspace");
			requireNonNegativeInteger(input, "expectedRevision", "");
			parseUiStateUpdate(input.update);
			break;
		case "sessions.read":
			requireTarget(input, "workspace");
			requireSession(input, "");
			optionalString(input, "cursor", "", MAX_ID_CHARS);
			if (input.sourceId !== undefined) {
				requireString(input, "sourceId", "", MAX_ID_CHARS);
				if (input.cursor !== undefined || input.match !== undefined)
					fail("bad_field", "sourceId", "片段定位不能同时分页或搜索");
			}
			if (input.match !== undefined) {
				if (input.cursor !== undefined || !isObject(input.match))
					fail("bad_field", "match", "历史定位与分页只能使用一种");
				requireOnlyKeys(input.match, ["entryId", "revision", "query", "occurrence"], "match");
				optionalString(input.match, "entryId", "match", MAX_ID_CHARS);
				requireString(input.match, "revision", "match", MAX_ID_CHARS);
				requireString(input.match, "query", "match", 200);
				const occurrence = input.match.occurrence;
				if (
					occurrence !== undefined &&
					(typeof occurrence !== "number" || !Number.isSafeInteger(occurrence) || occurrence < 1)
				)
					fail("bad_field", "match.occurrence", "occurrence 必须是正整数");
			}
			break;
		case "sessions.entry":
			requireTarget(input, "workspace");
			requireOnlyKeys(
				input,
				["v", "type", "commandId", "controllerId", "target", "session", "entryId", "sourceId", "offset"],
				"",
			);
			requireSession(input, "");
			requireString(input, "entryId", "", MAX_ID_CHARS);
			if (input.sourceId !== undefined) requireString(input, "sourceId", "", MAX_ID_CHARS);
			optionalNonNegativeInteger(input, "offset", "");
			break;
		case "sessions.search":
			requireTarget(input, "workspace");
			requireString(input, "query", "", 200);
			optionalString(input, "cursor", "", MAX_ID_CHARS);
			if (input.session !== undefined) requireSession(input, "");
			break;
		case "sessions.activate":
			requireTarget(input, "workspace");
			requireSession(input, "");
			break;
		case "sessions.organize": {
			requireTarget(input, "workspace");
			requireSession(input, "");
			const action = input.action;
			if (!isObject(action)) fail("bad_field", "action", "会话操作缺失");
			switch (action.kind) {
				case "rename":
					requireOnlyKeys(action, ["kind", "title"], "action");
					requireString(action, "title", "action", MAX_SESSION_TITLE_CHARS);
					break;
				case "pin":
					requireOnlyKeys(action, ["kind", "pinned"], "action");
					requireBoolean(action, "pinned", "action");
					break;
				case "archive":
					requireOnlyKeys(action, ["kind", "archived"], "action");
					requireBoolean(action, "archived", "action");
					break;
				case "delete":
					requireOnlyKeys(action, ["kind", "confirmed"], "action");
					if (action.confirmed !== true) fail("bad_field", "action.confirmed", "请确认永久删除会话");
					break;
				default:
					fail("bad_field", "action.kind", "未知会话操作");
			}
			break;
		}
		case "resources.revoke":
			requireTarget(input, "workspace");
			requireEnum(input, "kind", "", ["tool", "skill", "mcp"]);
			requireString(input, "key", "", MAX_ID_CHARS);
			break;
		case "traces.read":
			requireTarget(input, "workspace");
			requireString(input, "traceId", "", MAX_ID_CHARS);
			break;
		case "traces.compare":
			requireTarget(input, "workspace");
			requireString(input, "left", "", MAX_ID_CHARS);
			requireString(input, "right", "", MAX_ID_CHARS);
			break;
		case "jobs.output":
			requireTarget(input, "workspace");
			requireString(input, "jobId", "", MAX_ID_CHARS);
			optionalNonNegativeInteger(input, "cursor", "");
			break;
		case "jobs.stop":
			requireTarget(input, "workspace");
			requireString(input, "jobId", "", MAX_ID_CHARS);
			break;
		case "presets.select":
			requireTarget(input, "workspace");
			requireString(input, "presetId", "", MAX_ID_CHARS);
			if (input.sessionId !== undefined) requireString(input, "sessionId", "", MAX_ID_CHARS);
			break;
		case "chat.submit": {
			requireTarget(input, "runtime");
			if (input.taskStart !== undefined) {
				const intent = input.taskStart;
				if (!isObject(intent) || input.delivery !== undefined)
					fail("bad_field", "taskStart", "只有直接发送允许绑定执行请求");
				for (const key of ["projectId", "taskId", "requestId"]) requireString(intent, key, "taskStart", MAX_ID_CHARS);
				requireNonNegativeInteger(intent, "expectedRevision", "taskStart");
				if(intent.briefStamp!==undefined)requireString(intent,"briefStamp","taskStart",128);
			}
			const imageCount = parseImageAttachments(input, "");
			requireChatText(input, "text", "", MAX_MESSAGE_CHARS, imageCount > 0);
			if (input.delivery !== undefined) {
				requireEnum(input, "delivery", "", ["steer"]);
				requireString(input, "steeringRunId", "", MAX_ID_CHARS);
			}
			break;
		}
		case "chat.queue.pause":
		case "chat.queue.remove":
			requireTarget(input, "runtime");
			requireString(input, "queueId", "", MAX_ID_CHARS);
			break;
		case "chat.paused.draft":
			requireTarget(input, "runtime");
			requireString(input, "pauseId", "", MAX_ID_CHARS);
			requireNonNegativeInteger(input, "expectedRevision", "");
			break;
		case "chat.paused.edit": {
			requireTarget(input, "runtime");
			requireString(input, "pauseId", "", MAX_ID_CHARS);
			const imageCount = parseImageAttachments(input, "");
			requireChatText(input, "text", "", MAX_MESSAGE_CHARS, imageCount > 0);
			break;
		}
		case "chat.paused.read":
		case "chat.paused.resume":
		case "chat.paused.discard":
			requireTarget(input, "runtime");
			requireString(input, "pauseId", "", MAX_ID_CHARS);
			break;
		case "chat.retry":
			requireTarget(input, "runtime");
			optionalString(input, "recoveryId", "", MAX_ID_CHARS);
			if (input.replay !== undefined) {
				if (!isObject(input.replay)) fail("bad_field", "replay", "重放确认必须是对象");
				const callIds = input.replay.callIds;
				if (!Array.isArray(callIds) || callIds.length === 0 || callIds.length > 25)
					fail("bad_field", "replay.callIds", "重放确认必须包含 1–25 个调用编号");
				for (const callId of callIds)
					if (typeof callId !== "string" || callId.length === 0 || callId.length > MAX_ID_CHARS)
						fail("bad_field", "replay.callIds", "调用编号格式无效");
				if (new Set(callIds).size !== callIds.length)
					fail("bad_field", "replay.callIds", "重放确认不能包含重复的调用编号");
			}
			break;
		case "chat.retry.plan":
			requireTarget(input, "runtime");
			requireString(input, "recoveryId", "", MAX_ID_CHARS);
			break;
		case "project.diff":
		case "project.review": {
			requireTarget(input, "runtime");
			const keys = ["v", "type", "commandId", "controllerId", "target", "base", "excludedPaths"];
			if (input.type === "project.review") {
				keys.push("snapshotId", "confirmed", "comment");
				requireString(input, "snapshotId", "", MAX_ID_CHARS);
				if (input.confirmed !== true) fail("bad_field", "confirmed", "发送项目差异到当前模型前需要确认");
				if (input.comment !== undefined) requireChatText(input, "comment", "", 4000, false);
			}
			requireOnlyKeys(input, keys, "");
			if (input.base !== undefined) requireString(input, "base", "", 512);
			if (input.excludedPaths !== undefined) {
				const paths = input.excludedPaths;
				if (!Array.isArray(paths) || paths.length > 1000)
					fail("bad_field", "excludedPaths", "排除清单须为最多 1000 项的数组");
				for (const item of paths) requireString({ item }, "item", "excludedPaths", MAX_WORKSPACE_PATH_CHARS);
			}
			break;
		}
		case "project.review.history":
		case "project.review.cancel":
			requireTarget(input, "runtime");
			requireOnlyKeys(input, ["v", "type", "commandId", "controllerId", "target"], "");
			break;
		case "chat.stop":
		case "chat.compact":
		case "personal.read":
		case "goal.read":
		case "goal.pause":
		case "goal.resume":
		case "goal.drop":
			requireTarget(input, "runtime");
			break;
		case "chat.recovery.dismiss": {
			requireTarget(input, "runtime");
			// The field was briefly called entryId; accept it for older browsers
			// without bumping the protocol version, then normalize.
			const legacyEntryId = (input as { entryId?: unknown }).entryId;
			const recoveryId = input.recoveryId ?? legacyEntryId;
			requireString({ recoveryId }, "recoveryId", "", MAX_ID_CHARS);
			input.recoveryId = recoveryId;
			break;
		}
		case "interaction.answer":
			requireTarget(input, "runtime");
			requireString(input, "requestId", "", MAX_ID_CHARS);
			requireAnswer(input, "");
			break;
		case "personal.save":
			requireTarget(input, "runtime");
			requireEnum(input, "document", "", PERSONAL_MEMORY_KINDS);
			if (
				typeof input.text !== "string" ||
				input.text.length > MAX_PERSONAL_MEMORY_CHARS ||
				input.text.includes("\0")
			)
				fail("bad_field", "text", "个人记忆内容超过字数上限或包含无效字符");
			if (typeof input.revision !== "string" || !/^[a-f0-9]{64}$/.test(input.revision))
				fail("bad_field", "revision", "个人记忆文件版本无效");
			break;
		case "personal.access":
			requireTarget(input, "runtime");
			requireBoolean(input, "allow", "");
			if (typeof input.destinationId !== "string" || !/^[a-f0-9]{64}$/.test(input.destinationId))
				fail("bad_field", "destinationId", "模型服务确认信息无效");
			break;
		case "model.select":
			requireTarget(input, "runtime");
			requireModel(input, "");
			break;
		case "plan.submit":
		case "plan.read":
		case "plan.execute": {
			requireTarget(input, "runtime");
			requireString(input, "id", "", MAX_ID_CHARS);
			const keys = ["v", "type", "commandId", "controllerId", "target", "id"];
			if (input.type === "plan.execute") {
				keys.push("confirmed");
				if (input.confirmed !== true) fail("bad_field", "confirmed", "请确认要执行的版本");
			}
			requireOnlyKeys(input, keys, "");
			break;
		}
		case "mode.setPlan":
			requireTarget(input, "runtime");
			requireBoolean(input, "plan", "");
			break;
		case "mode.setCode":
			requireTarget(input, "runtime");
			requireEnum(input, "mode", "", ["off", "on", "auto"] satisfies CodeMode[]);
			break;
		case "permissions.set":
			requireTarget(input, "runtime");
			requireEnum(input, "mode", "", ["manual", "auto", "full"] satisfies ApprovalMode[]);
			// Raising to full access must follow an informed confirmation on the
			// surface; the flag is re-checked by the worker.
			if (input.confirmed !== undefined) requireBoolean(input, "confirmed", "");
			break;
		case "traces.setEnabled":
			requireTarget(input, "runtime");
			requireBoolean(input, "enabled", "");
			break;
		case "sidechat.submit":
			requireTarget(input, "runtime");
			requireString(input, "channelId", "", MAX_ID_CHARS);
			requireString(input, "prompt", "", MAX_PROMPT_CHARS);
			optionalBoolean(input, "allowDispatch", "");
			break;
		case "sidechat.stop":
		case "sidechat.work":
		case "sidechat.history":
			requireTarget(input, "runtime");
			requireString(input, "channelId", "", MAX_ID_CHARS);
			break;
		case "sidechat.context":
			requireTarget(input, "runtime");
			requireString(input, "channelId", "", MAX_ID_CHARS);
			requireBoolean(input, "includeHistory", "");
			break;
		case "sidechat.soul.set":
			requireTarget(input, "runtime");
			requireString(input, "channelId", "", MAX_ID_CHARS);
			requireEnum(input, "soul", "", CHAT_SOULS);
			break;
		default:
			fail("unknown_command", "type", `未知命令类型：${type}`);
	}
	const parsed = input as unknown as GuiCommand;
	return { ...parsed };
}

/** Session/account bootstrap payload validation (ticket exchange). */
export function parseGuiTicket(input: unknown): string {
	if (!isObject(input)) fail("not_object", "", "票据载荷必须是对象");
	const ticket = requireString(input, "ticket", "", MAX_TICKET_CHARS);
	if (!/^[A-Za-z0-9_-]+$/.test(ticket)) fail("bad_field", "ticket", "票据格式无效");
	return ticket;
}

/** Standalone interaction answer validation (used by the worker IPC as well). */
export function parseGuiInteractionAnswer(input: unknown): GuiInteractionAnswer {
	if (!isObject(input)) fail("not_object", "answer", "交互答复必须是对象");
	requireAnswer({ answer: input }, "");
	return { ...input } as GuiInteractionAnswer;
}

const MAX_TITLE_CHARS = 500;
const MAX_TEXT_CHARS = 4_000;
const MAX_ACCEPTANCE_ITEMS = 20;
const MAX_DRAFT_ITEMS = 200;
const MAX_DRAFT_CHARS = 100_000;

function requireNonNegativeInteger(record: Record<string, unknown>, key: string, path: string): number {
	const value = record[key];
	const label = path ? `${path}.${key}` : key;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		fail("bad_field", label, "必须是非负整数");
	return value;
}

function requireSessionRecord(value: unknown, path: string): void {
	if (!isObject(value)) fail("bad_field", path, "会话必须是对象");
	requireString(value, "presetId", path, MAX_ID_CHARS);
	requireString(value, "sessionId", path, MAX_ID_CHARS);
}

function requireStringList(value: unknown, path: string): string[] {
	if (!Array.isArray(value) || value.length > MAX_ACCEPTANCE_ITEMS)
		fail("bad_field", path, `必须是最多 ${MAX_ACCEPTANCE_ITEMS} 项的字符串数组`);
	for (const item of value)
		if (typeof item !== "string" || item.length > MAX_TITLE_CHARS) fail("bad_field", path, "列表项格式无效");
	return value.map(item => item as string);
}

/** Project commands cross the wire as user intent only; ids and revisions are validated here. */
function validateProjectMemoryCommand(value: unknown): void {
	const field = "command";
	if (!isObject(value)) fail("bad_field", field, "缺少项目记忆操作");
	switch (value.type) {
		case "setMode":
			requireOnlyKeys(value, ["type", "mode"], field);
			if (!PROJECT_MEMORY_MODES.some(mode => mode === value.mode))
				fail("bad_field", "command.mode", "未知的项目记忆模式");
			break;
		case "save":
			requireOnlyKeys(value, ["type", "text"], field);
			requireString(value, "text", field, MAX_PROJECT_MEMORY_CHARS);
			break;
		case "edit":
			requireOnlyKeys(value, ["type", "id", "text"], field);
			requireString(value, "id", field, MAX_ID_CHARS);
			requireString(value, "text", field, MAX_PROJECT_MEMORY_CHARS);
			break;
		case "approve":
		case "reject":
		case "forget":
			requireOnlyKeys(value, ["type", "id"], field);
			requireString(value, "id", field, MAX_ID_CHARS);
			break;
		default:
			fail("bad_field", "command.type", "未知的项目记忆操作");
	}
}

export function parseProjectApplyCommand(input: unknown): ProjectApplyCommandWire {
	if (!isObject(input)) fail("not_object", "command", "项目命令必须是对象");
	requireNoForbiddenKeys(input, "command");
	const type = input.type;
	if (typeof type !== "string") fail("bad_field", "command.type", "缺少项目命令类型");
	switch (type) {
		case "create":
			requireString(input, "title", "command", MAX_TITLE_CHARS);
			optionalString(input, "description", "command", MAX_TEXT_CHARS);
			if (input.nextStep !== "") optionalString(input, "nextStep", "command", MAX_TASK_NEXT_STEP_CHARS);
			if (input.acceptance !== undefined) requireStringList(input.acceptance, "command.acceptance");
			return { ...input } as ProjectApplyCommandWire;
		case "update":
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			optionalString(input, "title", "command", MAX_TITLE_CHARS);
			if (input.description !== "") optionalString(input, "description", "command", MAX_TEXT_CHARS);
			if (input.nextStep !== "") optionalString(input, "nextStep", "command", MAX_TASK_NEXT_STEP_CHARS);
			if (input.acceptance !== undefined) requireStringList(input.acceptance, "command.acceptance");
			return { ...input } as ProjectApplyCommandWire;
		case "stage":
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			requireEnum(input, "stage", "command", ["queued", "active", "review"]);
			return { ...input } as ProjectApplyCommandWire;
		case "focus":
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			requireBoolean(input, "focus", "command");
			return { ...input } as ProjectApplyCommandWire;
		case "waiting":
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			if (input.waiting !== undefined) {
				if (!isObject(input.waiting)) fail("bad_field", "command.waiting", "等待原因必须是对象");
				requireEnum(input.waiting, "kind", "command.waiting", ["user", "approval", "answer", "dependency"]);
				requireString(input.waiting, "reason", "command.waiting", MAX_TEXT_CHARS);
			}
			return { ...input } as ProjectApplyCommandWire;
		case "startSession":
			requireOnlyKeys(input, ["type", "taskId", "session"], "command");
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			requireSessionRecord(input.session, "command.session");
			return { ...input } as ProjectApplyCommandWire;
		case "linkSession":
		case "unlinkSession":
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			requireSessionRecord(input.session, "command.session");
			return { ...input } as ProjectApplyCommandWire;
		case "attachFragment":
		case "detachFragment": {
			requireOnlyKeys(input, ["type", "taskId", "fragment"], "command");
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			const fragment = input.fragment;
			if (!isObject(fragment)) fail("bad_field", "command.fragment", "任务片段必须是对象");
			requireOnlyKeys(fragment, ["session", "sourceId"], "command.fragment");
			requireSessionRecord(fragment.session, "command.fragment.session");
			requireString(fragment, "sourceId", "command.fragment", MAX_ID_CHARS);
			return { ...input } as ProjectApplyCommandWire;
		}
		case "finishReview":
		case "planRework":{
			requireString(input,"taskId","command",MAX_ID_CHARS);
			requireString(input,"reviewId","command",MAX_ID_CHARS);
			if(type==="finishReview") {
				requireEnum(input,"verdict","command",["pass","changes","unknown"]);
				if(!Array.isArray(input.findings)||input.findings.length>120)fail("bad_field","command.findings","发现项格式错误");
				for(const row of input.findings){
					if(!isObject(row))fail("bad_field","command.findings","请逐项填写发现");
					for(const key of ["id","scope","reproduction","expected","actual","evidence","suggestion"])requireString(row,key,"finding",MAX_TEXT_CHARS);
					requireStringList(row.criterionIds,"finding.criterionIds");
					requireEnum(row,"kind","finding",["existing","new","unknown"]);
				}
			}else{
				const selection=input.selection;
				if(!isObject(selection)||!Array.isArray(selection.discoveries)||selection.discoveries.length>120)fail("bad_field","command.selection","返工范围无效");
				requireStringList(selection.findings,"selection.findings");
				for(const row of selection.discoveries){
					if(!isObject(row))fail("bad_field","selection.discoveries","请核对新增项");
					requireString(row,"findingId","selection",MAX_ID_CHARS);
					requireEnum(row,"action","selection",["include","separate","pending"]);
				}
			}
			return input as ProjectApplyCommandWire;
		}
		case "recordCheck":
			requireString(input,"taskId","command",MAX_ID_CHARS);
			requireString(input,"runId","command",MAX_ID_CHARS);
			requireNonNegativeInteger(input,"criteriaVersion","command");
			requireStringList(input.criterionIds,"command.criterionIds");
			requireEnum(input,"verdict","command",["pass","fail"]);
			requireString(input,"summary","command",MAX_TEXT_CHARS);
			return input as ProjectApplyCommandWire;
		case "accept":
			if(input.signOff!==undefined) {
				const proof=input.signOff;
				if(!isObject(proof)||proof.confirmed!==true||!Array.isArray(proof.exceptions)||proof.exceptions.length>200)
					fail("bad_field","command.signOff","签收范围需要用户确认");
				requireString(proof,"runId","signOff",MAX_ID_CHARS);
				requireNonNegativeInteger(proof,"criteriaVersion","signOff");
				for(const row of proof.exceptions){
					if(!isObject(row))fail("bad_field","command.signOff.exceptions","例外记录格式无效");
					requireString(row,"criterionId","signOff",MAX_ID_CHARS);
					requireString(row,"reason","signOff",1000);
				}
			}
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			if (!isObject(input.evidence)) fail("bad_field", "command.evidence", "验收依据必须是对象");
			if (input.evidence.kind !== "user") fail("bad_field", "command.evidence.kind", "只有用户验收可以完成任务");
			requireString(input.evidence, "summary", "command.evidence", MAX_TEXT_CHARS);
			return { ...input } as ProjectApplyCommandWire;
		case "cancel":
			requireOnlyKeys(input, ["type", "taskId", "reason"], "command");
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			requireString(input, "reason", "command", MAX_TEXT_CHARS);
			return { ...input } as ProjectApplyCommandWire;
		case "archive":
		case "restore":
		case "reopen":
			requireOnlyKeys(input, ["type", "taskId"], "command");
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			return { ...input } as ProjectApplyCommandWire;
		default:
			fail("bad_field", "command.type", `未知项目命令：${type}`);
	}
}

/** UI-state patches validate draft keys and bounds before they reach the store. */
export function parseUiStateUpdate(input: unknown): UiStateUpdateWire {
	if (!isObject(input)) fail("not_object", "update", "界面状态更新必须是对象");
	requireNoForbiddenKeys(input, "update");
	if (input.view !== undefined) {
		if (!isObject(input.view)) fail("bad_field", "update.view", "视图状态必须是对象");
		requireNoForbiddenKeys(input.view, "update.view");
		if (input.view.session !== undefined) requireSessionRecord(input.view.session, "update.view.session");
		if (input.view.panel !== undefined)
			requireEnum(input.view, "panel", "update.view", ["project", "sidechat", "trace", "runtime"]);
		optionalString(input.view, "taskId", "update.view", MAX_ID_CHARS);
		if (input.view.scrollAnchors !== undefined) {
			if (!isObject(input.view.scrollAnchors)) fail("bad_field", "update.view.scrollAnchors", "滚动锚点必须是对象");
			for (const [key, value] of Object.entries(input.view.scrollAnchors)) {
				if (!key || typeof value !== "number" || !Number.isFinite(value) || value < 0)
					fail("bad_field", `update.view.scrollAnchors.${key}`, "滚动锚点必须是非负数字");
			}
		}
	}
	if (input.drafts !== undefined) {
		if (!Array.isArray(input.drafts) || input.drafts.length > MAX_DRAFT_ITEMS)
			fail("bad_field", "update.drafts", `草稿更新必须是最多 ${MAX_DRAFT_ITEMS} 项的数组`);
		for (const [index, entry] of input.drafts.entries()) {
			if (!isObject(entry)) fail("bad_field", `update.drafts.${index}`, "草稿更新项必须是对象");
			if (!isObject(entry.key)) fail("bad_field", `update.drafts.${index}.key`, "草稿 key 必须是对象");
			requireSessionRecord(
				{ presetId: entry.key.presetId, sessionId: entry.key.sessionId },
				`update.drafts.${index}.key`,
			);
			requireString(entry.key, "channelId", `update.drafts.${index}.key`, MAX_ID_CHARS);
			if (entry.text !== null && typeof entry.text !== "string")
				fail("bad_field", `update.drafts.${index}.text`, "草稿文本必须是字符串或 null");
			if (typeof entry.text === "string" && entry.text.length > MAX_DRAFT_CHARS)
				fail("bad_field", `update.drafts.${index}.text`, "草稿过长");
		}
	}
	return { ...input } as UiStateUpdateWire;
}

/** Browser answer frame: the request id, its runtime scope and the whitelisted answer. */
export function parseGuiAnswerFrame(input: unknown): {
	requestId: string;
	scope: RuntimeScope;
	answer: GuiInteractionAnswer;
} {
	if (!isObject(input)) fail("not_object", "answer", "答复帧必须是对象");
	requireOnlyKeys(input, ["type", "requestId", "scope", "answer"], "answer");
	if (input.type !== "answer") fail("bad_field", "answer.type", "答复帧类型无效");
	requireString(input, "requestId", "answer", MAX_ID_CHARS);
	if (!isObject(input.scope)) fail("bad_target", "answer.scope", "答复必须携带运行作用域");
	requireOnlyKeys(input.scope, ["kind", "projectId", "presetId", "sessionId", "generation"], "answer.scope");
	if (input.scope.kind !== "runtime") fail("bad_target", "answer.scope.kind", "答复需要 runtime 作用域");
	requireString(input.scope, "projectId", "answer.scope", MAX_ID_CHARS);
	requireString(input.scope, "presetId", "answer.scope", MAX_ID_CHARS);
	requireString(input.scope, "sessionId", "answer.scope", MAX_ID_CHARS);
	if (
		typeof input.scope.generation !== "number" ||
		!Number.isSafeInteger(input.scope.generation) ||
		input.scope.generation < 0
	)
		fail("bad_target", "answer.scope.generation", "generation 必须是非负整数");
	requireNoForbiddenKeys(input, "answer");
	requireAnswer(input, "answer");
	return {
		requestId: input.requestId as string,
		scope: input.scope as unknown as RuntimeScope,
		answer: input.answer as GuiInteractionAnswer,
	};
}

/** Type guard used by the browser before rendering untrusted socket frames. */
export function isGuiEventPayload(value: unknown): value is Record<string, unknown> {
	return isObject(value) && value.v === GUI_PROTOCOL_VERSION && typeof value.type === "string";
}
