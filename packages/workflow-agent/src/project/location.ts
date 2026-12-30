import * as path from "node:path";
import { canonicalPath } from "../policy/policy";
import { digest } from "../storage";
import { workspaceStorageKey } from "../workspace-moves";

export interface ProjectLocation {
	readonly projectId: string;
	readonly dir: string;
	readonly workspace: string;
	readonly storageWorkspace: string;
}

/** Maps a workspace to its project storage location without creating any files. */
export async function resolveProjectLocation(home: string, workspace: string): Promise<ProjectLocation> {
	const canonical = await canonicalPath(path.resolve(workspace)).catch(() => path.resolve(workspace));
	const storageKey = await workspaceStorageKey(home, canonical);
	const projectId = digest(storageKey);
	return {
		projectId,
		dir: path.join(home, "projects", projectId),
		workspace: canonical,
		storageWorkspace: path.isAbsolute(storageKey) ? storageKey : canonical,
	};
}
