import type { PresetCapabilities } from "@z9t/workflow-ui-protocol";

const READ = new Set(["read", "ls", "grep", "find", "read_document", "read_source"]);
const WRITE = new Set(["write", "edit", "write_report"]);
const EXECUTE = new Set(["bash"]);
const NETWORK = new Set(["web_search", "web_fetch"]);
const MCP = new Set(["mcp_list", "mcp_call", "import_mcp_source"]);

/**
 * Capability preview for a preset definition. It describes what the preset
 * exposes; policy can still ask per operation or disable networking globally.
 */
export function presetCapabilities(
	tools: readonly string[],
	mcpServers: readonly string[] = [],
	resources?: { skills?: readonly unknown[]; instructions?: readonly unknown[] },
): PresetCapabilities {
	return {
		read: tools.some(name => READ.has(name)),
		write: tools.some(name => WRITE.has(name)),
		execute: tools.some(name => EXECUTE.has(name)),
		network: tools.some(name => NETWORK.has(name)),
		search: tools.includes("web_search"),
		mcp: mcpServers.length > 0 || tools.some(name => MCP.has(name)),
		tools: tools.length,
		skills: resources?.skills?.length ?? 0,
		instructions: resources?.instructions?.length ?? 0,
	};
}
