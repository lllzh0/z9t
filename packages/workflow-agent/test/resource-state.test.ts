import { expect, test } from "bun:test";
import * as path from "node:path";
import { builtinPreset } from "../src/presets/presets";
import { fixture, HOST_TEST_TIMEOUT, type WireRequest } from "./helpers";

function requestToolNames(request: WireRequest | undefined): string[] {
	return (request?.tools ?? []).map(tool => tool.function.name).sort();
}

function toolStates(run: {
	result?: { resourceStates?: { kind: string; key: string; state?: string; stateReason?: string }[] };
}) {
	return new Map(
		(run.result?.resourceStates ?? [])
			.filter(resource => resource.kind === "tool")
			.map(resource => [resource.key, resource]),
	);
}

test(
	"bare preset lists 18 active product tools while MCP stays unavailable, matching the request tool list",
	async () => {
		const f = await fixture();
		try {
			const run = await f.run({ preset: "bare" });
			expect(run.code, run.stderr).toBe(0);
			const request = f.requests.at(-1);
			expect(run.result.authorization.activeTools.slice().sort()).toEqual(requestToolNames(request));
			const states = toolStates(run);
			for (const name of ["read", "write", "edit", "bash", "web_search", "web_fetch"])
				expect(states.get(name)?.state, name).toBe("active");
			for (const name of ["mcp_list", "mcp_call", "import_mcp_source"]) {
				expect(states.get(name)?.state).toBe("unavailable");
				expect(states.get(name)?.stateReason).toMatch(/MCP/);
			}
			// 18 active product tools; the unavailable MCP trio is shown, not hidden.
			expect([...states.values()].filter(tool => tool.state === "active")).toHaveLength(18);
			expect(builtinPreset("bare").name).toBe("基础产品工具");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a partial preset reports disabled tools as closed instead of implying they are usable",
	async () => {
		const f = await fixture();
		try {
			const presetFile = path.join(f.home, "presets/limited/preset.json");
			await Bun.write(
				presetFile,
				JSON.stringify({ ...builtinPreset("bare"), id: "limited", name: "limited", tools: ["read"] }),
			);
			const run = await f.run({ preset: "limited" });
			expect(run.code, run.stderr).toBe(0);
			const request = f.requests.at(-1);
			expect(run.result.authorization.activeTools.slice().sort()).toEqual(requestToolNames(request));
			const states = toolStates(run);
			expect(states.get("read")?.state).toBe("active");
			expect(states.get("write")?.state).toBe("disabled");
			expect(states.get("bash")?.state).toBe("disabled");
			expect(states.get("web_search")?.state).toBe("disabled");
			expect([...states.values()].filter(tool => tool.state === "active")).toHaveLength(1);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"chat/light mode has no tools or resources and says so instead of showing registered tools as usable",
	async () => {
		const f = await fixture();
		try {
			const run = await f.run({ preset: "chat" });
			expect(run.code, run.stderr).toBe(0);
			expect(run.result.tools).toEqual([]);
			expect(run.result.authorization.activeTools).toEqual([]);
			expect(run.result.resourceStates).toEqual([]);
			expect(requestToolNames(f.requests.at(-1))).toEqual([]);
			expect(run.result.projectRules).toMatchObject({ mode: "light", loaded: false });
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);
