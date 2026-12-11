import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { writeAtomic } from "./files.ts";
import { type IdeaBuild, type IdeaFile, parseIdeaFile, serializeIdeaFile } from "./format.ts";
import { applyCopy, restoreCopy } from "./copy.ts";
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
const DISCARD = "Discard the build (the idea goes back to open)";
const APPLY = "Apply the change to the live files";
const RESTORE = "Restore the live files from the backup";
const BACK = "Back";

/** What a built idea's dialog shows: where the change is and the builder's summary. */
function buildReport(build: IdeaBuild): string {
	const landed = build.kind === "worktree" ? (build.landed ? "committed" : "not committed") : build.landed ? "applied" : "not applied";
	const summary = readFileSafe(join(build.folder, "summary.md"));
	return [
		`Built in a ${build.kind} on ${build.date}, check ${build.check}, ${landed}.`,
		`Checkout: ${build.checkout}`,
		...(build.target ? [`Live files: ${build.target}`] : []),
		...(build.branch ? [`Branch: ${build.branch} from ${build.base ?? "?"}`] : []),
		"",
		summary === undefined ? `No summary in ${build.folder}.` : summary.trimEnd(),
	].join("\n");
}

function readFileSafe(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

function shellQuote(text: string): string {
	return /^[\w@%+=:,./~-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

/** pi-dream runs none of these: the branch may hold work the user wants. A worktree the user made with --in is theirs to keep. */
function cleanupCommands(build: IdeaBuild): string[] {
	const commands: string[] = [];
	if (build.kind === "worktree" && build.repo && isInsideFolder(build.folder, build.checkout)) {
		commands.push(`git -C ${shellQuote(build.repo)} worktree remove ${shellQuote(build.checkout)}`);
		if (build.branch) commands.push(`git -C ${shellQuote(build.repo)} branch -D ${shellQuote(build.branch)}`);
	}
	commands.push(`rm -rf ${shellQuote(build.folder)}`);
	return commands;
}

function isInsideFolder(folder: string, path: string): boolean {
	const rel = relative(folder, path);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Lists the open and built ideas. An open one can be worked on, marked done or dropped; a built one marked done or its build discarded, and a copy applied or restored. */
export async function runIdeas(ctx: ExtensionContext, memoryRoot: string, today: string, host: string): Promise<void> {
	for (;;) {
		const { ideas, warnings } = await listIdeas(memoryRoot);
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
		const store = { memoryRoot, host, today };
		if (entry.file.build && entry.file.status === "built") await builtIdea(ctx, store, entry, entry.file.build);
		else if ((await openIdea(ctx, store, entry, relatedIdeas(entry, open))) === "in editor") return;
	}
}

const CHANGED_ELSEWHERE = (rel: string) => `pi-dream: ${rel} changed elsewhere; showing the ideas again.`;

async function openIdea(ctx: ExtensionContext, store: IdeaStore, entry: IdeaEntry, related: readonly IdeaEntry[]): Promise<"in editor" | undefined> {
	const action = await ctx.ui.select(`${ideaTitle(entry.file.idea)}\n\n${entry.file.idea.body.trimEnd()}`, [WORK, DONE, DROP, BACK]);
	if (action === undefined || action === BACK) return undefined;
	if (action === WORK) {
		ctx.ui.setEditorText(workPrompt(entry, store.memoryRoot, related));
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

function builtActions(build: IdeaBuild): string[] {
	const copy = build.kind === "copy" ? [build.landed ? RESTORE : APPLY] : [];
	return [...copy, DONE, DISCARD, BACK];
}

async function builtIdea(ctx: ExtensionContext, store: IdeaStore, entry: IdeaEntry, build: IdeaBuild): Promise<void> {
	const action = await ctx.ui.select(`${ideaTitle(entry.file.idea)}\n\n${buildReport(build)}`, builtActions(build));
	if (action === undefined || action === BACK) return;
	if (action === DONE) {
		if (await closeIdea(store, entry, { status: "done", by: "user" })) ctx.ui.notify(`pi-dream: ${entry.rel} marked done.`);
		else ctx.ui.notify(CHANGED_ELSEWHERE(entry.rel), "warning");
		return;
	}
	if (action === APPLY || action === RESTORE) {
		await landCopy(ctx, store, entry, build, action === APPLY ? "applied" : "restored");
		return;
	}
	const reason = (await ctx.ui.input("Why discard this build? (one line)"))?.trim();
	if (!reason) return;
	if (build.kind === "copy" && build.landed) {
		const restored = await landCopy(ctx, store, entry, build, "restored");
		if (!restored) return;
		entry = restored;
	}
	if (!(await discardBuild(store, entry, reason))) {
		ctx.ui.notify(CHANGED_ELSEWHERE(entry.rel), "warning");
		return;
	}
	ctx.ui.notify([`pi-dream: ${entry.rel} is open again. The build is still there; to remove it:`, ...cleanupCommands(build).map((c) => `  ${c}`)].join("\n"));
}

export interface IdeaStore {
	memoryRoot: string;
	host: string;
	today: string;
}

async function unchanged(store: IdeaStore, entry: IdeaEntry): Promise<boolean> {
	return (await readFile(join(store.memoryRoot, entry.rel), "utf8").catch(() => undefined)) === entry.text;
}

/** Writes the idea unless its file changed since it was read; the rewritten entry, or undefined with nothing written. */
async function rewriteIdea(store: IdeaStore, entry: IdeaEntry, file: IdeaFile): Promise<IdeaEntry | undefined> {
	if (!(await unchanged(store, entry))) return undefined;
	const text = serializeIdeaFile(file);
	await writeAtomic(join(store.memoryRoot, entry.rel), text);
	return { rel: entry.rel, text, file };
}

/** Applies a copy build to the live files, or restores them; the idea records it. The rewritten entry, or undefined after telling the user why not. */
async function landCopy(ctx: ExtensionContext, store: IdeaStore, entry: IdeaEntry, build: IdeaBuild, outcome: "applied" | "restored"): Promise<IdeaEntry | undefined> {
	if (!build.target) {
		ctx.ui.notify(`pi-dream: ${entry.rel} does not say where the live files are.`, "error");
		return undefined;
	}
	if (!(await unchanged(store, entry))) {
		ctx.ui.notify(CHANGED_ELSEWHERE(entry.rel), "warning");
		return undefined;
	}
	let paths: string[];
	try {
		paths = outcome === "applied" ? await applyCopy(build.target, build.folder) : await restoreCopy(build.target, build.folder);
	} catch (error) {
		ctx.ui.notify(`pi-dream: ${outcome === "applied" ? "Apply" : "Restore"} stopped: ${(error as Error).message}`, "error");
		return undefined;
	}
	const file: IdeaFile = { ...entry.file, updated: store.today, build: { ...build, landed: outcome === "applied" } };
	const rewritten = await rewriteIdea(store, entry, file);
	if (!rewritten) {
		ctx.ui.notify(`pi-dream: the live files were ${outcome}, but ${entry.rel} changed meanwhile and does not record it.`, "warning");
		return undefined;
	}
	await appendOutcome(store.memoryRoot, store.host, { date: store.today, source: "build", outcome, kind: "idea", action: "idea", subject: basename(entry.rel, ".md") });
	const files = paths.length === 1 ? "1 file" : `${paths.length} files`;
	ctx.ui.notify(`pi-dream: ${outcome} ${files} in ${build.target}${paths.length > 0 ? `: ${paths.join(", ")}` : ""}.`);
	return rewritten;
}

interface IdeaClose {
	status: "done" | "dropped";
	by: "user" | "agent";
	reason?: string;
}

/** Marks an idea done or dropped and logs the outcome; false, with nothing written, when the file changed since it was read. */
export async function closeIdea(store: IdeaStore, entry: IdeaEntry, { status, by, reason }: IdeaClose): Promise<boolean> {
	const file: IdeaFile = { ...entry.file, status, updated: store.today, ...(reason ? { reason } : {}) };
	if (!(await rewriteIdea(store, entry, file))) return false;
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

/** Sends a built idea back to open with the reason; the build folder, worktree and branch stay where they are. */
async function discardBuild(store: IdeaStore, entry: IdeaEntry, reason: string): Promise<boolean> {
	const file: IdeaFile = { ...entry.file, status: "open", updated: store.today, reason };
	delete file.build;
	if (!(await rewriteIdea(store, entry, file))) return false;
	await appendOutcome(store.memoryRoot, store.host, {
		date: store.today,
		source: "build",
		outcome: "discarded",
		kind: "idea",
		action: "idea",
		subject: basename(entry.rel, ".md"),
		reason,
	});
	return true;
}

/** Records a finished build on its idea; false, with nothing written, when the file changed since it was read. */
export async function markBuilt(store: IdeaStore, entry: IdeaEntry, build: IdeaBuild, summary: string): Promise<boolean> {
	const file: IdeaFile = { ...entry.file, status: "built", updated: store.today, build };
	// A reason left by an earlier discard or failure is about that build, not this one.
	delete file.reason;
	if (!(await rewriteIdea(store, entry, file))) return false;
	await appendOutcome(store.memoryRoot, store.host, {
		date: store.today,
		source: "build",
		outcome: "built",
		kind: "idea",
		action: "idea",
		subject: basename(entry.rel, ".md"),
		reason: summary,
	});
	return true;
}

/** Keeps the idea open with why its build failed; false, with nothing written, when the file changed since it was read. */
export async function markBuildFailed(store: IdeaStore, entry: IdeaEntry, reason: string): Promise<boolean> {
	const file: IdeaFile = { ...entry.file, status: "open", updated: store.today, reason };
	if (!(await rewriteIdea(store, entry, file))) return false;
	await appendOutcome(store.memoryRoot, store.host, {
		date: store.today,
		source: "build",
		outcome: "failed",
		kind: "idea",
		action: "idea",
		subject: basename(entry.rel, ".md"),
		reason,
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
	if (parsed.file.status !== "open" && parsed.file.status !== "built") throw new Error(`${rel} is already ${parsed.file.status}`);
	const line = summary.trim().split("\n")[0]?.trim();
	if (!line) throw new Error("say in one line what changed");
	if (!(await closeIdea(store, { rel, text, file: parsed.file }, { status: "done", by: "agent", reason: line }))) throw new Error(`${rel} changed while it was being marked; try again`);
	return `pi-dream: ${rel} marked done.`;
}
