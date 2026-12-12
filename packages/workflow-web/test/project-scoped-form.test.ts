import { expect, test } from "bun:test";
import { ProjectScopedForm } from "../src/project-scoped-form";

interface Form {
	title: string;
}

test("switching projects hides the form and returning restores the same draft", () => {
	const forms = new ProjectScopedForm<Form>();
	const a = { title: "A task" };
	forms.show("project-a", a);
	expect(forms.current).toBe(a);
	expect(forms.canSubmit("project-a")).toBe(true);
	expect(forms.canSubmit("project-b")).toBe(false);

	forms.switchProject("project-b");
	expect(forms.current).toBeUndefined();
	expect(forms.canSubmit("project-b")).toBe(false);
	expect(forms.canSubmit("project-a")).toBe(false);

	forms.switchProject("project-a");
	expect(forms.current).toBe(a);
	expect(forms.canSubmit("project-a")).toBe(true);
});

test("each project keeps its own form instead of reusing the previous one", () => {
	const forms = new ProjectScopedForm<Form>();
	const a = { title: "A task" };
	forms.show("project-a", a);
	forms.switchProject("project-b");
	const b = { title: "B task" };
	forms.show("project-b", b);
	forms.switchProject("project-a");
	expect(forms.current).toBe(a);
	expect(forms.current?.title).toBe("A task");
	forms.switchProject("project-b");
	expect(forms.current).toBe(b);
	expect(forms.current?.title).toBe("B task");
});

test("cancelling or saving discards only the active project's draft", () => {
	const forms = new ProjectScopedForm<Form>();
	forms.show("project-a", { title: "A task" });
	forms.switchProject("project-b");
	forms.show("project-b", { title: "B task" });
	forms.close();
	expect(forms.current).toBeUndefined();
	forms.switchProject("project-a");
	expect(forms.current?.title).toBe("A task");
});

test("a stale form cannot submit after the project changed", () => {
	const forms = new ProjectScopedForm<Form>();
	forms.show("project-a", { title: "A task" });
	const stale = forms.current;
	forms.switchProject("project-b");
	expect(forms.canSubmit("project-b")).toBe(false);
	expect(forms.current).toBeUndefined();
	expect(stale?.title).toBe("A task");
});

test("saving an older project's form while another project is open clears only that draft", () => {
	const forms = new ProjectScopedForm<Form>();
	forms.show("project-a", { title: "A task" });
	forms.switchProject("project-b");
	const b = { title: "B task" };
	forms.show("project-b", b);
	forms.close("project-a");
	expect(forms.current).toBe(b);
	forms.switchProject("project-a");
	expect(forms.current).toBeUndefined();
});
