import { expect, test } from "bun:test";
import type { ModelSummaryWire } from "@z9t/workflow-ui-protocol";
import {
	addComposerImage,
	composerAttachmentsSummary,
	composerImageAddError,
	composerImagesSummary,
	composerImageBytes,
	formatAttachmentBytes,
	imageAttachmentWire,
	insertFileReference,
	isSupportedImageMime,
	readComposerImage,
	removeComposerImage,
	supportsImageInput,
	type ComposerImage,
} from "../src/attachments";
import { renderMarkdown } from "../src/markdown";
import { initialState, submitCommand, type WorkbenchState } from "../src/state";

function stateWithRuntime(): WorkbenchState {
	const session = { presetId: "default", sessionId: "session-1" };
	const scope = { kind: "runtime" as const, projectId: "project-1", ...session, generation: 1 };
	return {
		...initialState(),
		status: "open",
		projectId: "project-1",
		session,
		runtime: {
			scope,
			session,
			status: "idle",
			plan: false,
			permissions: "manual",
			jobs: [],
		},
	};
}

function image(overrides: Partial<ComposerImage> = {}): ComposerImage {
	return {
		id: "image-1",
		name: "shot.png",
		mimeType: "image/png",
		data: "AAAA",
		bytes: 3,
		previewUrl: "data:image/png;base64,AAAA",
		...overrides,
	};
}

const model = (supportsImages: boolean): ModelSummaryWire => ({
	key: "opencode-go/deepseek",
	provider: "opencode-go",
	id: "deepseek",
	label: "DeepSeek",
	configured: true,
	supportsImages,
});

test("image support is explicit for the active model", () => {
	expect(supportsImageInput(model(true))).toBe(true);
	expect(supportsImageInput(model(false))).toBe(false);
	expect(supportsImageInput(undefined)).toBe(false);
	expect(isSupportedImageMime("image/png")).toBe(true);
	expect(isSupportedImageMime("image/svg+xml")).toBe(false);
});

test("pasted images can be removed and unsupported sizes stay out of the draft", () => {
	const added = addComposerImage([], image());
	expect(added.error).toBeUndefined();
	expect(added.images).toHaveLength(1);
	expect(removeComposerImage(added.images, "image-1")).toEqual([]);
	expect(composerImageBytes(added.images)).toBe(3);
	expect(formatAttachmentBytes(3)).toBe("3 B");
	expect(composerImagesSummary(added.images)).toContain("1 张图片");
	expect(imageAttachmentWire(added.images[0]!)).toEqual({ mimeType: "image/png", data: "AAAA", name: "shot.png" });

	const tooLarge = addComposerImage([], image({ bytes: 7 * 1024 * 1024 }));
	expect(tooLarge.error).toContain("单张 6 MiB");
	expect(tooLarge.images).toEqual([]);
	const many = addComposerImage(
		[image({ id: "1" }), image({ id: "2" }), image({ id: "3" }), image({ id: "4" })],
		image({ id: "5" }),
	);
	expect(many.error).toContain("最多 4 张");
	expect(many.images).toHaveLength(4);
});

test("image capacity is reserved for reads still in progress", () => {
	const ready = image({ id: "ready", bytes: 1024 });
	const pending = { bytes: 2048 };
	const png = { type: "image/png", size: 512 };
	expect(composerImageAddError([ready, pending], png)).toBeUndefined();
	expect(
		composerImageAddError([ready, pending, { bytes: 1 }, { bytes: 1 }], { type: "image/png", size: 68 }),
	).toContain("最多 4 张");
	expect(
		composerImageAddError([{ bytes: 8 * 1024 * 1024 - 10 }, pending], png),
	).toContain("总量超过");
	expect(composerImageAddError([], { type: "image/bmp", size: 10 })).toContain("仅支持");
	expect(composerImageAddError([], { type: "image/png", size: 7 * 1024 * 1024 })).toContain("单张 6 MiB");
});

test("the composer summary distinguishes finished images from reads in progress", () => {
	expect(composerAttachmentsSummary({ ready: 0, pending: 0, bytes: 0 })).toBe("未附加图片");
	expect(composerAttachmentsSummary({ ready: 2, pending: 0, bytes: 1024 })).toContain("2 张图片");
	expect(composerAttachmentsSummary({ ready: 2, pending: 0, bytes: 1024 })).not.toContain("读取");
	const loading = composerAttachmentsSummary({ ready: 1, pending: 2, bytes: 2048 });
	expect(loading).toContain("3 张图片");
	expect(loading).toContain("2 张仍在读取");
});

test("a file reference inserts only the relative path, never implicit file content", () => {
	const text = insertFileReference("看这个文件", "src/a & b.ts");
	expect(text).toBe('看这个文件 "src/a & b.ts" ');
	expect(insertFileReference("", "README.md")).toBe('"README.md" ');
	const unusual = insertFileReference("", '@dir/a "b" @secret\\c');
	expect(unusual).not.toContain("@");
	expect(JSON.parse(unusual)).toBe('@dir/a "b" @secret\\c');
	// The command generated for that draft carries the path only; no file body
	// or unrelated workspace entries are attached behind the user's back.
	const command = submitCommand(stateWithRuntime(), text, {
		controllerId: "controller-1",
		commandId: "command-1",
	});
	expect(JSON.stringify(command)).toContain("src/a & b.ts");
	expect(JSON.stringify(command)).not.toContain("files");
});

test("markdown images never load external URLs and local paths open through the file panel", () => {
	const remote = renderMarkdown("![远程图](https://example.com/a.png)");
	expect(remote).not.toContain("<img");
	expect(remote).not.toContain("example.com/a.png");
	expect(remote).toContain("外部图片不会自动加载");
	const local = renderMarkdown("![本地图](./docs/a.png)");
	expect(local).not.toContain("<img");
	expect(local).toContain('data-files-preview="docs/a.png"');
	expect(local).toContain("在文件面板查看");
});

test("pasting a real image file keeps its bytes and rejects unsupported formats visibly", async () => {
	const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="), character =>
		character.charCodeAt(0),
	);
	const image = await readComposerImage(new File([bytes], "shot.png", { type: "image/png" }));
	expect(image.name).toBe("shot.png");
	expect(image.bytes).toBe(68);
	expect(image.previewUrl.startsWith("data:image/png;base64,")).toBe(true);
	await expect(readComposerImage(new File([new Uint8Array([1, 2, 3])], "x.bmp", { type: "image/bmp" }))).rejects.toThrow(
		"仅支持",
	);
});
