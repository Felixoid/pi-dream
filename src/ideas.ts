import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { writeAtomic } from "./files.ts";
import { type IdeaBuild, type IdeaFile, ideaTitle, inMemory, isPrivatePath, parseIdeaFile, serializeIdeaFile } from "./format.ts";
import { type Memories, memoryFile } from "./memory.ts";
import { applyCopy, restoreCopy } from "./copy.ts";
import { appendOutcome } from "./outcomes.ts";
import { searchableSelect } from "./pick.ts";

export interface IdeaEntry {
	/** A memory path: `ideas/<name>.md`, or `private/ideas/<name>.md` in the private memory. */
	rel: string;
	text: string;
	file: IdeaFile;
}

/** The ideas of both memories, shared ones first; a private idea's path says `private/`. */
export async function listIdeas(memories: Memories): Promise<{ ideas: IdeaEntry[]; warnings: string[] }> {
	const ideas: IdeaEntry[] = [];
	const warnings: string[] = [];
	for (const isPrivate of memories.private ? [false, true] : [false]) {
		const folder = inMemory("ideas", isPrivate);
		const names = (await readdir(memoryFile(memories, folder)).catch(() => [] as string[])).filter((n) => n.endsWith(".md")).sort();
		for (const name of names) {
			const rel = `${folder}/${name}`;
			const text = await readFile(memoryFile(memories, rel), "utf8").catch(() => undefined);
			if (text === undefined) continue;
			const parsed = parseIdeaFile(text);
			if (parsed.ok) ideas.push({ rel, text, file: parsed.file });
			else warnings.push(`${rel}: skipped, ${parsed.error}`);
		}
	}
	return { ideas, warnings };
}

/** Other open ideas for the same target and name; one change often settles several. */
export function relatedIdeas(entry: IdeaEntry, open: readonly IdeaEntry[]): IdeaEntry[] {
	const { target, name } = entry.file.idea;
	return open.filter((o) => o.rel !== entry.rel && o.file.status === "open" && o.file.idea.target === target && o.file.idea.name === name);
}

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

/** Where a build's change is: applied or not for a copy; committed, or merged into the user's checkout, for a worktree. */
export function landedWords(build: IdeaBuild): string {
	if (build.kind === "copy") return build.landed ? "applied" : "not applied";
	if (build.applied) return "landed in your checkout";
	return build.landed ? "committed" : "not committed";
}

/** What a built idea's dialog shows: where the change is and the builder's summary. */
export function buildReport(build: IdeaBuild): string {
	const landed = landedWords(build);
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
export function cleanupCommands(build: IdeaBuild): string[] {
	const commands: string[] = [];
	if (build.kind === "worktree" && build.repo && isInsideFolder(build.folder, build.checkout)) {
		commands.push(`git -C ${shellQuote(build.repo)} worktree remove ${shellQuote(build.checkout)}`);
		if (build.branch) commands.push(`git -C ${shellQuote(build.repo)} branch -D ${shellQuote(build.branch)}`);
	}
	commands.push(`rm -rf ${shellQuote(build.folder)}`);
	return commands;
}

export function isInsideFolder(folder: string, path: string): boolean {
	const rel = relative(folder, path);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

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

export interface IdeaStore {
	memories: Memories;
	host: string;
	today: string;
}

/** Where an idea's outcome events go: the private memory's log for a private idea. */
export function outcomeRoot(store: IdeaStore, rel: string): string {
	return isPrivatePath(rel) && store.memories.private ? store.memories.private : store.memories.shared;
}

export async function unchanged(store: IdeaStore, entry: IdeaEntry): Promise<boolean> {
	return (await readFile(memoryFile(store.memories, entry.rel), "utf8").catch(() => undefined)) === entry.text;
}

/** Writes the idea unless its file changed since it was read; the rewritten entry, or undefined with nothing written. */
export async function rewriteIdea(store: IdeaStore, entry: IdeaEntry, file: IdeaFile): Promise<IdeaEntry | undefined> {
	if (!(await unchanged(store, entry))) return undefined;
	const text = serializeIdeaFile(file);
	await writeAtomic(memoryFile(store.memories, entry.rel), text);
	return { rel: entry.rel, text, file };
}

/** Applies a copy build to the live files, or restores them; the idea records it. The rewritten entry, or undefined after telling the user why not. */
export async function landCopy(ctx: ExtensionContext, store: IdeaStore, entry: IdeaEntry, build: IdeaBuild, outcome: "applied" | "restored"): Promise<IdeaEntry | undefined> {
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
	await appendOutcome(outcomeRoot(store, entry.rel), store.host, { date: store.today, source: "build", outcome, kind: "idea", action: "idea", subject: basename(entry.rel, ".md") });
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
	await appendOutcome(outcomeRoot(store, entry.rel), store.host, {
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
export async function discardBuild(store: IdeaStore, entry: IdeaEntry, reason: string): Promise<boolean> {
	const file: IdeaFile = { ...entry.file, status: "open", updated: store.today, reason };
	delete file.build;
	if (!(await rewriteIdea(store, entry, file))) return false;
	await appendOutcome(outcomeRoot(store, entry.rel), store.host, {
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
	await appendOutcome(outcomeRoot(store, entry.rel), store.host, {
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

/** Records another round on a built idea, with the user's note as the reason; false, with nothing written, when the file changed. */
export async function markRevised(store: IdeaStore, entry: IdeaEntry, build: IdeaBuild, note: string): Promise<boolean> {
	const file: IdeaFile = { ...entry.file, status: "built", updated: store.today, build };
	if (!(await rewriteIdea(store, entry, file))) return false;
	await appendOutcome(outcomeRoot(store, entry.rel), store.host, {
		date: store.today,
		source: "build",
		outcome: "revised",
		kind: "idea",
		action: "idea",
		subject: basename(entry.rel, ".md"),
		reason: note,
	});
	return true;
}

/** Keeps the idea open with why its build failed; false, with nothing written, when the file changed since it was read. */
export async function markBuildFailed(store: IdeaStore, entry: IdeaEntry, reason: string): Promise<boolean> {
	const file: IdeaFile = { ...entry.file, status: "open", updated: store.today, reason };
	if (!(await rewriteIdea(store, entry, file))) return false;
	await appendOutcome(outcomeRoot(store, entry.rel), store.host, {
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

/**
 * The idea an agent names, as a memory path: a full path into either memory's ideas/, a memory path
 * (`ideas/x.md`, `private/ideas/x.md`) or a slug, found in the shared memory first. Undefined outside both.
 */
export function ideaRel(memories: Memories, ref: string): string | undefined {
	const trimmed = ref.trim();
	const withMd = trimmed.endsWith(".md") ? trimmed : `${trimmed}.md`;
	const real = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path));
	const folders = memories.private ? [false, true] : [false];
	if (isAbsolute(withMd)) {
		const owner = folders.find((isPrivate) => real(dirname(withMd)) === real(memoryFile(memories, inMemory("ideas", isPrivate))));
		return owner === undefined ? undefined : inMemory(`ideas/${basename(withMd)}`, owner);
	}
	if (withMd.startsWith("ideas/") || isPrivatePath(withMd)) return /^(private\/)?ideas\/[^/]+\.md$/.test(withMd) ? withMd : undefined;
	if (withMd.includes("/")) return undefined;
	const found = folders.map((isPrivate) => inMemory(`ideas/${withMd}`, isPrivate)).find((rel) => existsSync(memoryFile(memories, rel)));
	return found ?? `ideas/${withMd}`;
}

/** What the dream_idea_done tool does: close an open idea after an agent made its change. */
export async function finishIdea(store: IdeaStore, ref: string, summary: string): Promise<string> {
	const rel = ideaRel(store.memories, ref);
	if (!rel) throw new Error(`${ref} is not an idea file in ${memoryFile(store.memories, "ideas")}${store.memories.private ? ` or ${memoryFile(store.memories, "private/ideas")}` : ""}`);
	const text = await readFile(memoryFile(store.memories, rel), "utf8").catch(() => undefined);
	if (text === undefined) throw new Error(`${rel} does not exist`);
	const parsed = parseIdeaFile(text);
	if (!parsed.ok) throw new Error(`${rel} is not a valid idea: ${parsed.error}`);
	if (parsed.file.status !== "open" && parsed.file.status !== "built") throw new Error(`${rel} is already ${parsed.file.status}`);
	const line = summary.trim().split("\n")[0]?.trim();
	if (!line) throw new Error("say in one line what changed");
	if (!(await closeIdea(store, { rel, text, file: parsed.file }, { status: "done", by: "agent", reason: line }))) throw new Error(`${rel} changed while it was being marked; try again`);
	return `pi-dream: ${rel} marked done.`;
}
