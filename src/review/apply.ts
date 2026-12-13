import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { type Candidate, serializeRejected } from "../core/candidate.ts";
import { sha256, writeAtomic, writeUnique } from "../core/files.ts";
import { type Idea, type IdeaFile, parseIdeaFile, serializeIdeaFile } from "../core/idea-file.ts";
import { inMemory, inOwnMemory, isPrivatePath, memoryFile, notePathBeside, rootOf, validNotePath } from "../core/memory.ts";
import { mergeSeen, type Note, serializeNote } from "../core/note.ts";
import { appendOutcome, candidateKind, type OutcomeResult } from "../core/outcomes.ts";
import { closeIdea, type IdeaEntry, type IdeaStore, rewriteIdea } from "../ideas/store.ts";
import { assess, evidenceSeen, type Pending, resultNote, slugOf } from "./pending.ts";

/** The note the user wrote in the editor, and whether it goes beside the target as a new note. */
export interface Edited {
	text: string;
	note: Note;
	asNew: boolean;
}

/** What writing a note decision did: written (with what to tell), refused with nothing written, or a file that appeared meanwhile. */
export type Written = { status: "done"; message?: string } | { status: "refused"; why: string } | { status: "again" };

/** True when the candidate file still holds what the review read, so another host has not handled it. */
export async function stillPending(store: IdeaStore, p: Pending): Promise<boolean> {
	return (await readFile(memoryFile(store.memories, p.rel), "utf8").catch(() => undefined)) === p.text;
}

/** The files that changed since the screen showed them, by the hashes it recorded. */
export async function changedSince(store: IdeaStore, shown: ReadonlyMap<string, string | undefined>): Promise<string[]> {
	const changed: string[] = [];
	for (const [path, hash] of shown) {
		const now = await readFile(memoryFile(store.memories, path), "utf8").catch(() => undefined);
		if ((now === undefined ? undefined : sha256(now)) !== hash) changed.push(path);
	}
	return changed;
}

/** Deletes the handled candidate; why it could not, or undefined. A file already gone counts as deleted. */
export async function removeCandidate(store: IdeaStore, p: Pending): Promise<string | undefined> {
	try {
		await unlink(memoryFile(store.memories, p.rel));
		return undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		return (error as Error).message;
	}
}

/** Logs a review decision in the memory the candidate belongs to. */
export async function recordReview(store: IdeaStore, p: Pending, outcome: OutcomeResult, extra: { reason?: string; edits?: string[] } = {}): Promise<void> {
	const c = p.candidate;
	await appendOutcome(rootOf(store.memories, p.rel), store.host, {
		date: store.today,
		source: "review",
		outcome,
		kind: candidateKind(c),
		action: c.action,
		subject: slugOf(p.rel),
		...(extra.reason ? { reason: extra.reason } : {}),
		...(extra.edits?.length ? { edits: extra.edits } : {}),
	});
}

/** Files the rejected candidate in rejected/ of its memory, with the reason. */
export async function fileRejected(store: IdeaStore, p: Pending, reason: string): Promise<void> {
	const text = serializeRejected(p.candidate, { from: p.host, rejected: store.today, reason });
	await writeUnique(memoryFile(store.memories, inMemory("rejected", isPrivatePath(p.rel))), `${store.today}-${slugOf(p.rel)}`, text);
}

/** Creates `path` with `text`; false, with nothing written, when the file exists already. */
async function createNew(store: IdeaStore, path: string, text: string): Promise<boolean> {
	try {
		await mkdir(dirname(memoryFile(store.memories, path)), { recursive: true });
		await writeFile(memoryFile(store.memories, path), text, { flag: "wx" });
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		return false;
	}
}

async function retire(store: IdeaStore, path: string, note: Note | undefined): Promise<void> {
	if (note) await writeAtomic(memoryFile(store.memories, path), serializeNote({ ...note, status: "retired", updated: store.today }));
}

/** Approve to shared: a private new note, written into the shared memory under the same path, never over an existing note. */
export async function writeToShared(store: IdeaStore, p: Pending, note: Note): Promise<Written> {
	const target = inOwnMemory(p.candidate.target!);
	if (!(await createNew(store, target, serializeNote(note)))) return { status: "refused", why: `${target} exists in the shared memory already` };
	return { status: "done", message: `pi-dream: wrote ${target} in the shared memory; its evidence stays in the private one.` };
}

/** Writes the candidate's note, or the user's edited one: beside the target as a new note, or at the target. */
export function writeNote(store: IdeaStore, p: Pending, edited: Edited | undefined): Promise<Written> {
	return edited?.asNew ? writeAsNew(store, p, edited) : writeToTarget(store, p, edited);
}

/** Writes an edited note next to the target it could not apply to, under a free name. */
async function writeAsNew(store: IdeaStore, p: Pending, edited: Edited): Promise<Written> {
	const slug = basename(p.candidate.target ?? slugOf(p.rel), ".md");
	const target = notePathBeside(edited.note, p.candidate.target ?? inMemory(`notes/core/${slug}.md`, isPrivatePath(p.rel)));
	if (!validNotePath(target)) return { status: "refused", why: `${target} is not a note path under notes/` };
	const name = await writeUnique(memoryFile(store.memories, dirname(target)), slug, edited.text);
	return { status: "done", message: `pi-dream: wrote ${dirname(target)}/${name}` };
}

/** Creates (new) or replaces (every other action) the note at the candidate's target; merge also retires its other sources, and a revise that changes the kind moves the note. */
async function writeToTarget(store: IdeaStore, p: Pending, edited: Edited | undefined): Promise<Written> {
	const c = p.candidate;
	const target = c.target!;
	const state = await assess(store.memories, c);
	const note = edited?.note ?? resultNote(c, state.currents, store.today);
	if (!note) return { status: "refused", why: `${target} is not a valid note` };
	const text = edited?.text ?? serializeNote(note);
	const destination = notePathBeside(note, target);
	if (destination !== target) {
		if (c.action !== "revise") return { status: "refused", why: `the note's kind does not match ${target}` };
		if (!(await createNew(store, destination, text))) return { status: "refused", why: `${destination} exists already` };
		await retire(store, target, state.currents.get(target)?.note);
		return { status: "done", message: `pi-dream: moved ${target} to ${destination}; the old note is retired.` };
	}
	if (c.action === "new") return (await createNew(store, target, text)) ? { status: "done" } : { status: "again" };
	await writeAtomic(memoryFile(store.memories, target), text);
	if (c.action === "merge") {
		for (const source of c.sources ?? []) {
			if (source.path !== target) await retire(store, source.path, state.currents.get(source.path)?.note);
		}
	}
	return { status: "done" };
}

/** The seen lines an approved idea starts with: its evidence's, or for a tidy one those of the ideas in its basis. */
async function ideaSeen(store: IdeaStore, c: Candidate): Promise<string[]> {
	if (c.origin !== "tidy") return evidenceSeen(c);
	const seen: string[][] = [];
	for (const path of c.basis ?? []) {
		const parsed = parseIdeaFile((await readFile(memoryFile(store.memories, path), "utf8").catch(() => "")) || "");
		if (parsed.ok) seen.push(parsed.file.seen);
	}
	return mergeSeen(...seen);
}

/** Files an approved idea in ideas/ of the private or the shared memory; returns its memory path. */
export async function writeIdea(store: IdeaStore, p: Pending, idea: Idea, isPrivate: boolean): Promise<string> {
	const file: IdeaFile = { status: "open", idea, seen: await ideaSeen(store, p.candidate), created: store.today, updated: store.today };
	const folder = inMemory("ideas", isPrivate);
	const name = await writeUnique(memoryFile(store.memories, folder), slugOf(p.rel), serializeIdeaFile(file));
	return `${folder}/${name}`;
}

/**
 * idea-revise: rewrites the open idea and closes the ideas it absorbs as merged into it. Undefined,
 * with nothing written, when the idea changed since it was read; otherwise which absorbed ideas
 * closed and which changed meanwhile and stay open.
 */
export async function reviseIdeaFile(store: IdeaStore, current: IdeaEntry, absorbed: readonly IdeaEntry[], idea: Idea): Promise<{ closed: string[]; open: string[] } | undefined> {
	const seen = mergeSeen(current.file.seen, ...absorbed.map((a) => a.file.seen));
	const file: IdeaFile = { ...current.file, idea, seen, updated: store.today };
	if (!(await rewriteIdea(store, current, file))) return undefined;
	const closed: string[] = [];
	const open: string[] = [];
	for (const entry of absorbed) {
		if (await closeIdea(store, entry, { status: "dropped", by: "user", reason: `merged into ${current.rel}` })) closed.push(entry.rel);
		else open.push(entry.rel);
	}
	return { closed, open };
}

/** idea-close: closes the idea as the candidate says, with its rationale; the status, or undefined when the idea changed. */
export async function closeIdeaFile(store: IdeaStore, current: IdeaEntry, c: Candidate): Promise<"done" | "dropped" | undefined> {
	const status = c.close ?? "dropped";
	return (await closeIdea(store, current, { status, by: "user", reason: c.rationale })) ? status : undefined;
}
