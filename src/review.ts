import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { type NoteText, readNoteFile, writeAtomic, writeUnique } from "./files.ts";
import {
	type Candidate,
	formatEvidence,
	type Idea,
	ideaTitle,
	type IdeaFile,
	type Note,
	inMemory,
	inOwnMemory,
	isPrivatePath,
	notePathBeside,
	parseCandidate,
	parseIdeaFile,
	parseNote,
	pathKind,
	seenLine,
	serializeIdeaFile,
	serializeNote,
	serializeRejected,
	sha256,
	stripDatePrefix,
	mergeSeen,
	validNotePath,
} from "./format.ts";
import { closeIdea, type IdeaEntry, type IdeaStore, rewriteIdea } from "./ideas.ts";
import { type Memories, memoryFile } from "./memory.ts";
import { appendOutcome, candidateKind, ideaEdits, noteEdits, type OutcomeResult, REJECT_REASONS } from "./outcomes.ts";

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
	for (const isPrivate of memories.private ? [false, true] : [false]) await listCandidates(memories, isPrivate, pending, warnings);
	pending.sort((a, b) => a.order.localeCompare(b.order) || a.rel.localeCompare(b.rel));
	return { pending, warnings };
}

async function listCandidates(memories: Memories, isPrivate: boolean, pending: Pending[], warnings: string[]): Promise<void> {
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

type Current = NoteText;

function readCurrent(memories: Memories, path: string): Promise<Current | undefined> {
	return readNoteFile(memoryFile(memories, path));
}

function evidenceSeen(candidate: Candidate): string[] {
	return mergeSeen(candidate.evidence.map(seenLine));
}

/** The paths that must exist for the candidate to apply as proposed. */
function requiredPaths(candidate: Candidate): string[] {
	if (candidate.action === "merge") return (candidate.sources ?? []).map((s) => s.path);
	if (candidate.action === "new") return [];
	return [candidate.target!];
}

interface Assessment {
	currents: Map<string, Current>;
	gone: string[];
	stale: string[];
	conflict: boolean;
	/** Hash of every file the candidate touches as shown to the user; undefined when it did not exist. */
	shown: Map<string, string | undefined>;
}

async function assess(memories: Memories, candidate: Candidate): Promise<Assessment> {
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
function resultNote(candidate: Candidate, currents: Map<string, Current>, today: string): Note | undefined {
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
const WHEN_PLACEHOLDER = "when this applies";

/** What the editor starts with when the candidate cannot apply as proposed. */
function fallbackNote(candidate: Candidate, today: string): Note {
	if (candidate.note) return { ...candidate.note, seen: mergeSeen(candidate.note.seen, evidenceSeen(candidate)), updated: today };
	const kind = candidate.target ? pathKind(candidate.target) : "core";
	const note: Note = { kind, status: "active", seen: evidenceSeen(candidate), updated: today, extra: {}, body: `${candidate.rationale}\n` };
	if (kind !== "core") note.when = WHEN_PLACEHOLDER;
	return note;
}

export function lineDiff(before: string, after: string): string {
	const a = before.split("\n");
	const b = after.split("\n");
	const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
		}
	}
	const out: string[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length || j < b.length) {
		if (i < a.length && j < b.length && a[i] === b[j]) {
			out.push(`  ${a[i++]}`);
			j++;
		} else if (i < a.length && (j >= b.length || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) out.push(`- ${a[i++]}`);
		else out.push(`+ ${b[j++]}`);
	}
	return out.join("\n");
}

/** The first lines of every review: where the candidate is, and whether it is private. */
function reviewHead(p: Pending, index: number, total: number): string[] {
	const line = `Review ${index} of ${total}: ${p.rel}`;
	if (!isPrivatePath(p.rel)) return [line];
	return [line, "Private: it rests on private sessions or files, so what it writes stays in the private memory, unless you approve it to shared."];
}

/** What a candidate rests on: transcript evidence, or for a tidy one the memory files it cites. */
function grounds(c: Candidate): string[] {
	if (c.origin === "tidy") return ["Basis (tidy, from the memory itself):", ...(c.basis ?? []).map((path) => `- ${path}`)];
	return ["Evidence:", ...c.evidence.map((e) => `- ${formatEvidence(e)}`)];
}

function describe(p: Pending, index: number, total: number, state: Assessment, result: Note | undefined): string {
	const c = p.candidate;
	const head = reviewHead(p, index, total);
	const marks: string[] = [];
	for (const path of state.gone) marks.push(`[gone: ${path} no longer exists]`);
	for (const path of state.stale) marks.push(`[STALE: ${path} changed since the dream read it]`);
	if (state.conflict) marks.push(`[conflict: ${c.target} already exists]`);
	const moved = c.action === "revise" && result && c.target ? notePathBeside(result, c.target) : undefined;
	const move = moved && moved !== c.target ? ` (moves to ${moved}; the old note is retired)` : "";
	head.push(`${c.action} ${c.target ?? ""}${move} ${marks.join(" ")}`.trim());
	head.push(`Rationale: ${c.rationale}`, ...grounds(c), "");
	const current = c.target ? state.currents.get(c.target) : undefined;
	if (c.action === "merge" && result) {
		head.push("Merged note:", serializeNote(result).trimEnd(), "", "Sources:");
		for (const s of c.sources ?? []) {
			const body = state.currents.get(s.path)?.note?.body.trim();
			head.push(`- ${s.path}${s.path === c.target ? " (replaced)" : " (retired)"}${body ? `: ${body}` : ""}`);
		}
	} else if (current && result) {
		head.push(`Diff against ${c.target}:`, lineDiff(current.text.trimEnd(), serializeNote(result).trimEnd()));
	} else if (result || c.note) {
		head.push("Proposed note:", serializeNote(result ?? c.note!).trimEnd());
	}
	return head.join("\n");
}

export { ideaTitle };

function describeIdea(p: Pending, idea: Idea, index: number, total: number): string {
	const c = p.candidate;
	return [
		...reviewHead(p, index, total),
		`Idea: ${ideaTitle(idea)}`,
		`Rationale: ${c.rationale}`,
		...grounds(c),
		"",
		idea.body.trimEnd(),
	].join("\n");
}

/** The open idea files an idea-revise or idea-close touches, as they are now. */
interface IdeaFiles {
	current?: IdeaEntry;
	absorbed: IdeaEntry[];
	/** Missing, invalid or no longer open. */
	gone: string[];
	stale: string[];
	shown: Map<string, string | undefined>;
}

async function assessIdeas(memories: Memories, c: Candidate): Promise<IdeaFiles> {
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

const ideaLines = (idea: Idea) => `${ideaTitle(idea)}\n\n${idea.body.trimEnd()}`;

/** A blocked one can only be rejected or skipped; only a revise has an idea to edit. */
function ideaFileOptions(c: Candidate, blocked: boolean): string[] {
	if (blocked) return ["Reject", "Skip"];
	return c.action === "idea-revise" ? ["Approve", "Edit", "Reject", "Skip"] : ["Approve", "Reject", "Skip"];
}

function describeIdeaFile(p: Pending, files: IdeaFiles, revised: Idea | undefined, index: number, total: number): string {
	const c = p.candidate;
	const marks = [...files.gone.map((path) => `[gone: ${path} is missing or no longer open]`), ...files.stale.map((path) => `[STALE: ${path} changed since the dream read it]`)];
	const head = [...reviewHead(p, index, total), `${c.action} ${c.file} ${marks.join(" ")}`.trim(), `Rationale: ${c.rationale}`, ...grounds(c), ""];
	if (c.action === "idea-close") {
		head.push(`Closes ${c.file} as ${c.close}, with the rationale as the reason:`);
		if (files.current) head.push(ideaLines(files.current.file.idea));
		return head.join("\n");
	}
	if (files.current && revised) head.push(`Diff against ${c.file}:`, lineDiff(ideaLines(files.current.file.idea), ideaLines(revised)));
	else if (revised) head.push("Revised idea:", ideaLines(revised));
	if (files.absorbed.length > 0) {
		head.push("", `Absorbs, each closed as merged into ${c.file}:`);
		for (const a of files.absorbed) head.push(`- ${a.rel}: ${ideaTitle(a.file.idea)}`, ...a.file.idea.body.trimEnd().split("\n").map((l) => `    ${l}`));
	}
	return head.join("\n");
}

function slugOf(rel: string): string {
	return stripDatePrefix(basename(rel));
}

type Outcome = "approved" | "rejected" | "skipped" | "elsewhere" | "stop";
type Applied = "done" | "elsewhere" | "kept" | "again";

export interface ReviewContext {
	ctx: ExtensionContext;
	memories: Memories;
	today: string;
	/** This host; its outcome log records the review. */
	host: string;
}

const OTHER_REASON = "other (type it)";
/** For a private candidate whose lesson is general: write it into the shared memory instead. */
const TO_SHARED = "Approve to shared";

/** A general lesson or idea from private work usually belongs in the shared memory, a project note in the private one: that choice comes first. */
function approveOptions(shareable: boolean, projectNote: boolean): string[] {
	if (!shareable) return ["Approve"];
	return projectNote ? ["Approve", TO_SHARED] : [TO_SHARED, "Approve"];
}

interface Edited {
	text: string;
	note: Note;
	asNew: boolean;
}

class Review {
	private readonly r: ReviewContext;

	constructor(r: ReviewContext) {
		this.r = r;
	}

	private notify(message: string, level: "info" | "warning" | "error" = "info"): void {
		this.r.ctx.ui.notify(message, level);
	}

	private path(rel: string): string {
		return memoryFile(this.r.memories, rel);
	}

	/** The memory a candidate's results and outcome events go to: the private one for a private candidate. */
	private rootOf(p: Pending): string {
		return isPrivatePath(p.rel) && this.r.memories.private ? this.r.memories.private : this.r.memories.shared;
	}

	/** Rereads the candidate right before acting, so a candidate another host already handled is not applied twice. */
	private async stillPending(p: Pending): Promise<boolean> {
		const text = await readFile(this.path(p.rel), "utf8").catch(() => undefined);
		if (text === p.text) return true;
		this.notify(`pi-dream: ${p.rel} was already handled or changed elsewhere; skipped.`, "warning");
		return false;
	}

	/** True when every file the candidate touches is still as the user saw it in the menu. */
	private async unchangedSince(state: { shown: Map<string, string | undefined> }): Promise<boolean> {
		const changed: string[] = [];
		for (const [path, hash] of state.shown) {
			const now = await readFile(this.path(path), "utf8").catch(() => undefined);
			if ((now === undefined ? undefined : sha256(now)) !== hash) changed.push(path);
		}
		if (changed.length === 0) return true;
		this.notify(`pi-dream: ${changed.join(", ")} changed while you were reviewing; showing the candidate again.`, "warning");
		return false;
	}

	private async removeCandidate(p: Pending): Promise<void> {
		try {
			await unlink(this.path(p.rel));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			this.notify(`pi-dream: applied, but could not delete ${p.rel} (${(error as Error).message}); delete it by hand so it is not offered again.`, "error");
		}
	}

	private async record(p: Pending, outcome: OutcomeResult, extra: { reason?: string; edits?: string[] } = {}): Promise<void> {
		const c = p.candidate;
		await appendOutcome(this.rootOf(p), this.r.host, {
			date: this.r.today,
			source: "review",
			outcome,
			kind: candidateKind(c),
			action: c.action,
			subject: slugOf(p.rel),
			...(extra.reason ? { reason: extra.reason } : {}),
			...(extra.edits?.length ? { edits: extra.edits } : {}),
		});
	}

	private async skip(p: Pending): Promise<"skipped"> {
		await this.record(p, "skipped");
		return "skipped";
	}

	private async confirmStale(state: { stale: string[] }): Promise<boolean> {
		if (state.stale.length === 0) return true;
		return this.r.ctx.ui.confirm("Approve a stale candidate?", `${state.stale.join(", ")} changed since the dream read it. Approve anyway?`);
	}

	/** A private candidate that rewrites a shared note puts text learned at private work into the memory that syncs: ask first. */
	private async confirmSharedChange(p: Pending): Promise<boolean> {
		const c = p.candidate;
		if (!isPrivatePath(p.rel) || c.action === "new" || c.action === "support") return true;
		const shared = [c.target, ...(c.sources ?? []).map((s) => s.path)].filter((path): path is string => path !== undefined && !isPrivatePath(path));
		if (shared.length === 0) return true;
		return this.r.ctx.ui.confirm("Change a shared note?", `This candidate rests on private sessions, and approving it rewrites ${[...new Set(shared)].join(", ")} in the shared memory, which syncs. Approve anyway?`);
	}

	private async shareNew(p: Pending, note: Note, shown: Assessment): Promise<Outcome | "again"> {
		const applied = await this.applyToShared(p, note, shown);
		if (applied === "again") return "again";
		if (applied !== "done") return applied === "elsewhere" ? "elsewhere" : "skipped";
		await this.record(p, "approved", { reason: "approved to shared" });
		return "approved";
	}

	/** Approve to shared: a private new note, written into the shared memory under the same path, never over an existing note. */
	private async applyToShared(p: Pending, note: Note, shown: Assessment): Promise<Applied> {
		if (!(await this.stillPending(p))) return "elsewhere";
		if (!(await this.unchangedSince(shown))) return "again";
		const target = inOwnMemory(p.candidate.target!);
		try {
			await mkdir(dirname(this.path(target)), { recursive: true });
			await writeFile(this.path(target), serializeNote(note), { flag: "wx" });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			return this.refuse(`${target} exists in the shared memory already`);
		}
		this.notify(`pi-dream: wrote ${target} in the shared memory; its evidence stays in the private one.`);
		await this.removeCandidate(p);
		return "done";
	}

	private get store(): IdeaStore {
		return { memories: this.r.memories, host: this.r.host, today: this.r.today };
	}

	/** The seen lines an approved idea starts with: its evidence's, or for a tidy one those of the ideas in its basis. */
	private async ideaSeen(c: Candidate): Promise<string[]> {
		if (c.origin !== "tidy") return evidenceSeen(c);
		const seen: string[][] = [];
		for (const path of c.basis ?? []) {
			const parsed = parseIdeaFile((await readFile(this.path(path), "utf8").catch(() => "")) || "");
			if (parsed.ok) seen.push(parsed.file.seen);
		}
		return mergeSeen(...seen);
	}

	/** idea-revise rewrites an open idea and closes the ideas it absorbs; idea-close closes one. */
	private async oneIdeaFile(p: Pending, index: number, total: number): Promise<Outcome> {
		const c = p.candidate;
		let revised = c.idea;
		for (;;) {
			const files = await assessIdeas(this.r.memories, c);
			const choice = await this.r.ctx.ui.select(describeIdeaFile(p, files, revised, index, total), ideaFileOptions(c, files.gone.length > 0));
			if (choice === undefined) return "stop";
			if (choice === "Skip") return this.skip(p);
			if (choice === "Reject") {
				const rejected = await this.reject(p);
				if (rejected === "back") continue;
				return rejected;
			}
			if (choice === "Edit" && revised) {
				const text = await this.r.ctx.ui.editor("Edit the revised idea, then save to approve", serializeIdeaFile({ status: "open", idea: revised, seen: [] }));
				if (text === undefined) continue;
				const parsed = parseIdeaFile(text);
				if (!parsed.ok) {
					this.notify(`pi-dream: the edited idea is invalid (${parsed.error}); nothing written.`, "error");
					continue;
				}
				revised = parsed.file.idea;
			}
			if (!(await this.confirmStale(files))) continue;
			if (!(await this.stillPending(p))) return "elsewhere";
			if (!(await this.unchangedSince(files)) || !files.current) continue;
			const applied = c.action === "idea-revise" ? await this.reviseIdea(files.current, files.absorbed, revised!) : await this.closeOne(files.current, c);
			if (!applied) {
				this.notify(`pi-dream: ${c.file} changed while you were reviewing; showing the candidate again.`, "warning");
				continue;
			}
			await this.removeCandidate(p);
			await this.record(p, "approved", c.idea && revised ? { edits: ideaEdits(c.idea, revised) } : {});
			return "approved";
		}
	}

	private async reviseIdea(current: IdeaEntry, absorbed: IdeaEntry[], idea: Idea): Promise<boolean> {
		const seen = mergeSeen(current.file.seen, ...absorbed.map((a) => a.file.seen));
		const file: IdeaFile = { ...current.file, idea, seen, updated: this.r.today };
		if (!(await rewriteIdea(this.store, current, file))) return false;
		const closed: string[] = [];
		for (const entry of absorbed) {
			if (await closeIdea(this.store, entry, { status: "dropped", by: "user", reason: `merged into ${current.rel}` })) closed.push(entry.rel);
			else this.notify(`pi-dream: ${entry.rel} changed meanwhile and stays open.`, "warning");
		}
		this.notify(`pi-dream: revised ${current.rel}${closed.length > 0 ? `; closed ${closed.join(", ")} as merged into it` : ""}.`);
		return true;
	}

	private async closeOne(current: IdeaEntry, c: Candidate): Promise<boolean> {
		const status = c.close ?? "dropped";
		if (!(await closeIdea(this.store, current, { status, by: "user", reason: c.rationale }))) return false;
		this.notify(`pi-dream: ${current.rel} marked ${status}.`);
		return true;
	}

	async one(p: Pending, index: number, total: number): Promise<Outcome> {
		const c = p.candidate;
		if (c.action === "idea-revise" || c.action === "idea-close") return this.oneIdeaFile(p, index, total);
		if (c.idea) return this.oneIdea(p, c.idea, index, total);
		for (;;) {
			const state = await assess(this.r.memories, c);
			const result = resultNote(c, state.currents, this.r.today);
			const blocked = state.gone.length > 0 || state.conflict;
			const shareable = isPrivatePath(p.rel) && c.action === "new";
			const options = blocked ? ["Reject", "Edit as a new note", "Skip"] : [...approveOptions(shareable, c.note?.kind === "project"), "Edit", "Reject", "Skip"];
			const choice = await this.r.ctx.ui.select(describe(p, index, total, state, result), options);
			if (choice === undefined) return "stop";
			if (choice === "Skip") return this.skip(p);
			if (choice === TO_SHARED && result) {
				const shared = await this.shareNew(p, result, state);
				if (shared === "again") continue;
				return shared;
			}
			if (choice === "Reject") {
				const rejected = await this.reject(p);
				if (rejected === "back") continue;
				return rejected;
			}
			let edited: Edited | undefined;
			let edits: string[] = [];
			if (choice !== "Approve") {
				const before = result ?? fallbackNote(c, this.r.today);
				const prefill = serializeNote(before);
				const text = await this.r.ctx.ui.editor(blocked ? "Edit, then save to write it as a new note" : "Edit, then save to approve", prefill);
				if (text === undefined) continue;
				const parsed = parseNote(text);
				if (!parsed.ok) {
					this.notify(`pi-dream: the edited note is invalid (${parsed.error}); nothing written.`, "error");
					continue;
				}
				edited = { text, note: parsed.note, asNew: blocked };
				edits = noteEdits(before, parsed.note);
			}
			if (!edited?.asNew && !(await this.confirmStale(state))) continue;
			if (!edited?.asNew && !(await this.confirmSharedChange(p))) continue;
			const applied = await this.apply(p, edited, state);
			if (applied === "again") continue;
			if (applied === "done") {
				await this.record(p, "approved", { edits });
				return "approved";
			}
			return applied === "elsewhere" ? "elsewhere" : "skipped";
		}
	}

	/** An idea touches no note: approving files it in ideas/ for the user to act on with /dream-ideas. */
	private async oneIdea(p: Pending, proposed: Idea, index: number, total: number): Promise<Outcome> {
		let idea = proposed;
		const isPrivate = isPrivatePath(p.rel);
		for (;;) {
			const options = [...approveOptions(isPrivate, false), "Edit", "Reject", "Skip"];
			const choice = await this.r.ctx.ui.select(describeIdea(p, idea, index, total), options);
			if (choice === undefined) return "stop";
			if (choice === "Skip") return this.skip(p);
			if (choice === "Reject") {
				const rejected = await this.reject(p);
				if (rejected === "back") continue;
				return rejected;
			}
			if (choice === "Edit") {
				const text = await this.r.ctx.ui.editor("Edit the idea, then save to approve", serializeIdeaFile({ status: "open", idea, seen: [] }));
				if (text === undefined) continue;
				const parsed = parseIdeaFile(text);
				if (!parsed.ok) {
					this.notify(`pi-dream: the edited idea is invalid (${parsed.error}); nothing written.`, "error");
					continue;
				}
				idea = parsed.file.idea;
			}
			if (!(await this.stillPending(p))) return "elsewhere";
			const file: IdeaFile = { status: "open", idea, seen: await this.ideaSeen(p.candidate), created: this.r.today, updated: this.r.today };
			const folder = inMemory("ideas", isPrivate && choice !== TO_SHARED);
			const name = await writeUnique(this.path(folder), slugOf(p.rel), serializeIdeaFile(file));
			this.notify(`pi-dream: wrote ${folder}/${name}; act on it with /dream-ideas.`);
			await this.removeCandidate(p);
			await this.record(p, "approved", { edits: ideaEdits(proposed, idea), ...(choice === TO_SHARED ? { reason: "approved to shared" } : {}) });
			return "approved";
		}
	}

	/** A short pick list keeps the reasons comparable in the outcome log; "other" still takes free text. */
	private async rejectReason(): Promise<string | undefined> {
		const picked = await this.r.ctx.ui.select("Why reject this candidate?", [...REJECT_REASONS, OTHER_REASON]);
		if (picked !== OTHER_REASON) return picked;
		return (await this.r.ctx.ui.input("Why reject this candidate? (one line)"))?.trim() || undefined;
	}

	private async reject(p: Pending): Promise<"rejected" | "elsewhere" | "back"> {
		const reason = await this.rejectReason();
		if (!reason) return "back";
		if (!(await this.stillPending(p))) return "elsewhere";
		const text = serializeRejected(p.candidate, { from: p.host, rejected: this.r.today, reason });
		await writeUnique(this.path(inMemory("rejected", isPrivatePath(p.rel))), `${this.r.today}-${slugOf(p.rel)}`, text);
		await this.removeCandidate(p);
		await this.record(p, "rejected", { reason });
		return "rejected";
	}

	private refuse(message: string): Applied {
		this.notify(`pi-dream: ${message}; nothing written.`, "error");
		return "kept";
	}

	/** Applies the candidate, or the user's edited note, after rereading the candidate and every file it touches. */
	private async apply(p: Pending, edited: Edited | undefined, shown: Assessment): Promise<Applied> {
		if (!(await this.stillPending(p))) return "elsewhere";
		if (!(await this.unchangedSince(shown))) return "again";
		const applied = edited?.asNew ? await this.applyAsNew(p, edited) : await this.applyToTarget(p, edited);
		if (applied === "done") await this.removeCandidate(p);
		return applied;
	}

	/** Writes an edited note next to the target it could not apply to, under a free name. */
	private async applyAsNew(p: Pending, edited: Edited): Promise<Applied> {
		const slug = basename(p.candidate.target ?? slugOf(p.rel), ".md");
		const target = notePathBeside(edited.note, p.candidate.target ?? inMemory(`notes/core/${slug}.md`, isPrivatePath(p.rel)));
		if (!validNotePath(target)) return this.refuse(`${target} is not a note path under notes/`);
		const name = await writeUnique(this.path(dirname(target)), slug, edited.text);
		this.notify(`pi-dream: wrote ${dirname(target)}/${name}`);
		return "done";
	}

	/** A revise that changes the note's kind: writes the new path, which must be free, and retires the old note. */
	private async move(from: string, to: string, text: string, state: Assessment): Promise<Applied> {
		try {
			await mkdir(dirname(this.path(to)), { recursive: true });
			await writeFile(this.path(to), text, { flag: "wx" });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			return this.refuse(`${to} exists already`);
		}
		const current = state.currents.get(from)?.note;
		if (current) await writeAtomic(this.path(from), serializeNote({ ...current, status: "retired", updated: this.r.today }));
		this.notify(`pi-dream: moved ${from} to ${to}; the old note is retired.`);
		return "done";
	}

	/** Creates (new) or replaces (every other action) the note at the candidate's target; merge also retires its other sources. */
	private async applyToTarget(p: Pending, edited: Edited | undefined): Promise<Applied> {
		const c = p.candidate;
		const target = c.target!;
		const state = await assess(this.r.memories, c);
		const note = edited?.note ?? resultNote(c, state.currents, this.r.today);
		if (!note) return this.refuse(`${target} is not a valid note`);
		const text = edited?.text ?? serializeNote(note);
		const destination = notePathBeside(note, target);
		if (destination !== target) {
			if (c.action !== "revise") return this.refuse(`the note's kind does not match ${target}`);
			return this.move(target, destination, text, state);
		}
		if (c.action === "new") {
			try {
				await mkdir(dirname(this.path(target)), { recursive: true });
				await writeFile(this.path(target), text, { flag: "wx" });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				return "again";
			}
			return "done";
		}
		await writeAtomic(this.path(target), text);
		if (c.action === "merge") {
			for (const source of c.sources ?? []) {
				if (source.path === target) continue;
				const current = state.currents.get(source.path)?.note;
				if (current) await writeAtomic(this.path(source.path), serializeNote({ ...current, status: "retired", updated: this.r.today }));
			}
		}
		return "done";
	}
}

export async function runReview(r: ReviewContext): Promise<void> {
	const { pending, warnings } = await listPending(r.memories);
	if (warnings.length > 0) r.ctx.ui.notify(["pi-dream:", ...warnings].join("\n"), "warning");
	if (pending.length === 0) {
		r.ctx.ui.notify("pi-dream: no candidates to review.");
		return;
	}
	const review = new Review(r);
	const counts = { approved: 0, rejected: 0, skipped: 0, elsewhere: 0 };
	let index = 0;
	for (const p of pending) {
		index++;
		const outcome = await review.one(p, index, pending.length);
		if (outcome === "stop") break;
		counts[outcome]++;
	}
	const left = pending.length - counts.approved - counts.rejected - counts.elsewhere;
	const elsewhere = counts.elsewhere > 0 ? `, ${counts.elsewhere} already handled elsewhere` : "";
	r.ctx.ui.notify(`pi-dream review: approved ${counts.approved}, rejected ${counts.rejected}${elsewhere}, ${left} left for later.`);
}
