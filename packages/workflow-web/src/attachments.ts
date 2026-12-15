import {
	IMAGE_ATTACHMENT_MIME_TYPES,
	MAX_IMAGE_ATTACHMENTS,
	MAX_IMAGE_ATTACHMENT_BYTES,
	MAX_IMAGE_ATTACHMENT_TOTAL_BYTES,
	type ImageAttachmentWire,
	type ModelSummaryWire,
} from "@z9t/workflow-ui-protocol";

export interface ComposerImage {
	id: string;
	name: string;
	mimeType: string;
	/** Base64 without the data: prefix, exactly what the protocol accepts. */
	data: string;
	bytes: number;
	/** Same bytes as a data URL for the local thumbnail; never sent to the model. */
	previewUrl: string;
}

export function supportsImageInput(model: ModelSummaryWire | undefined): boolean {
	return model?.supportsImages === true;
}

export function isSupportedImageMime(mimeType: string): boolean {
	return (IMAGE_ATTACHMENT_MIME_TYPES as readonly string[]).includes(mimeType.toLowerCase());
}

export function formatAttachmentBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function composerImageBytes(images: readonly ComposerImage[]): number {
	return images.reduce((sum, image) => sum + image.bytes, 0);
}

/** Adds one image or returns the reason it must stay out of the draft. */
export function addComposerImage(
	images: readonly ComposerImage[],
	image: ComposerImage,
): { images: ComposerImage[]; error?: string } {
	if (images.length >= MAX_IMAGE_ATTACHMENTS)
		return { images: [...images], error: `每条消息最多 ${MAX_IMAGE_ATTACHMENTS} 张图片。` };
	if (!isSupportedImageMime(image.mimeType)) return { images: [...images], error: "仅支持 PNG、JPEG、GIF、WebP 图片。" };
	if (image.bytes > MAX_IMAGE_ATTACHMENT_BYTES) return { images: [...images], error: "这张图片超过单张 6 MiB 上限。" };
	if (composerImageBytes(images) + image.bytes > MAX_IMAGE_ATTACHMENT_TOTAL_BYTES)
		return { images: [...images], error: "图片总量超过每条消息 8 MiB 上限。" };
	return { images: [...images, image] };
}

export function removeComposerImage(images: readonly ComposerImage[], id: string): ComposerImage[] {
	return images.filter(image => image.id !== id);
}

/**
 * Reserve capacity before an async read starts. `attachments` includes both
 * finished images and placeholders for reads in progress, so two pastes cannot
 * jointly exceed the count or byte limits while one of them is still loading.
 */
export function composerImageAddError(
	attachments: readonly { bytes: number }[],
	file: Pick<File, "type" | "size">,
): string | undefined {
	if (attachments.length >= MAX_IMAGE_ATTACHMENTS) return `每条消息最多 ${MAX_IMAGE_ATTACHMENTS} 张图片。`;
	if (!isSupportedImageMime(file.type)) return "仅支持 PNG、JPEG、GIF、WebP 图片。";
	if (file.size > MAX_IMAGE_ATTACHMENT_BYTES) return "这张图片超过单张 6 MiB 上限。";
	const bytes = attachments.reduce((sum, item) => sum + item.bytes, 0);
	if (bytes + file.size > MAX_IMAGE_ATTACHMENT_TOTAL_BYTES)
		return "图片总量超过每条消息 8 MiB 上限。";
	return undefined;
}

/** Summary for the composer, including images whose bytes are still loading. */
export function composerAttachmentsSummary(input: {
	ready: number;
	pending: number;
	bytes: number;
}): string {
	const count = input.ready + input.pending;
	if (!count) return "未附加图片";
	const parts = [`${count} 张图片`];
	if (input.pending) parts.push(`${input.pending} 张仍在读取`);
	parts.push(formatAttachmentBytes(input.bytes), "仅随本条消息发送");
	return parts.join(" · ");
}

export function imageAttachmentWire(image: ComposerImage): ImageAttachmentWire {
	return { mimeType: image.mimeType, data: image.data, ...(image.name ? { name: image.name } : {}) };
}

/** Only the path is inserted: the file body is never added implicitly. */
export function insertFileReference(text: string, relativePath: string): string {
	const base = text.replace(/[ \t]+$/u, "");
	// A bare @ anywhere after a word boundary can trigger the agent's file
	// reader. Quote the whole path and escape even embedded @ signs losslessly.
	const literal = JSON.stringify(relativePath).replaceAll("@", "\\u0040");
	return `${base}${base ? " " : ""}${literal} `;
}

export async function readComposerImage(file: File): Promise<ComposerImage> {
	const mimeType = file.type.toLowerCase();
	if (!isSupportedImageMime(mimeType)) throw new Error("仅支持 PNG、JPEG、GIF、WebP 图片。");
	if (file.size > MAX_IMAGE_ATTACHMENT_BYTES) throw new Error("图片超过单张 6 MiB 上限。");
	let data: string;
	try {
		const bytes = new Uint8Array(await file.arrayBuffer());
		let binary = "";
		for (let offset = 0; offset < bytes.length; offset += 0x8000)
			binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
		data = btoa(binary);
	} catch {
		throw new Error("读取图片失败，请重试。");
	}
	if (!data) throw new Error("无法读取这张图片的字节；图片未添加。");
	return {
		id: crypto.randomUUID(),
		name: file.name || "粘贴的图片",
		mimeType,
		data,
		bytes: file.size,
		previewUrl: `data:${mimeType};base64,${data}`,
	};
}

export function composerImagesSummary(images: readonly ComposerImage[]): string {
	if (!images.length) return "未附加图片";
	const bytes = composerImageBytes(images);
	return `${images.length} 张图片 · ${formatAttachmentBytes(bytes)} · 仅随本条消息发送`;
}
