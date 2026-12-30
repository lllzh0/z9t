import {
	MAX_CHAT_MESSAGE_CHARS,
	MAX_IMAGE_ATTACHMENTS,
	type ImageAttachmentWire,
	type PausedMessage,
} from "@z9t/workflow-ui-protocol";
import { type ComposerImage, composerImageAddError, isSupportedImageMime, readComposerImage } from "./attachments";
import { escapeHtml as esc } from "./markdown";

/** Independent edit buffer. Cancelling cannot mutate the main draft or the saved pause. */
export class PausedEditor {
	readonly id: string;
	text: string;
	images: ComposerImage[] = [];
	busy: "loading" | "attaching" | "saving" | undefined;
	error?: string;
	conflict = false;

	constructor(
		item: Pick<PausedMessage, "id" | "text" | "imageCount">,
		readonly kind: "paused" | "sent" = "paused",
		readonly sourceMatches: () => boolean = () => true,
	) {
		this.id = item.id;
		this.text = item.text;
		if (item.imageCount) this.busy = "loading";
	}

	load(images: ImageAttachmentWire[], count: number): void {
		if (!Array.isArray(images) || images.length !== count) throw new Error("图片数量已变化，请重试。");
		this.images = images.map(({ mimeType, data }, index) => {
			if (!isSupportedImageMime(mimeType) || !data) throw new Error("无法读取原图，请重试。");
			return {
				id: String(index),
				name: `原图 ${index + 1}`,
				mimeType,
				data,
				previewUrl: `data:${mimeType};base64,${data}`,
				bytes: Math.floor((data.replace(/=+$/, "").length * 3) / 4),
			};
		});
		this.busy = undefined;
	}

	async attach(file: File, index: number): Promise<void> {
		if (this.busy || index < 0 || index > this.images.length) return;
		this.busy = "attaching";
		this.error = undefined;
		try {
			const issue = composerImageAddError(
				this.images.filter((_, i) => i !== index),
				file,
			);
			if (issue) throw new Error(issue);
			this.images[index] = await readComposerImage(file);
		} catch (error) {
			this.error = error instanceof Error ? error.message : "图片读取失败";
		} finally {
			this.busy = undefined;
		}
	}

	render(writable: boolean, forkable = false): string {
		const sent = this.kind === "sent";
		const field = sent ? "edited-request" : "paused-text";
		const title = sent ? "编辑最近请求" : "编辑暂停消息";
		const locked = !writable || this.conflict;
		const disabled = this.busy || locked ? "disabled" : "";
		const picker = (index: number, label: string) =>
			`<button type="button" data-paused-pick="${index}" ${disabled}>${label}</button>
			<input hidden type="file" accept="image/png,image/jpeg,image/gif,image/webp" data-paused-replace="${index}" ${disabled}>`;
		return `<section class="paused-editor" aria-label="${title}">
			<label for="${field}">${title} · ${sent ? "作为新消息发送，保留原对话和主草稿。此前的文件改动不会撤销。" : "保存后仍暂停，主草稿保持不动"}</label>
			${this.conflict ? '<p role="alert">原消息已变化或已移除。请复制修改并另存图片，或放弃本页编辑。</p>' : locked ? '<p role="status">本页暂时只读，编辑稿保留在此标签页。重新接管后可继续核对。</p>' : ""}
			<textarea rows="3" maxlength="${MAX_CHAT_MESSAGE_CHARS}" id="${field}" ${locked ? "readonly" : disabled}>${esc(this.text)}</textarea>
			${this.images
				.map(
					(image, index) => `<div class="paused-image">
				<img alt="${esc(image.name)}" src="${esc(image.previewUrl)}">
				${locked ? `<a href="${esc(image.previewUrl)}" download="${esc(image.name)}">另存第 ${index + 1} 张</a>` : picker(index, `替换第 ${index + 1} 张`)}
				${locked ? "" : `<button type="button" data-paused-remove="${index}" aria-label="移除第 ${index + 1} 张图片" ${disabled}>移除</button>`}
			</div>`,
				)
				.join("")}
			${this.error ? `<p role="alert">${esc(this.error)}</p>` : ""}
			${this.busy ? `<p role="status">${this.busy !== "saving" ? "正在读取原文或图片…" : sent ? "正在处理…" : "正在保存…"}</p>` : ""}
			<div class="paused-actions">
				${locked ? '<button type="button" data-editor-copy>复制编辑文字</button>' : ""}
				${!locked && this.images.length < MAX_IMAGE_ATTACHMENTS ? picker(this.images.length, "添加图片") : ""}
				${
					this.conflict
						? ""
						: sent
							? `<button type="button" data-editor-send ${disabled}>在此会话发送</button>
					${forkable ? `<button type="button" data-editor-fork ${disabled}>从最近回复分支后核对</button>` : ""}`
							: `<button type="button" data-paused-save ${disabled}>保存并暂停</button>`
				}
				<button type="button" data-paused-cancel data-editor-cancel ${this.busy === "saving" ? "disabled" : ""}>${locked ? "放弃本页编辑" : "取消编辑"}</button>
			</div>
		</section>`;
	}
}
