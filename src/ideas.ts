import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { writeAtomic } from "./files.ts";
import { type IdeaFile, parseIdeaFile, serializeIdeaFile } from "./format.ts";
import { appendOutcome } from "./outcomes.ts";
import { searchableSelect } from "./pick.ts";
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

/** Other open ideas for the same target and name; one change often settles several. */
function relatedIdeas(entry: IdeaEntry, open: readonly IdeaEntry[]): IdeaEntry[] {
	const { target, name } = entry.file.idea;
	return open.filter((o) => o.rel !== entry.rel && o.file.status === "open" && o.file.idea.target === target && o.file.idea.name === name);
}

/** The prompt `/dream-ideas` puts in the editor; the session then plans the change under the user's usual rules. */
export function workPrompt(entry: IdeaEntry, memoryRoot: string, related: readonly IdeaEntry[] = []): string {
	const { idea } = entry.file;
	const how = idea.upstream
		? "It targets a package I do not maintain here: do not edit the installed files. Draft an issue or a PR description for its maintainers and show it to me; post nothing."
		: "Plan the change first and wait for my approval before editing files.";
	const others = related.length
		? [`Other open ideas for the same ${idea.target}, to read before planning and close too if this change settles them: ${related.map((r) => join(memoryRoot, r.rel)).join(", ")}.`]
		: [];
	return [
		`Work on this pi-dream tooling idea from ${join(memoryRoot, entry.rel)}: ${ideaTitle(idea)}.`,
		"",
		idea.body.trimEnd(),
		"",
		...others,
		how,
		idea.upstream
			? `Once I have posted it, call dream_idea_done with ${join(memoryRoot, entry.rel)} and one line on where it went.`
			: `When the change is made, call dream_idea_done with ${join(memoryRoot, entry.rel)} and one line on what changed and where.`,
	].join("\n");
}

const WORK = "Work on it (puts a prompt in the editor)";
const DONE = "Mark as done";
const DROP = "Drop it";
const BACK = "Back";

/** Lists the open ideas; picking one offers to work on it, mark it done, or drop it with a reason. */
export async function runIdeas(ctx: ExtensionContext, memoryRoot: string, today: string, host: string): Promise<void> {
	for (;;) {
		const { ideas, warnings } = await listIdeas(memoryRoot);
		if (warnings.length > 0) ctx.ui.notify(["pi-dream:", ...warnings].join("\n"), "warning");
		const open = ideas.filter((i) => i.file.status === "open");
		if (open.length === 0) {
			ctx.ui.notify("pi-dream: no open ideas; approved tooling ideas from /dream-review land here.");
			return;
		}
		const labels = open.map((i) => `${ideaTitle(i.file.idea)} (${i.rel})`);
		const picked = await searchableSelect(ctx, `Open tooling ideas (${open.length})`, labels);
		if (picked === undefined) return;
		const entry = open[labels.indexOf(picked)];
		if (!entry) continue;
		const action = await ctx.ui.select(`${ideaTitle(entry.file.idea)}\n\n${entry.file.idea.body.trimEnd()}`, [WORK, DONE, DROP, BACK]);
		if (action === undefined || action === BACK) continue;
		if (action === WORK) {
			ctx.ui.setEditorText(workPrompt(entry, memoryRoot, relatedIdeas(entry, open)));
			ctx.ui.notify("pi-dream: the idea is in the editor; send it to start.");
			return;
		}
		let reason: string | undefined;
		if (action === DROP) {
			reason = (await ctx.ui.input("Why drop this idea? (one line)"))?.trim();
			if (!reason) continue;
		}
		const status = action === DONE ? "done" : "dropped";
		if (!(await closeIdea({ memoryRoot, host, today }, entry, { status, by: "user", reason }))) {
			ctx.ui.notify(`pi-dream: ${entry.rel} changed elsewhere; showing the ideas again.`, "warning");
			continue;
		}
		ctx.ui.notify(`pi-dream: ${entry.rel} marked ${status}.`);
	}
}

export interface IdeaStore {
	memoryRoot: string;
	host: string;
	today: string;
}

interface IdeaClose {
	status: "done" | "dropped";
	by: "user" | "agent";
	reason?: string;
}

/** Marks an idea done or dropped and logs the outcome; false, with nothing written, when the file changed since it was read. */
export async function closeIdea(store: IdeaStore, entry: IdeaEntry, { status, by, reason }: IdeaClose): Promise<boolean> {
	const now = await readFile(join(store.memoryRoot, entry.rel), "utf8").catch(() => undefined);
	if (now !== entry.text) return false;
	const file: IdeaFile = { ...entry.file, status, updated: store.today, ...(reason ? { reason } : {}) };
	await writeAtomic(join(store.memoryRoot, entry.rel), serializeIdeaFile(file));
	await appendOutcome(store.memoryRoot, store.host, {
		date: store.today,
		source: "ideas",
		outcome: status,
		kind: "idea",
		action: "idea",
		subject: basename(entry.rel, ".md"),
		...(reason ? { reason } : {}),
		by,
	});
	return true;
}

/** The `ideas/<name>.md` an agent names, as a path relative to the memory root; undefined outside ideas/. */
export function ideaRel(memoryRoot: string, ref: string): string | undefined {
	const ideas = join(memoryRoot, "ideas");
	const trimmed = ref.trim();
	const full = isAbsolute(trimmed) ? trimmed : join(memoryRoot, trimmed.startsWith("ideas/") ? trimmed : join("ideas", trimmed));
	const file = full.endsWith(".md") ? full : `${full}.md`;
	const real = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path));
	return real(dirname(file)) === real(ideas) ? `ideas/${basename(file)}` : undefined;
}

/** What the dream_idea_done tool does: close an open idea after an agent made its change. */
export async function finishIdea(store: IdeaStore, ref: string, summary: string): Promise<string> {
	const rel = ideaRel(store.memoryRoot, ref);
	if (!rel) throw new Error(`${ref} is not an idea file in ${join(store.memoryRoot, "ideas")}`);
	const text = await readFile(join(store.memoryRoot, rel), "utf8").catch(() => undefined);
	if (text === undefined) throw new Error(`${rel} does not exist`);
	const parsed = parseIdeaFile(text);
	if (!parsed.ok) throw new Error(`${rel} is not a valid idea: ${parsed.error}`);
	if (parsed.file.status !== "open") throw new Error(`${rel} is already ${parsed.file.status}`);
	const line = summary.trim().split("\n")[0]?.trim();
	if (!line) throw new Error("say in one line what changed");
	if (!(await closeIdea(store, { rel, text, file: parsed.file }, { status: "done", by: "agent", reason: line }))) throw new Error(`${rel} changed while it was being marked; try again`);
	return `pi-dream: ${rel} marked done.`;
}
