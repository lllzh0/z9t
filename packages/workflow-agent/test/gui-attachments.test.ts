import * as fs from "node:fs/promises";
import * as path from "node:path";
import { expect, test } from "bun:test";
import { GUI_PROTOCOL_VERSION, type GuiCommand, type SessionKey } from "@z9t/workflow-ui-protocol";
import { GuiWorkerClient } from "../src/gui/worker-client";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
/** 12000x12000 IHDR with a tiny IDAT; the raster would be ~576 MB if decoded. */
const BOMB_PNG = "iVBORw0KGgoAAAANSUhEUgAALuAAAC7gCAYAAABRRYzxAAAAC0lEQVR4nGNggAEAAAoAAX+AdF4AAAAASUVORK5CYII=";
const BMP_AS_PNG = "Qk0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

async function prepare(f: Awaited<ReturnType<typeof fixture>>, config = f.config) {
	await fs.mkdir(f.home, { recursive: true });
	await Bun.write(path.join(f.home, "config.json"), JSON.stringify(config));
}

function command(value: Record<string, unknown>): GuiCommand {
	return {
		v: GUI_PROTOCOL_VERSION,
		commandId: Bun.randomUUIDv7(),
		controllerId: "attachment-test",
		...value,
	} as GuiCommand;
}

test(
	"GUI refuses image drafts for a text-only model without a model request",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		const config = {
			...f.config,
			model: {
				provider: "fixture-text",
				id: "text-only",
				name: "Text only",
				api: "openai-completions",
				baseUrl: f.config.model!.baseUrl,
				contextWindow: 32_768,
				maxTokens: 4_096,
				input: ["text"],
				apiKeyEnv: "PRODUCT_TEST_KEY",
			},
		} as typeof f.config;
		await prepare(f, config);
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const { runtime } = await client.waitReady();
			const result = await client.execute(
				command({
					type: "chat.submit",
					target: runtime,
					text: "看这张图",
					images: [{ mimeType: "image/png", data: PNG, name: "shot.png" }],
				}),
			);
			expect(result.ok).toBe(false);
			expect(result.message).toContain("不支持图片输入");
			expect(f.requests).toHaveLength(0);
		} finally {
			await client.close();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a sent image appears in history, is served only from that session and disappears after deletion",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		await prepare(f);
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const scope = await client.waitReady();
			const workspace = scope.workspace;
			const target = scope.runtime;
			const session: SessionKey = { presetId: target.presetId, sessionId: target.sessionId };
			const invalidPreset = await client.execute(
				command({
					type: "attachments.read",
					target: workspace,
					session: { presetId: "missing-preset", sessionId: target.sessionId },
					sourceId: "message-1",
					imageIndex: 0,
				}),
			);
			expect(invalidPreset.ok).toBe(false);
			expect(invalidPreset.message).toContain("有效预设");
			const submitted = await client.execute(
				command({
					type: "chat.submit",
					target,
					text: "这张截图说明了布局",
					images: [{ mimeType: "image/png", data: PNG, name: "layout.png" }],
				}),
			);
			expect(submitted.ok, submitted.message).toBe(true);
			for (let n = 0; n < 500 && !f.requests.length; n++) await Bun.sleep(10);
			expect(f.requests).toHaveLength(1);
			// The model request carries the actual bytes as a data URL; the browser
			// protocol never accepted an external image URL.
			const wire = JSON.stringify(f.requests[0]!.messages);
			expect(wire).toContain('"type":"image_url"');
			expect(wire).toMatch(/data:image\/(?:png|webp|jpeg);base64,/);

			for (let n = 0; n < 500; n++) {
				if ((await client.snapshot()).runtime?.status === "idle") break;
				await Bun.sleep(10);
			}
			const page = await client.execute(command({ type: "sessions.read", target: workspace, session }));
			expect(page.ok, page.message).toBe(true);
			const entry = (
				page.data?.page as {
					entries: {
						sourceId?: string;
						role: string;
						images?: { imageIndex: number; available: boolean; mimeType?: string }[];
					}[];
				}
			).entries.find(item => item.images?.length);
			expect(entry?.sourceId).toBeTruthy();
			expect(entry?.images).toEqual([{ imageIndex: 0, available: true, mimeType: "image/webp" }]);

			const attachment = await client.execute(
				command({
					type: "attachments.read",
					target: workspace,
					session,
					sourceId: entry!.sourceId!,
					imageIndex: 0,
				}),
			);
			expect(attachment.ok, attachment.message).toBe(true);
			const image = (attachment.data?.attachment as { image: { mimeType: string; dataUrl: string; bytes: number } })
				.image;
			expect(image.mimeType).toMatch(/^image\/(?:png|webp|jpeg)$/);
			expect(image.dataUrl).toBe(`data:${image.mimeType};base64,${image.dataUrl.split(",")[1]}`);
			expect(image.bytes).toBeGreaterThan(0);

			const deleted = await client.execute(
				command({
					type: "sessions.organize",
					target: workspace,
					session,
					action: { kind: "delete", confirmed: true },
				}),
			);
			expect(deleted.ok, deleted.message).toBe(true);
			const gone = await client.execute(
				command({
					type: "attachments.read",
					target: workspace,
					session,
					sourceId: entry!.sourceId!,
					imageIndex: 0,
				}),
			);
			expect(gone.ok).toBe(false);
			expect(gone.message).toMatch(/不存在|删除/);
		} finally {
			await client.close();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT * 2,
);

test(
	"skill messages with images and unsupported image encodings are refused before admission",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		const skillDir = path.join(f.root, "vision-skill");
		const skill = path.join(skillDir, "SKILL.md");
		await Bun.write(skill, "---\nname: vision-skill\ndescription: test image handling\n---\nbody");
		const config = {
			...f.config,
			resources: { ...f.config.resources, skills: [skill] },
		} as typeof f.config;
		await prepare(f, config);
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const { runtime } = await client.waitReady();
			const submit = (text: string, data: string) =>
				client.execute(
					command({
						type: "chat.submit",
						target: runtime,
						text,
						images: [{ mimeType: "image/png", data, name: "shot.png" }],
					}),
				);
			const skillWithImage = await submit("$vision-skill 看这张图", PNG);
			expect(skillWithImage.ok).toBe(false);
			expect(skillWithImage.message).toContain("技能消息不能附加图片");
			expect(f.requests).toHaveLength(0);

			const teamWithImage = await submit("/team list", PNG);
			expect(teamWithImage.ok).toBe(false);
			expect(teamWithImage.message).toContain("协作命令不能附加图片");
			expect(f.requests).toHaveLength(0);

			const bomb = await submit("看这张图", BOMB_PNG);
			expect(bomb.ok).toBe(false);
			expect(bomb.message).toContain("万像素上限");
			expect(f.requests).toHaveLength(0);

			const wrongMagic = await submit("看这张图", BMP_AS_PNG);
			expect(wrongMagic.ok).toBe(false);
			expect(wrongMagic.message).toContain("PNG、JPEG、GIF 或 WebP");
			expect(f.requests).toHaveLength(0);
		} finally {
			await client.close();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);
