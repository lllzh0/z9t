import type { GuiCommand } from "@z9t/workflow-ui-protocol";

/**
 * Workspace reads a non-controller window may issue for the current project.
 *
 * A second tab is allowed to consult history, search, files and project
 * metadata without taking over the task, but it may never mutate the
 * workspace or the runtime. Anything not listed here stays behind the control
 * lease; in particular `files.open` launches the host editor, `settings.read`
 * and the trace/job commands are not scoped to a single project view.
 *
 * The whitelist is intentionally a closed set of literal command types: the
 * server parses the command first and then asks this policy, so a new command
 * type is read-only only after it is added here deliberately. The controller
 * keeps its own target/revision checks after this gate.
 */
export const READ_ONLY_WORKSPACE_COMMANDS = [
	"sessions.list",
	"sessions.read",
	"sessions.entry",
	"sessions.search",
	"resources.read",
	"research.list",
	"research.read",
	"attachments.read",
	"project.read",
	"memory.read",
	"ui.read",
	"files.list",
	"files.preview",
	"changes.list",
	"changes.preview",
] as const;

export type ReadOnlyWorkspaceCommand = (typeof READ_ONLY_WORKSPACE_COMMANDS)[number];

/**
 * Runtime reads a non-controller window may issue. Chat history is scoped by
 * the controller-validated runtime scope and only hydrates model history from
 * already-persisted records; it never sends a turn.
 */
export const READ_ONLY_RUNTIME_COMMANDS = ["sidechat.history"] as const;

export type ReadOnlyRuntimeCommand = (typeof READ_ONLY_RUNTIME_COMMANDS)[number];

const READ_ONLY_WORKSPACE_COMMAND_SET: ReadonlySet<string> = new Set(READ_ONLY_WORKSPACE_COMMANDS);
const READ_ONLY_RUNTIME_COMMAND_SET: ReadonlySet<string> = new Set(READ_ONLY_RUNTIME_COMMANDS);

/**
 * True only for a parsed, workspace-scoped command from the closed read set.
 * `target` is checked here as well: a runtime-targeted command must never be
 * let through by matching a read type name.
 */
export function isReadOnlyWorkspaceCommand(
	command: Pick<GuiCommand, "type" | "target">,
): command is Pick<GuiCommand, "type" | "target"> & { type: ReadOnlyWorkspaceCommand } {
	return command.target?.kind === "workspace" && READ_ONLY_WORKSPACE_COMMAND_SET.has(command.type);
}

/** True only for the closed runtime read set, on a runtime target. */
export function isReadOnlyRuntimeCommand(
	command: Pick<GuiCommand, "type" | "target">,
): command is Pick<GuiCommand, "type" | "target"> & { type: ReadOnlyRuntimeCommand } {
	return command.target?.kind === "runtime" && READ_ONLY_RUNTIME_COMMAND_SET.has(command.type);
}

export function isReadOnlyCommand(command: Pick<GuiCommand, "type" | "target">): boolean {
	return isReadOnlyWorkspaceCommand(command) || isReadOnlyRuntimeCommand(command);
}
