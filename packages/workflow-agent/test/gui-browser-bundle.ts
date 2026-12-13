import { resolve } from "node:path";

// Build both entry points in one browser bundle pass. Repeated Bun.build calls
// in the same test process can invalidate the resolver cache for shared files.
let bundle: Promise<Bun.BuildOutput> | undefined;
export async function browserScript(entry: "main" | "model-login-panel"): Promise<string> {
	bundle ??= Bun.build({
		entrypoints: ["main", "model-login-panel"].map(name =>
			resolve(import.meta.dir, `../../workflow-web/src/${name}.ts`),
		),
		target: "browser",
		format: "cjs",
	});
	const build = await bundle;
	const output = build.outputs.find(file => file.path.endsWith(`/${entry}.js`));
	if (!output) throw new Error(`Missing browser entry: ${entry}`);
	return output.text();
}
