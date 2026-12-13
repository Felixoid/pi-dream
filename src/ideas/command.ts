import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ideaTitle } from "../core/idea-file.ts";
import { closeIdea, type IdeaEntry, type IdeaStore, listIdeas, relatedIdeas } from "./store.ts";
import { type Memories, memoryFile } from "../core/memory.ts";
import { searchableSelect } from "../ui/pick.ts";

/** The prompt `/dream-ideas` puts in the editor; the session then plans the change under the user's usual rules. */
export function workPrompt(entry: IdeaEntry, memories: Memories, related: readonly IdeaEntry[] = []): string {
	const { idea } = entry.file;
	const fileOf = (e: IdeaEntry) => memoryFile(memories, e.rel);
	const how = idea.upstream
		? "It targets a package I do not maintain here: do not edit the installed files. Draft an issue or a PR description for its maintainers and show it to me; post nothing."
		: "Plan the change first and wait for my approval before editing files.";
	const others = related.length
		? [`Other open ideas for the same ${idea.target}, to read before planning and close too if this change settles them: ${related.map(fileOf).join(", ")}.`]
		: [];
	return [
		`Work on this pi-dream tooling idea from ${fileOf(entry)}: ${ideaTitle(idea)}.`,
		"",
		idea.body.trimEnd(),
		"",
		...others,
		how,
		idea.upstream
			? `Once I have posted it, call dream_idea_done with ${fileOf(entry)} and one line on where it went.`
			: `When the change is made, call dream_idea_done with ${fileOf(entry)} and one line on what changed and where.`,
	].join("\n");
}

const WORK = "Work on it (puts a prompt in the editor)";

const DONE = "Mark as done";

const DROP = "Drop it";

const BACK = "Back";

/** Opens a built idea's review; /dream-build owns it, so it is passed in. */
export type ReviewBuilt = (ctx: ExtensionContext, store: IdeaStore, entry: IdeaEntry) => Promise<void>;

/** Lists the open and built ideas. An open one can be worked on, marked done or dropped; a built one opens its build's review. */
export async function runIdeas(ctx: ExtensionContext, memories: Memories, today: string, host: string, reviewBuilt: ReviewBuilt): Promise<void> {
	for (;;) {
		const { ideas, warnings } = await listIdeas(memories);
		if (warnings.length > 0) ctx.ui.notify(["pi-dream:", ...warnings].join("\n"), "warning");
		const open = ideas.filter((i) => i.file.status === "open");
		const shown = ideas.filter((i) => i.file.status === "open" || i.file.status === "built");
		if (shown.length === 0) {
			ctx.ui.notify("pi-dream: no open or built ideas; approved tooling ideas from /dream-review land here.");
			return;
		}
		const labels = shown.map((i) => `${ideaTitle(i.file.idea)} (${i.rel}${i.file.status === "built" ? ", built" : ""})`);
		const picked = await searchableSelect(ctx, `Tooling ideas (${shown.length})`, labels);
		if (picked === undefined) return;
		const entry = shown[labels.indexOf(picked)];
		if (!entry) continue;
		const store = { memories, host, today };
		if (entry.file.build && entry.file.status === "built") await reviewBuilt(ctx, store, entry);
		else if ((await openIdea(ctx, store, entry, relatedIdeas(entry, open))) === "in editor") return;
	}
}

export const CHANGED_ELSEWHERE = (rel: string) => `pi-dream: ${rel} changed elsewhere; showing the ideas again.`;

/** An open idea's dialog: put a work prompt in the editor, mark it done, drop it, or go back. */
export async function openIdea(ctx: ExtensionContext, store: IdeaStore, entry: IdeaEntry, related: readonly IdeaEntry[]): Promise<"in editor" | undefined> {
	const action = await ctx.ui.select(`${ideaTitle(entry.file.idea)}\n\n${entry.file.idea.body.trimEnd()}`, [WORK, DONE, DROP, BACK]);
	if (action === undefined || action === BACK) return undefined;
	if (action === WORK) {
		ctx.ui.setEditorText(workPrompt(entry, store.memories, related));
		ctx.ui.notify("pi-dream: the idea is in the editor; send it to start.");
		return "in editor";
	}
	let reason: string | undefined;
	if (action === DROP) {
		reason = (await ctx.ui.input("Why drop this idea? (one line)"))?.trim();
		if (!reason) return undefined;
	}
	const status = action === DONE ? "done" : "dropped";
	if (await closeIdea(store, entry, { status, by: "user", reason })) ctx.ui.notify(`pi-dream: ${entry.rel} marked ${status}.`);
	else ctx.ui.notify(CHANGED_ELSEWHERE(entry.rel), "warning");
	return undefined;
}
