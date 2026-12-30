import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { defaultConfig, loadConfig, saveConfig } from "../src/config/config";
import { browseWorkspaces, rememberWorkspace, workspaceSessions } from "../src/gui/workspaces";
import { readWorkbenchSettings, saveWorkbenchSettings } from "../src/gui/workbench-settings";
import { ProjectStore } from "../src/project/store";
import { loadResources, matchesResumeResources } from "../src/runtime/resources";
import { sessionStateDirectory } from "../src/runtime/session-state";
import { digest } from "../src/storage";
import { builtinPreset, compilePreset } from "../src/presets/presets";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

test("directory browsing lists only child directories and remembers previously opened projects", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-workspaces-"));
	try {
		const home = path.join(root, ".data");
		const first = path.join(root, "First project");
		const second = path.join(root, "第二个项目");
		await Promise.all([
			fs.mkdir(home),
			fs.mkdir(first),
			fs.mkdir(second),
			Bun.write(path.join(root, "file.txt"), "fixture"),
		]);
		await rememberWorkspace(home, first);
		await rememberWorkspace(home, second);
		const result = await browseWorkspaces(home, first, root);
		expect(new Set(result.directories.map(item => item.name))).toEqual(new Set(["First project", "第二个项目"]));
		expect(result.recent.map(item => item.path)).toEqual([second, first]);
		await expect(browseWorkspaces(home, first, "relative/path")).rejects.toThrow();
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("settings share the product configuration and refuse a stale edit", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "gui-settings-"));
	try {
		const original = defaultConfig();
		original.resources.appendSystem = ["separate-setting.md"];
		await saveConfig(home, original);
		const initial = await readWorkbenchSettings(home);
		const saved = await saveWorkbenchSettings(home, initial.revision, { approval: "auto", searchLimit: 8 });
		expect((await loadConfig(home)).permissions.approval).toBe("auto");
		expect((await loadConfig(home)).resources.appendSystem).toEqual(original.resources.appendSystem);
		expect(await readWorkbenchSettings(home)).toEqual(saved);
		await expect(
			saveWorkbenchSettings(home, initial.revision, { approval: "manual", searchLimit: 1 }),
		).rejects.toMatchObject({ code: "conflict" });
		expect((await loadConfig(home)).search.maxResults).toBe(8);
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
});

test("answerUi defaults to auto, rounds back through save and survives older clients", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "gui-settings-answer-ui-"));
	try {
		const original = defaultConfig();
		await saveConfig(home, original);
		const initial = await readWorkbenchSettings(home);
		expect(initial.answerUi).toBe("auto");
		const saved = await saveWorkbenchSettings(home, initial.revision, {
			approval: initial.approval,
			searchLimit: initial.searchLimit,
			answerUi: "rich",
		});
		expect(saved.answerUi).toBe("rich");
		expect((await loadConfig(home)).workbench?.answerUi).toBe("rich");
		expect(saved.revision).not.toBe(initial.revision);
		// Revision now covers answerUi: a stale save using the first revision conflicts.
		await expect(
			saveWorkbenchSettings(home, initial.revision, {
				approval: "manual",
				searchLimit: 1,
				answerUi: "plain",
			}),
		).rejects.toMatchObject({ code: "conflict" });
		// An older client saving only the two legacy fields preserves the stored mode.
		const older = await saveWorkbenchSettings(home, saved.revision, { approval: "auto", searchLimit: 7 });
		expect(older.answerUi).toBe("rich");
		expect((await loadConfig(home)).workbench?.answerUi).toBe("rich");
		expect((await loadConfig(home)).search.maxResults).toBe(7);
		// Invalid values are rejected by config validation.
		const broken = { ...original, workbench: { answerUi: "rich2" } };
		await expect(saveConfig(home, broken)).rejects.toThrow(/answerUi/);
		// Old configuration files without the field load as auto.
		const legacy = { ...original } as Record<string, unknown>;
		delete legacy.workbench;
		await Bun.write(path.join(home, "config.json"), JSON.stringify(legacy));
		expect((await readWorkbenchSettings(home)).answerUi).toBe("auto");
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
});

test("projectTasks defaults on, round-trips through versioned save and survives older clients", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "gui-settings-project-tasks-"));
	try {
		const original = defaultConfig();
		await saveConfig(home, original);
		const initial = await readWorkbenchSettings(home);
		expect(initial.projectTasks).toBe(true);
		const saved = await saveWorkbenchSettings(home, initial.revision, {
			approval: initial.approval,
			searchLimit: initial.searchLimit,
			projectTasks: false,
		});
		expect(saved.projectTasks).toBe(false);
		expect((await loadConfig(home)).workbench?.projectTasks).toBe(false);
		expect(saved.revision).not.toBe(initial.revision);
		await expect(
			saveWorkbenchSettings(home, initial.revision, {
				approval: "manual",
				searchLimit: 1,
				projectTasks: true,
			}),
		).rejects.toMatchObject({ code: "conflict" });
		const older = await saveWorkbenchSettings(home, saved.revision, { approval: "auto", searchLimit: 7 });
		expect(older.projectTasks).toBe(false);
		expect((await loadConfig(home)).workbench?.projectTasks).toBe(false);
		const broken = { ...original, workbench: { projectTasks: "no" } };
		await expect(saveConfig(home, broken)).rejects.toThrow(/projectTasks/);
		const legacy = { ...original } as Record<string, unknown>;
		delete legacy.workbench;
		await Bun.write(path.join(home, "config.json"), JSON.stringify(legacy));
		expect((await readWorkbenchSettings(home)).projectTasks).toBe(true);
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
});

test("workspace session lists skip project.json while project tasks are disabled", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-workspace-list-disabled-"));
	try {
		const home = path.join(root, "home");
		const cwd = await fs.realpath(root);
		const config = defaultConfig();
		config.workbench = { answerUi: "auto", projectTasks: false };
		await saveConfig(home, config);
		const project = await ProjectStore.open(home, cwd);
		await fs.mkdir(project.dir, { recursive: true });
		const projectFile = path.join(project.dir, "project.json");
		const corrupt = "{broken-project-json";
		await Bun.write(projectFile, corrupt);
		expect(await workspaceSessions(home, cwd)).toEqual([]);
		expect(await fs.readdir(project.dir)).toEqual(["project.json"]);
		expect(await Bun.file(projectFile).text()).toBe(corrupt);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("named presets preserve the workbench answer display setting", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-settings-preset-"));
	try {
		const home = path.join(root, "home");
		const cwd = path.join(root, "work");
		await fs.mkdir(home, { recursive: true });
		await fs.mkdir(cwd, { recursive: true });
		const config = defaultConfig();
		config.workbench = { answerUi: "rich" };
		await saveConfig(home, config);
		const preset = await compilePreset(home, cwd, builtinPreset("chat"), config);
		expect(preset.config.workbench?.answerUi).toBe("rich");
		expect((await readWorkbenchSettings(home)).answerUi).toBe("rich");
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("startup settings keep older transcripts compatible without accepting unrelated resource changes", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gui-settings-resume-"));
	try {
		const previous = await loadResources(defaultConfig(), cwd, false);
		const config = defaultConfig();
		config.permissions.approval = "auto";
		config.search.maxResults = 8;
		expect(matchesResumeResources(previous.signature, config, false, await loadResources(config, cwd, false))).toBe(
			true,
		);
		config.permissions.allowNetwork = false;
		expect(matchesResumeResources(previous.signature, config, false, await loadResources(config, cwd, false))).toBe(
			false,
		);
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
});

test("resume accepts pre-upgrade spare records but still refuses a changed active endpoint or resource", async () => {
	const f = await fs.mkdtemp(path.join(os.tmpdir(), "resume-inactive-"));
	try {
		const config = defaultConfig();
		config.model = { provider: "openai", id: "gpt-4o-mini", apiKeyEnv: "LOCAL_FAKE_KEY" };
		config.savedConnections = [{ ...config.model, key: "spare", apiKeyEnv: "MISSING_SPARE_KEY" }];
		const saved = await loadResources(config, f, false);
		const legacy = digest(JSON.stringify({ config, light: false, entries: saved.entries }));
		expect(matchesResumeResources(legacy, config, false, saved)).toBe(true);
		config.savedConnections[0]!.id = "other-spare";
		const compatible = await loadResources(config, f, false);
		expect(matchesResumeResources(saved.signature, config, false, compatible)).toBe(true);
		config.model.baseUrl = "https://example.org/v1";
		expect(matchesResumeResources(saved.signature, config, false, await loadResources(config, f, false))).toBe(false);
		delete config.model.baseUrl;
		config.resources.disabled = ["tool:read"];
		expect(matchesResumeResources(saved.signature, config, false, await loadResources(config, f, false))).toBe(false);
	} finally {
		await fs.rm(f, { recursive: true, force: true });
	}
});

test("a workspace group includes a legacy session only once", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-workspace-list-"));
	try {
		const home = path.join(root, "home");
		const cwd = await fs.realpath(root);
		const manager = SessionManager.create(cwd, path.join(home, "sessions"));
		const sessionId = manager.getSessionId();
		try {
			manager.appendMessage({ role: "user", content: "继续已有的会话", timestamp: Date.now() });
			await manager.ensureOnDisk();
		} finally {
			await manager.close();
		}
		await Bun.write(
			path.join(sessionStateDirectory(home, sessionId), "manifest.json"),
			JSON.stringify({ cwd, sessionId }),
		);
		expect((await workspaceSessions(home, cwd)).map(item => item.key)).toEqual([{ presetId: "legacy", sessionId }]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
