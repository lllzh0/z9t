import { expect, test } from "bun:test";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";

function remote() {
	const calls: string[] = [];
	let closed = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method === "DELETE") {
				closed++;
				return new Response(null, { status: 200 });
			}
			if (request.method !== "POST") return new Response(null, { status: 405 });
			const body = (await request.json()) as { id?: string; method: string; params?: { name?: string } };
			if (body.id === undefined) return new Response(null, { status: 202 });
			let result: unknown = {};
			if (body.method === "initialize")
				result = {
					protocolVersion: "2025-11-25",
					serverInfo: { name: "resource-grant-fixture", version: "1" },
					capabilities: { tools: {} },
				};
			if (body.method === "tools/list")
				result = {
					tools: ["read_record", "update_record"].map(name => ({
						name,
						inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
					})),
				};
			if (body.method === "tools/call") {
				calls.push(body.params?.name ?? "");
				result = { content: [{ type: "text", text: "MCP_GRANT_RESULT" }] };
			}
			return Response.json(
				{ jsonrpc: "2.0", id: body.id, result },
				{ headers: { "Mcp-Session-Id": "resource-grant-session" } },
			);
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/mcp`,
		calls,
		get closed() {
			return closed;
		},
		close() {
			server.stop(true);
		},
	};
}

test(
	"GUI resources include per-tool MCP grants and revoking one keeps the other grant and connection",
	async () => {
		const f = await fixture();
		const server = remote();
		try {
			f.config.permissions.allowNetwork = true;
			f.config.mcpServers = { fixture: { url: server.url } };
			const run = await f.run({
				preset: "bare",
				approve: true,
				approveResource: "run",
				action: "mcp-grants-in-resources",
			});
			expect(run.code, run.stderr).toBe(0);
			const result = run.result.actionResult;
			expect(result.grantsBefore).toHaveLength(3);
			expect(result.grantsBefore.map((grant: { scope: string }) => grant.scope)).toEqual([
				"connection",
				"tool",
				"tool",
			]);
			const beforeHttp = result.resourcesBefore.filter((resource: { kind: string }) => resource.kind === "mcp");
			expect(beforeHttp).toHaveLength(3);
			expect(beforeHttp).toContainEqual(
				expect.objectContaining({
					scope: "tool",
					tool: "read_record",
					temporary: true,
					state: "temporary",
					expires: "本次Agent运行结束",
				}),
			);
			expect(beforeHttp.find((resource: { scope: string }) => resource.scope === "connection")).toMatchObject({
				state: "temporary",
				description: expect.stringContaining("后台连接"),
			});
			expect(result.grantsAfter).toHaveLength(2);
			expect(result.grantsAfter.some((grant: { tool?: string }) => grant.tool === "read_record")).toBe(false);
			expect(result.grantsAfter.some((grant: { tool?: string }) => grant.tool === "update_record")).toBe(true);
			expect(result.grantsAfter.some((grant: { scope: string }) => grant.scope === "connection")).toBe(true);
			// The connection is a separate background grant and stays connected.
			expect(result.status).toMatchObject([{ name: "fixture", status: "connected" }]);
			const afterHttp = result.resourcesAfter.filter((resource: { kind: string }) => resource.kind === "mcp");
			expect(afterHttp).toHaveLength(2);
			expect(afterHttp.some((resource: { tool?: string }) => resource.tool === "read_record")).toBe(false);
			expect(afterHttp.some((resource: { tool?: string }) => resource.tool === "update_record")).toBe(true);
			const listed = result.temporaryTools.find((entry: { name: string }) => entry.name === "fixture");
			expect(listed.tools).toMatchObject([
				{ name: "read_record", temporary: false },
				{ name: "update_record", temporary: true },
			]);
		} finally {
			server.close();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);
