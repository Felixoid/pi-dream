import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeAtomic } from "./files.ts";
import { type IdeaFile, parseIdeaFile, serializeIdeaFile } from "./format.ts";
import { ideaTitle } from "./review.ts";

export interface IdeaEntry {
	/** Relative to the memory root. */
	rel: string;
	text: string;
	file: IdeaFile;
}

export async function listIdeas(memoryRoot: string): Promise<{ ideas: IdeaEntry[]; warnings: string[] }> {
	const ideas: IdeaEntry[] = [];
	const warnings: string[] = [];
	const names = (await readdir(join(memoryRoot, "ideas")).catch(() => [] as string[])).filter((n) => n.endsWith(".md")).sort();
	for (const name of names) {
		const rel = `ideas/${name}`;
		const text = await readFile(join(memoryRoot, rel), "utf8").catch(() => undefined);
		if (text === undefined) continue;
		const parsed = parseIdeaFile(text);
		if (parsed.ok) ideas.push({ rel, text, file: parsed.file });
		else warnings.push(`${rel}: skipped, ${parsed.error}`);
	}
	return { ideas, warnings };
}

/** The prompt `/dream ideas` puts in the editor; the session then plans the change under the user's usual rules. */
export function workPrompt(entry: IdeaEntry, memoryRoot: string): string {
	const { idea } = entry.file;
	const how = idea.upstream
		? "It targets a package I do not maintain here: do not edit the installed files. Draft an issue or a PR description for its maintainers and show it to me; post nothing."
		: "Plan the change first and wait for my approval before editing files.";
	return [
		`Work on this pi-dream tooling idea from ${join(memoryRoot, entry.rel)}: ${ideaTitle(idea)}.`,
		"",
		idea.body.trimEnd(),
		"",
		how,
		"When it is done, mark it done with /dream ideas.",
	].join("\n");
}

const WORK = "Work on it (puts a prompt in the editor)";
const DONE = "Mark as done";
const DROP = "Drop it";
const BACK = "Back";

/** Lists the open ideas; picking one offers to work on it, mark it done, or drop it with a reason. */
export async function runIdeas(ctx: ExtensionContext, memoryRoot: string, today: string): Promise<void> {
	for (;;) {
		const { ideas, warnings } = await listIdeas(memoryRoot);
		if (warnings.length > 0) ctx.ui.notify(["pi-dream:", ...warnings].join("\n"), "warning");
		const open = ideas.filter((i) => i.file.status === "open");
		if (open.length === 0) {
			ctx.ui.notify("pi-dream: no open ideas; approved tooling ideas from /dream-review land here.");
			return;
		}
		const labels = open.map((i) => `${ideaTitle(i.file.idea)} (${i.rel})`);
		const picked = await ctx.ui.select(`Open tooling ideas (${open.length})`, labels);
		if (picked === undefined) return;
		const entry = open[labels.indexOf(picked)];
		if (!entry) continue;
		const action = await ctx.ui.select(`${ideaTitle(entry.file.idea)}\n\n${entry.file.idea.body.trimEnd()}`, [WORK, DONE, DROP, BACK]);
		if (action === undefined || action === BACK) continue;
		if (action === WORK) {
			ctx.ui.setEditorText(workPrompt(entry, memoryRoot));
			ctx.ui.notify("pi-dream: the idea is in the editor; send it to start.");
			return;
		}
		let reason: string | undefined;
		if (action === DROP) {
			reason = (await ctx.ui.input("Why drop this idea? (one line)"))?.trim();
			if (!reason) continue;
		}
		const now = await readFile(join(memoryRoot, entry.rel), "utf8").catch(() => undefined);
		if (now !== entry.text) {
			ctx.ui.notify(`pi-dream: ${entry.rel} changed elsewhere; showing the ideas again.`, "warning");
			continue;
		}
		const file: IdeaFile = { ...entry.file, status: action === DONE ? "done" : "dropped", updated: today, ...(reason ? { reason } : {}) };
		await writeAtomic(join(memoryRoot, entry.rel), serializeIdeaFile(file));
		ctx.ui.notify(`pi-dream: ${entry.rel} marked ${file.status}.`);
	}
}
