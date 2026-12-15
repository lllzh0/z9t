/** A number identifies an additional server draft kept only on this page. */
export type TaskDraftVersion = "brief" | "personal" | number;

export interface TaskDraftChoiceLabels {
	existingTitle: string;
	preparedTitle: string;
	existingAction: string;
	preparedAction: string;
	/** Which copy auto-saves and which is lost on refresh or project switch. */
	note: string;
}

export function taskDraftChoiceLabels(existing: TaskDraftVersion, prepared: TaskDraftVersion): TaskDraftChoiceLabels {
	if (existing === "personal" && prepared === "brief")
		return {
			existingTitle: "现有草稿（输入框，自动保存）",
			preparedTitle: "任务说明（仅本页）",
			existingAction: "保留现有草稿",
			preparedAction: "改用任务说明（原稿仍在本页）",
			note: "输入框中的现有草稿会随草稿自动保存到服务器；任务说明仅保留在本页，刷新或切换项目后不可用。切换不会发送消息。",
		};
	if (existing === "brief" && prepared === "personal")
		return {
			existingTitle: "当前任务说明（输入框，自动保存）",
			preparedTitle: "原草稿（仅本页）",
			existingAction: "保留当前任务说明",
			preparedAction: "切回原草稿（两版都保留）",
			note: "输入框中的任务说明会随草稿自动保存到服务器；原草稿仅保留在本页，刷新或切换项目后不可用。切换不会发送消息。",
		};
	const label = (version: TaskDraftVersion) =>
		version === "brief" ? "任务说明" : version === "personal" ? "原草稿" : `草稿第 ${version} 版`;
	return {
		existingTitle: `${label(existing)}（输入框，自动保存）`,
		preparedTitle: `${label(prepared)}（仅本页）`,
		existingAction: "保留当前草稿",
		preparedAction: `改用${label(prepared)}`,
		note: "输入框中的草稿会自动保存。切换后，其他版本仍可从任务卡找回，仅保留在本页，刷新或切换项目后不可用。切换不会发送消息。",
	};
}
