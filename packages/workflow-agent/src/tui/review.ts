import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import { BorderedLoader } from "@oh-my-pi/pi-tui/overlays/bordered-loader";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { collectProductDiff, type ProductDiffSnapshot } from "../review/diff";
import { reviewHistory } from "../review/history";
import { redact } from "../storage";
import { showProductDocument } from "./product-document";
import type { RunState } from "../runtime/state";
import type { ProductReviewResult } from "../review/runner";

function reviewDocument(ctx: ExtensionContext, title: string, body: string): Promise<void> {
	return showProductDocument(ctx.ui, title, String(redact(body)), {
		mode: ctx.mode,
		hasUI: ctx.hasUI,
		supportsEditor: ctx.ui.supportsEditor,
		signal: ctx.signal,
	});
}

export async function showReviewHistory(state: RunState, ctx: ExtensionContext): Promise<void> {
	const records = await reviewHistory(state.stateDir);
	const sections = records.map(item =>
		[
			`${new Date(item.capturedAt).toLocaleString("zh-CN")} · ${item.cancelled ? "已取消" : item.partial ? "部分审查" : "已完成"}`,
			`基准 ${item.base || "工作区"} · ${item.model || "未记录模型"} · ${item.requests} 次请求 · 估算 $${item.cost.toFixed(4)}`,
			item.error,
			item.output,
		]
			.filter(Boolean)
			.join("\n"),
	);
	await reviewDocument(ctx, "审查历史 · 针对旧版本，最近 20 份", sections.join("\n\n") || "本会话暂无审查记录。");
}

function previewText(snapshot: ProductDiffSnapshot, model: string): string {
	return [
		`模型 ${model} · 基准 ${snapshot.base ?? "工作区"}`,
		"包括你手动修改和其他会话改过的文件。最多 6 次模型请求，可能产生费用。",
		snapshot.note,
		...snapshot.files.map(file => `${file.stage}  +${file.linesAdded} -${file.linesRemoved}  ${file.path}`),
		...snapshot.excluded.map(
			file => `未覆盖 · ${file.reason === "sensitive" ? "疑似敏感内容" : file.reason}  ${file.path}`,
		),
		"",
		snapshot.patch,
	].join("\n");
}

async function confirmScope(state: RunState, ctx: ExtensionContext, base?: string) {
	const omitted = new Set<string>();
	const model = sanitizeText(state.models?.current().key ?? "当前模型");
	let snapshot = await collectProductDiff(state, base, ctx.signal);
	if (!snapshot.files.length) {
		await reviewDocument(ctx, "没有可审查的文本 · 未发送", previewText(snapshot, model));
		return;
	}
	while (!ctx.signal?.aborted) {
		const included = [...new Set(snapshot.files.map(file => file.path))];
		const scope = `${included.length} 个文件 · ${Buffer.byteLength(snapshot.patch)} 字节 · 未覆盖 ${snapshot.excluded.length} 项`;
		const submit = snapshot.allowContextReads
			? "确认发送差异（模型可只读查阅项目）"
			: "确认发送选中差异（不提供读取工具）";
		const inspect = "查看文件清单、遗漏和完整差异";
		const paths = [...included, ...omitted];
		const labels = paths.map((name, i) => `${i + 1}. ${omitted.has(name) ? "恢复" : "排除"} · ${sanitizeText(name)}`);
		const choice = await ctx.ui.select(
			`审查 · 最多 6 次请求，可能收费 · ${scope} · ${model} · ${sanitizeText(base ?? "工作区")}`,
			["取消", ...(included.length ? [submit] : []), inspect, ...labels],
			{ signal: ctx.signal },
		);
		if (!choice || choice === "取消") return;
		if (choice === submit && included.length) return { id: snapshot.id, excludedPaths: [...omitted] };
		if (choice === inspect) {
			await reviewDocument(ctx, "待发送范围 · 关闭后返回确认", previewText(snapshot, model));
			continue;
		}
		const path = paths[labels.indexOf(choice)];
		if (!path) return;
		if (!omitted.delete(path)) omitted.add(path);
		snapshot = await collectProductDiff(state, base, ctx.signal, { excludedPaths: [...omitted] });
	}
}

export async function reviewFromCommand(
	state: RunState,
	ctx: ExtensionContext,
	base?: string,
): Promise<ProductReviewResult | undefined> {
	const review = state.review;
	if (!review) throw new Error("代码审查尚未初始化。");
	if (ctx.mode !== "tui" || !ctx.hasUI) return review.run(base, ctx.signal);
	const consent = await confirmScope(state, ctx, base);
	if (!consent) return;
	let running: Promise<ProductReviewResult> | undefined;
	try {
		const outcome = await ctx.ui.custom<{ result?: ProductReviewResult; error?: unknown }>(
			(tui, theme, _keys, done) => {
				const loader = new BorderedLoader(tui, theme, "只读审查代码中；按 Esc 取消");
				const signal = AbortSignal.any([loader.signal, ...(ctx.signal ? [ctx.signal] : [])]);
				running = Promise.resolve().then(() => review.run(base, signal, consent.id, consent));
				void running.then(
					result => done({ result }),
					error => done({ error }),
				);
				return loader;
			},
			{ signal: ctx.signal },
		);
		if (outcome?.error) throw outcome.error;
		if (!outcome?.result) throw new Error("审查已取消。");
		return outcome.result;
	} finally {
		// Keep the transition locked until native request cleanup and usage have
		// settled, including when the containing UI is closed or cancelled.
		if (ctx.signal?.aborted) review.cancel();
		await running?.catch(() => {});
	}
}
