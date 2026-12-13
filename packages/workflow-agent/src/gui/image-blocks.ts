export interface StoredImageBlock {
	type: "image";
	data: string;
	mimeType: string;
}

/**
 * The single predicate for counting persisted image blocks. Projection and
 * history must agree on the index; a malformed block is skipped by both rather
 * than shifting the index in one view.
 */
export function isStoredImageBlock(value: unknown): value is StoredImageBlock {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as { type?: unknown }).type === "image" &&
		typeof (value as { data?: unknown }).data === "string" &&
		typeof (value as { mimeType?: unknown }).mimeType === "string"
	);
}
