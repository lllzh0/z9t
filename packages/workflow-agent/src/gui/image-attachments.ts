import type { ImageContent } from "@oh-my-pi/pi-ai";
import { imageDecodeFailureReason } from "@oh-my-pi/pi-tui/chat/image-loading";
import { parseImageMetadata } from "@oh-my-pi/pi-utils";
import {
	IMAGE_ATTACHMENT_MIME_TYPES,
	MAX_IMAGE_ATTACHMENTS,
	MAX_IMAGE_ATTACHMENT_BYTES,
	MAX_IMAGE_ATTACHMENT_TOTAL_BYTES,
	type ImageAttachmentWire,
} from "@z9t/workflow-ui-protocol";

/** A compressed payload can decode into a huge raster; cap the decoded budget too. */
const MAX_DECODED_IMAGE_PIXELS = 24_000_000;

/**
 * Validate attachments before submission or restoration. Files on disk do
 * not pass through the protocol parser, so bound the payload before decoding.
 */
export async function imageContentsFromWire(
	images: readonly ImageAttachmentWire[] | undefined,
): Promise<ImageContent[]> {
	if (!images?.length) return [];
	if (images.length > MAX_IMAGE_ATTACHMENTS) throw new Error(`每条消息最多附加 ${MAX_IMAGE_ATTACHMENTS} 张图片`);
	let total = 0;
	const contents: ImageContent[] = [];
	for (const [index, image] of images.entries()) {
		if (!(IMAGE_ATTACHMENT_MIME_TYPES as readonly string[]).includes(image.mimeType))
			throw new Error(`第 ${index + 1} 张图片格式不受支持`);
		if (image.data.length > Math.ceil(MAX_IMAGE_ATTACHMENT_BYTES / 3) * 4)
			throw new Error(`第 ${index + 1} 张图片超过单张大小上限`);
		if (!/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) throw new Error(`第 ${index + 1} 张图片数据无效`);
		const bytes = Buffer.from(image.data, "base64");
		if (!bytes.length) throw new Error(`第 ${index + 1} 张图片为空`);
		if (bytes.toString("base64").replace(/=+$/, "") !== image.data.replace(/=+$/, ""))
			throw new Error(`第 ${index + 1} 张图片数据损坏`);
		if (bytes.length > MAX_IMAGE_ATTACHMENT_BYTES) throw new Error(`第 ${index + 1} 张图片超过单张大小上限`);
		const detected = parseImageMetadata(bytes.subarray(0, 64));
		if (!detected) throw new Error(`第 ${index + 1} 张图片不是可识别的 PNG、JPEG、GIF 或 WebP 文件`);
		if (detected.mimeType !== image.mimeType.toLowerCase())
			throw new Error(`第 ${index + 1} 张图片声明为 ${image.mimeType}，实际内容是 ${detected.mimeType}`);
		total += bytes.length;
		if (total > MAX_IMAGE_ATTACHMENT_TOTAL_BYTES) throw new Error("图片总量超过每条消息上限");
		const content: ImageContent = { type: "image", data: image.data, mimeType: image.mimeType };
		const failure = await imageDecodeFailureReason(content, { maxPixels: MAX_DECODED_IMAGE_PIXELS });
		if (failure) {
			if (/maxPixels/i.test(failure))
				throw new Error(`第 ${index + 1} 张图片解码后超过 ${MAX_DECODED_IMAGE_PIXELS / 10_000} 万像素上限`);
			throw new Error(`第 ${index + 1} 张图片无法解码：${failure}`);
		}
		contents.push(content);
	}
	return contents;
}
