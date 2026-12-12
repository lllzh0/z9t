/**
 * Keeps an editable form attached to the project it was opened for. Switching
 * projects hides the form instead of leaving it visible for another project's
 * save target; returning to the original project restores the same object.
 */
export class ProjectScopedForm<T> {
	#active: { projectId: string; form: T } | undefined;
	#stash = new Map<string, T>();

	get active(): { projectId: string; form: T } | undefined {
		return this.#active;
	}

	get current(): T | undefined {
		return this.#active?.form;
	}

	get projectId(): string | undefined {
		return this.#active?.projectId;
	}

	show(projectId: string | undefined, form: T): void {
		if (!projectId) return;
		this.#stash.delete(projectId);
		this.#active = { projectId, form };
	}

	switchProject(projectId: string | undefined): void {
		if (this.#active?.projectId === projectId) return;
		if (this.#active) this.#stash.set(this.#active.projectId, this.#active.form);
		const restored = projectId !== undefined ? this.#stash.get(projectId) : undefined;
		this.#active = projectId !== undefined && restored !== undefined ? { projectId, form: restored } : undefined;
	}

	/** Submitting or cancelling discards the stored draft for that project. */
	close(projectId = this.#active?.projectId): void {
		if (projectId === undefined) return;
		if (this.#active?.projectId === projectId) this.#active = undefined;
		this.#stash.delete(projectId);
	}

	/** A form can only be submitted while its project is still the loaded one. */
	canSubmit(projectId: string | undefined): boolean {
		return !!this.#active && !!projectId && this.#active.projectId === projectId;
	}

	/** Gate a submit: the visible form must still belong to the active project. */
	claimSubmit(projectId: string | undefined, form: T): boolean {
		return this.canSubmit(projectId) && form === this.#active?.form;
	}
}
