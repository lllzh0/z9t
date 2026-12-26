import type { CodeModeControl } from "../code-mode/control";
import type { Config } from "../config/config";
import type { Resources } from "./resources";
import type { Policy } from "../policy/policy";
import type { ChangeJournal } from "../changes/journal";
import type { Workflow } from "../workflow/workflow";
import type { Research } from "../research/research";
import type { Supervisor } from "../processes/supervisor";
import type { Sandbox } from "../processes/sandbox";
import type { ManagedMcp } from "../mcp/manager";
import type { ProductSessions } from "./sessions";

import type { ProductReview } from "../review/runner";
import type { ProductModels } from "../models/controller";
import type { LiveResources } from "./live-resources";
import type { ModelTraces } from "../diagnostics/model-trace";
import type { PresetIdentity } from "../presets/presets";
import type { PresetHandoff } from "../presets/handoff-client";
import type { TemporaryTools } from "./temporary-tools";
import type { TemporaryAccess } from "./temporary-access";
import type { TemporarySkills } from "../skills/temporary";
import type { TemporaryMcp } from "../mcp/temporary";
import type { ProductUI } from "../control/interactions";
import type { Collaboration } from "../collaboration/controller";
import type { ProjectMemoryStore } from "../project/memory";
import type { UiMode } from "@z9t/workflow-ui-protocol";

export interface ProjectRulesInfo {
	path: string;
	loaded: boolean;
	reason?: string;
	surface: "workbench" | "terminal";
}

export interface RunState {
	home: string;
	cwd: string;
	stateDir: string;
	sessionId: string;
	light: boolean;
	preset?: PresetIdentity;
	sessionDirectory?: string;
	config: Config;
	resources: Resources;
	policy: Policy;
	projectMemory: ProjectMemoryStore;
	projectRules?: string;
	/** What the host actually inspected; missing file and skip reasons stay visible. */
	projectRulesInfo?: ProjectRulesInfo;
	journal: ChangeJournal;
	workflow: Workflow;
	research: Research;
	jobs: Supervisor;
	sandbox: Sandbox;
	mcp: ManagedMcp;
	team?: Collaboration;
	turn: string;
	sessions?: ProductSessions;
	models?: ProductModels;
	review?: ProductReview;
	liveResources?: LiveResources;
	toolAccess?: TemporaryTools;
	access?: TemporaryAccess;
	skillAccess?: TemporarySkills;
	mcpAccess?: TemporaryMcp;
	traces?: ModelTraces;
	codeMode?: CodeModeControl;
	/** Non-terminal interaction surface; absent keeps the original terminal behavior. */
	ui?: ProductUI;
	/** Effective answer-card mode frozen when the workbench host is created. */
	answerUi?: UiMode;
	/** True while a background chat-window dispatch reuses the main session; cards stay off. */
	answerUiSuppressed?: boolean;
	/** A failed restore left the cached prompt suppressed. Do not submit until a refresh succeeds. */
	answerUiRestorePending?: boolean;
	/** Terminal approval overlay phase; the shell header describes Esc from this. */
	approvalUi?: { pending: number; detail: number };
	/** Process-local editor drafts, used to keep draft-bearing sessions visible. */
	sessionDrafts?: { hasDraft(sessionId: string): boolean };
	handoff?: PresetHandoff;
	snapshotWritable?: boolean;
	/** The next user message continues an interrupted turn; keep the real task. */
	preserveUserTaskForNextMessage?: boolean;
}
