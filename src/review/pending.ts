import { readdir, readFile } from "node:fs/promises";
import { basename } from "node:path";
import { type Candidate, parseCandidate, seenLine } from "../core/candidate.ts";
import { type NoteText, readNoteFile, sha256 } from "../core/files.ts";
import { parseIdeaFile } from "../core/idea-file.ts";
import { inMemory, type Memories, memoryFile, pathKind, privacyOrder } from "../core/memory.ts";
import { mergeSeen, type Note } from "../core/note.ts";
import { stripDatePrefix } from "../core/text.ts";
import type { IdeaEntry } from "../ideas/store.ts";

export interface Pending {
	/** Relative to the memory root. */
	rel: string;
	host: string;
	text: string;
	candidate: Candidate;
	order: string;
}

/** Pending candidates of both memories, oldest first; a private one's path says `private/`. */
export async function listPending(memories: Memories): Promise<{ pending: Pending[]; warnings: string[] }> {
	const pending: Pending[] = [];
	const warnings: string[] = [];
	for (const isPrivate of privacyOrder(memories)) await listCandidates(memories, isPrivate, pending, warnings);
	pending.sort((a, b) => a.order.localeCompare(b.order) || a.rel.localeCompare(b.rel));
	return { pending, warnings };
}

export async function listCandidates(memories: Memories, isPrivate: boolean, pending: Pending[], warnings: string[]): Promise<void> {
	const folder = inMemory("candidates", isPrivate);
	const hosts = await readdir(memoryFile(memories, folder), { withFileTypes: true }).catch(() => []);
	for (const host of hosts.filter((h) => h.isDirectory())) {
		const names = await readdir(memoryFile(memories, `${folder}/${host.name}`)).catch(() => [] as string[]);
		for (const name of names.filter((n) => n.endsWith(".md"))) {
			const rel = `${folder}/${host.name}/${name}`;
			const text = await readFile(memoryFile(memories, rel), "utf8").catch(() => undefined);
			if (text === undefined) continue;
			const parsed = parseCandidate(text);
			if (!parsed.ok) {
				warnings.push(`${rel}: skipped, ${parsed.error}`);
				continue;
			}
			const fromName = /^(\d{4}-\d{2}-\d{2})-/.exec(name)?.[1];
			const order = parsed.candidate.created ?? (fromName ? `${fromName}T00:00:00.000Z` : "");
			pending.push({ rel, host: host.name, text, candidate: parsed.candidate, order });
		}
	}
}

export type Current = NoteText;

export function readCurrent(memories: Memories, path: string): Promise<Current | undefined> {
	return readNoteFile(memoryFile(memories, path));
}

export function evidenceSeen(candidate: Candidate): string[] {
	return mergeSeen(candidate.evidence.map(seenLine));
}

/** The paths that must exist for the candidate to apply as proposed. */
export function requiredPaths(candidate: Candidate): string[] {
	if (candidate.action === "merge") return (candidate.sources ?? []).map((s) => s.path);
	if (candidate.action === "new") return [];
	return [candidate.target!];
}

export interface Assessment {
	currents: Map<string, Current>;
	gone: string[];
	stale: string[];
	conflict: boolean;
	/** Hash of every file the candidate touches as shown to the user; undefined when it did not exist. */
	shown: Map<string, string | undefined>;
}

export async function assess(memories: Memories, candidate: Candidate): Promise<Assessment> {
	const currents = new Map<string, Current>();
	const gone: string[] = [];
	const stale: string[] = [];
	const shown = new Map<string, string | undefined>();
	for (const path of requiredPaths(candidate)) {
		const current = await readCurrent(memories, path);
		shown.set(path, current && sha256(current.text));
		if (!current) {
			gone.push(path);
			continue;
		}
		currents.set(path, current);
		const expected = candidate.action === "merge" ? candidate.sources?.find((s) => s.path === path)?.sha256 : candidate.targetSha256;
		if (expected && expected !== sha256(current.text)) stale.push(path);
	}
	let conflict = false;
	const target = candidate.target;
	if (target && !shown.has(target)) {
		const existing = await readCurrent(memories, target);
		shown.set(target, existing && sha256(existing.text));
		conflict = existing !== undefined && (candidate.action === "new" || candidate.action === "merge");
	}
	return { currents, gone, stale, conflict, shown };
}

/** The note an approval writes at the candidate's target, built from the files as they are now. */
export function resultNote(candidate: Candidate, currents: Map<string, Current>, today: string): Note | undefined {
	const current = candidate.target ? currents.get(candidate.target)?.note : undefined;
	const copy = (note: Note): Note => ({ ...note, seen: [...note.seen], extra: { ...note.extra } });
	switch (candidate.action) {
		case "new":
			return candidate.note && { ...copy(candidate.note), updated: today };
		case "support":
			return current && { ...copy(current), seen: mergeSeen(current.seen, evidenceSeen(candidate)), updated: today };
		case "retire":
			return current && { ...copy(current), status: "retired", updated: today };
		case "revise":
			return candidate.note && { ...copy(candidate.note), seen: mergeSeen(candidate.note.seen, current?.seen ?? []), updated: today };
		case "merge": {
			if (!candidate.note) return undefined;
			const sourceSeen = (candidate.sources ?? []).map((s) => currents.get(s.path)?.note?.seen ?? []);
			return { ...copy(candidate.note), seen: mergeSeen(candidate.note.seen, ...sourceSeen), updated: today };
		}
	}
}

/** Prefilled for a hand-written note whose kind needs a when line; the user replaces it in the editor. */
export const WHEN_PLACEHOLDER = "when this applies";

/** What the editor starts with when the candidate cannot apply as proposed. */
export function fallbackNote(candidate: Candidate, today: string): Note {
	if (candidate.note) return { ...candidate.note, seen: mergeSeen(candidate.note.seen, evidenceSeen(candidate)), updated: today };
	const kind = candidate.target ? pathKind(candidate.target) : "core";
	const note: Note = { kind, status: "active", seen: evidenceSeen(candidate), updated: today, extra: {}, body: `${candidate.rationale}\n` };
	if (kind !== "core") note.when = WHEN_PLACEHOLDER;
	return note;
}

/** The open idea files an idea-revise or idea-close touches, as they are now. */
export interface IdeaFiles {
	current?: IdeaEntry;
	absorbed: IdeaEntry[];
	/** Missing, invalid or no longer open. */
	gone: string[];
	stale: string[];
	shown: Map<string, string | undefined>;
}

export async function assessIdeas(memories: Memories, c: Candidate): Promise<IdeaFiles> {
	const files: IdeaFiles = { absorbed: [], gone: [], stale: [], shown: new Map() };
	const wanted = [{ path: c.file!, sha256: c.fileSha256 }, ...(c.absorbs ?? [])];
	for (const { path, sha256: expected } of wanted) {
		const text = await readFile(memoryFile(memories, path), "utf8").catch(() => undefined);
		files.shown.set(path, text === undefined ? undefined : sha256(text));
		const parsed = text === undefined ? undefined : parseIdeaFile(text);
		if (!parsed?.ok || parsed.file.status !== "open") {
			files.gone.push(path);
			continue;
		}
		if (expected && expected !== sha256(text!)) files.stale.push(path);
		const entry: IdeaEntry = { rel: path, text: text!, file: parsed.file };
		if (path === c.file) files.current = entry;
		else files.absorbed.push(entry);
	}
	return files;
}

export function slugOf(rel: string): string {
	return stripDatePrefix(basename(rel));
}
