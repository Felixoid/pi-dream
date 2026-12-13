import { existsSync, realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { writeAtomic } from "../core/files.ts";
import { type IdeaBuild, type IdeaFile, parseIdeaFile, serializeIdeaFile } from "../core/idea-file.ts";
import { inMemory, isPrivatePath, type Memories, memoryFile, privacyOrder, rootOf } from "../core/memory.ts";
import { appendOutcome, type OutcomeResult } from "../core/outcomes.ts";

export interface IdeaEntry {
	/** A memory path: `ideas/<name>.md`, or `private/ideas/<name>.md` in the private memory. */
	rel: string;
	text: string;
	file: IdeaFile;
}

export interface IdeaStore {
	memories: Memories;
	host: string;
	today: string;
}

/** The ideas of both memories, shared ones first; a private idea's path says `private/`. */
export async function listIdeas(memories: Memories): Promise<{ ideas: IdeaEntry[]; warnings: string[] }> {
	const ideas: IdeaEntry[] = [];
	const warnings: string[] = [];
	for (const isPrivate of privacyOrder(memories)) {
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

/** What an idea's outcome event says beyond the idea itself. */
interface IdeaEvent {
	source: "ideas" | "build";
	outcome: OutcomeResult;
	reason?: string;
	by?: "user" | "agent";
}

/** Writes the idea and logs its outcome; the rewritten entry, or undefined with nothing written or logged when the file changed since it was read. */
export async function recordIdea(store: IdeaStore, entry: IdeaEntry, file: IdeaFile, event: IdeaEvent): Promise<IdeaEntry | undefined> {
	const rewritten = await rewriteIdea(store, entry, file);
	if (!rewritten) return undefined;
	await appendOutcome(rootOf(store.memories, entry.rel), store.host, {
		date: store.today,
		source: event.source,
		outcome: event.outcome,
		kind: "idea",
		action: "idea",
		subject: basename(entry.rel, ".md"),
		...(event.reason !== undefined ? { reason: event.reason } : {}),
		...(event.by ? { by: event.by } : {}),
	});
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
	return (await recordIdea(store, entry, file, { source: "ideas", outcome: status, ...(reason ? { reason } : {}), by })) !== undefined;
}

/** Sends a built idea back to open with the reason; the build folder, worktree and branch stay where they are. */
export async function discardBuild(store: IdeaStore, entry: IdeaEntry, reason: string): Promise<boolean> {
	const file: IdeaFile = { ...entry.file, status: "open", updated: store.today, reason };
	delete file.build;
	return (await recordIdea(store, entry, file, { source: "build", outcome: "discarded", reason })) !== undefined;
}

/** Records a finished build on its idea; false, with nothing written, when the file changed since it was read. */
export async function markBuilt(store: IdeaStore, entry: IdeaEntry, build: IdeaBuild, summary: string): Promise<boolean> {
	const file: IdeaFile = { ...entry.file, status: "built", updated: store.today, build };
	// A reason left by an earlier discard or failure is about that build, not this one.
	delete file.reason;
	return (await recordIdea(store, entry, file, { source: "build", outcome: "built", reason: summary })) !== undefined;
}

/** Records another round on a built idea, with the user's note as the reason; false, with nothing written, when the file changed. */
export async function markRevised(store: IdeaStore, entry: IdeaEntry, build: IdeaBuild, note: string): Promise<boolean> {
	const file: IdeaFile = { ...entry.file, status: "built", updated: store.today, build };
	return (await recordIdea(store, entry, file, { source: "build", outcome: "revised", reason: note })) !== undefined;
}

/** Keeps the idea open with why its build failed; false, with nothing written, when the file changed since it was read. */
export async function markBuildFailed(store: IdeaStore, entry: IdeaEntry, reason: string): Promise<boolean> {
	const file: IdeaFile = { ...entry.file, status: "open", updated: store.today, reason };
	return (await recordIdea(store, entry, file, { source: "build", outcome: "failed", reason })) !== undefined;
}

/**
 * The idea an agent names, as a memory path: a full path into either memory's ideas/, a memory path
 * (`ideas/x.md`, `private/ideas/x.md`) or a slug, found in the shared memory first. Undefined outside both.
 */
export function ideaRel(memories: Memories, ref: string): string | undefined {
	const trimmed = ref.trim();
	const withMd = trimmed.endsWith(".md") ? trimmed : `${trimmed}.md`;
	const real = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path));
	const folders = privacyOrder(memories);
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
