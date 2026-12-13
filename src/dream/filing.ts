import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type Candidate, type Evidence, type MergeSource, parseCandidate, seenLine, serializeCandidate } from "../core/candidate.ts";
import type { DreamConfig } from "../core/config.ts";
import { type NoteText, readNoteFile, sha256, writeAtomic, writeUnique } from "../core/files.ts";
import { parseIdeaFile } from "../core/idea-file.ts";
import { inMemory, isPrivatePath, type Memories, memoriesOf, memoryFile, notePath, notePathBeside, rootFor, validIdeaPath, validNotePath } from "../core/memory.ts";
import { mergeSeen, serializeNote } from "../core/note.ts";
import { appendOutcome, candidateKind } from "../core/outcomes.ts";
import type { DreamPlan } from "./run-folder.ts";
import { localDate, slugify, stripDatePrefix } from "../core/text.ts";
import { findSecret, type Transcript } from "./transcripts.ts";
import { VERBATIM_WORDS, VerbatimCheck } from "./verbatim.ts";

const MAX_CANDIDATE_BYTES = 64 * 1024;

export interface Dropped {
	file: string;
	reason: string;
}

export interface FilingResult {
	filed: string[];
	dropped: Dropped[];
	/** Notes whose `seen` a support updated directly, without review. */
	seenAgain: string[];
}

/**
 * Applies a support straight to its note: it only adds `seen` lines, so it needs no review. Returns
 * false when the note changed or vanished since the worker read it; the support is then filed for review.
 */
async function applySupport(memories: Memories, candidate: Candidate, today: string): Promise<boolean> {
	const path = memoryFile(memories, candidate.target!);
	const current = await readNoteFile(path);
	if (!current?.note || sha256(current.text) !== candidate.targetSha256) return false;
	const note = { ...current.note, seen: mergeSeen(current.note.seen, candidate.evidence.map(seenLine)), updated: today };
	await writeAtomic(path, serializeNote(note));
	return true;
}

/** Filing stopped partway; `partial` lists what reached the synced folder before it did. */
export class FilingError extends Error {
	readonly partial: FilingResult;

	constructor(message: string, partial: FilingResult) {
		super(message);
		this.partial = partial;
	}
}

interface Snapshot {
	read(path: string): Promise<NoteText | undefined>;
	/** Any file of the snapshot as text: a note, an idea or a rejected proposal. */
	raw(path: string): Promise<string | undefined>;
	texts: string[];
}

async function loadSnapshot(runDir: string): Promise<Snapshot> {
	const texts: string[] = [];
	const walk = async (dir: string): Promise<void> => {
		for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) await walk(path);
			else if (entry.name.endsWith(".md")) texts.push(await readFile(path, "utf8"));
		}
	};
	await walk(join(runDir, "notes"));
	return { texts, read: (path) => readNoteFile(join(runDir, path)), raw: (path) => readFile(join(runDir, path), "utf8").catch(() => undefined) };
}

/**
 * Why the transcript evidence does not hold, or undefined: every line must cite a session and entry
 * of this run. The host and date come from the transcript, and repeated citations are dropped.
 */
function evidenceError(candidate: Candidate, ctx: ValidationContext): string | undefined {
	const evidence: Evidence[] = [];
	for (const e of candidate.evidence) {
		const transcript = ctx.transcripts.get(e.session);
		if (!transcript) return `evidence cites unknown session ${e.session}`;
		if (!transcript.entryIds.has(e.entry)) return `evidence cites unknown entry ${e.entry} in session ${e.session}`;
		evidence.push({ ...e, host: ctx.config.host, date: transcript.date });
	}
	candidate.evidence = evidence.filter((e, i) => evidence.findIndex((o) => o.session === e.session && o.entry === e.entry) === i);
	return undefined;
}

/** Why a tidy candidate's basis does not hold, or undefined: every path it rests on must be in the snapshot. */
async function basisError(candidate: Candidate, ctx: ValidationContext): Promise<string | undefined> {
	for (const path of candidate.basis ?? []) {
		if ((await ctx.snapshot.raw(path)) === undefined) return `basis cites ${path}, which the memory does not have`;
	}
	return undefined;
}

/** The seen lines a tidy candidate's basis carries: those of the notes and ideas it rests on. */
async function basisSeen(candidate: Candidate, ctx: ValidationContext): Promise<string[]> {
	const seen: string[][] = [];
	for (const path of candidate.basis ?? []) {
		if (validNotePath(path)) seen.push((await ctx.snapshot.read(path))?.note?.seen ?? []);
		else if (validIdeaPath(path)) {
			const parsed = parseIdeaFile((await ctx.snapshot.raw(path)) ?? "");
			if (parsed.ok) seen.push(parsed.file.seen);
		}
	}
	return mergeSeen(...seen);
}

/**
 * The seen lines a new note or idea starts with: those of its evidence, or for a tidy one those of its
 * basis. A tidy revise, merge or retire keeps the notes' own lines, so it adds none.
 */
async function startingSeen(candidate: Candidate, ctx: ValidationContext): Promise<string[]> {
	if (candidate.origin !== "tidy") return mergeSeen(candidate.evidence.map(seenLine));
	return candidate.action === "new" || candidate.action === "idea" ? basisSeen(candidate, ctx) : [];
}

/** The hash of an open idea in the snapshot, or why it cannot be revised, absorbed or closed. */
async function openIdeaHash(path: string, ctx: ValidationContext): Promise<{ sha256: string } | string> {
	const text = await ctx.snapshot.raw(path);
	if (text === undefined) return `${path} does not exist`;
	const parsed = parseIdeaFile(text);
	if (!parsed.ok) return `${path} is not a valid idea: ${parsed.error}`;
	if (parsed.file.status !== "open") return `${path} is ${parsed.file.status}; only open ideas can be revised, absorbed or closed`;
	return { sha256: sha256(text) };
}

async function resolveIdeaFile(candidate: Candidate, ctx: ValidationContext): Promise<string | undefined> {
	if (candidate.action === "idea-revise" && !candidate.idea) return "idea-revise needs the revised idea";
	const file = await openIdeaHash(candidate.file!, ctx);
	if (typeof file === "string") return file;
	candidate.fileSha256 = file.sha256;
	const absorbs: MergeSource[] = [];
	for (const source of candidate.absorbs ?? []) {
		const absorbed = await openIdeaHash(source.path, ctx);
		if (typeof absorbed === "string") return absorbed;
		absorbs.push({ path: source.path, sha256: absorbed.sha256 });
	}
	if (candidate.absorbs) candidate.absorbs = absorbs;
	return undefined;
}

/**
 * A candidate is private when it cites a private session, or names a file in the private memory: what
 * it teaches comes from private work, so it is filed, logged and applied there.
 */
function isPrivateCandidate(c: Candidate, transcripts: ReadonlyMap<string, Transcript>): boolean {
	if (c.evidence.some((e) => transcripts.get(e.session)?.private)) return true;
	const paths = [c.target, c.file, ...(c.sources ?? []).map((s) => s.path), ...(c.absorbs ?? []).map((a) => a.path), ...(c.basis ?? [])];
	return paths.some((path) => path !== undefined && isPrivatePath(path));
}

interface ValidationContext {
	config: DreamConfig;
	memories: Memories;
	transcripts: Map<string, Transcript>;
	snapshot: Snapshot;
	verbatim: VerbatimCheck;
	today: string;
}

/** Checks one worker output and fills in what the code knows better than the model; returns the candidate or why it was dropped. */
async function validate(text: string, slug: string, ctx: ValidationContext): Promise<{ candidate: Candidate; isPrivate: boolean } | string> {
	if (Buffer.byteLength(text) > MAX_CANDIDATE_BYTES) return `larger than ${MAX_CANDIDATE_BYTES} bytes`;
	const parsed = parseCandidate(text);
	if (!parsed.ok) return `invalid: ${parsed.error}`;
	if (findSecret(text)) return "contains something that looks like a secret";
	const candidate = parsed.candidate;

	const evidence = evidenceError(candidate, ctx);
	if (evidence) return evidence;
	const isPrivate = isPrivateCandidate(candidate, ctx.transcripts);
	if (isPrivate && !ctx.memories.private) return "names a file in the private memory, but no privatePaths are set";

	const basis = await basisError(candidate, ctx);
	if (basis) return basis;
	const targetError = await resolveTargets(candidate, slug, await startingSeen(candidate, ctx), ctx, isPrivate);
	if (targetError) return targetError;

	const prose = [
		candidate.rationale,
		...candidate.evidence.map((e) => e.paraphrase),
		candidate.note?.when ?? "",
		candidate.note?.body ?? "",
		candidate.idea?.name ?? "",
		candidate.idea?.body ?? "",
	].join("\n");
	const copied = ctx.verbatim.find(prose);
	if (copied) return `copies ${VERBATIM_WORDS} or more words from a transcript: "${copied}"`;
	if (findSecret(serializeCandidate(candidate))) return "contains something that looks like a secret";
	return { candidate, isPrivate };
}

async function resolveTargets(candidate: Candidate, slug: string, evidenceSeen: string[], ctx: ValidationContext, isPrivate: boolean): Promise<string | undefined> {
	const note = candidate.note;
	if (note) note.updated = ctx.today;
	switch (candidate.action) {
		case "new": {
			if (!note) return "new needs a proposed note";
			const known = new Set([...ctx.transcripts.values()].map((t) => t.project));
			for (const path of candidate.basis ?? []) for (const p of (await ctx.snapshot.read(path))?.note?.projects ?? []) known.add(p);
			const unknown = note.kind === "project" ? note.projects?.find((p) => !known.has(p)) : undefined;
			if (unknown) return `project ${unknown} is not the project of any dreamed session or basis note`;
			const path = inMemory(candidate.target ? notePathBeside(note, candidate.target) : notePath(note, slug), isPrivate);
			if (!validNotePath(path)) return `${path} is not a note path under notes/`;
			if (await ctx.snapshot.read(path)) return `${path} already exists; propose support, revise or merge instead`;
			candidate.target = path;
			note.seen = evidenceSeen;
			return undefined;
		}
		case "support":
		case "retire":
		case "revise": {
			const target = await ctx.snapshot.read(candidate.target!);
			if (!target) return `target ${candidate.target} does not exist`;
			candidate.targetSha256 = sha256(target.text);
			if (candidate.action === "revise" && note) {
				// A revise may move the note to another kind; it must not land on a note that exists.
				const moved = notePathBeside(note, candidate.target!);
				if (moved !== candidate.target && (await ctx.snapshot.read(moved))) return `${moved} already exists; propose a merge instead`;
				note.seen = mergeSeen(target.note?.seen ?? [], evidenceSeen);
			}
			return undefined;
		}
		case "merge": {
			if (!note) return "merge needs the merged note";
			const sources: MergeSource[] = [];
			const seen: string[][] = [];
			for (const source of candidate.sources ?? []) {
				const found = await ctx.snapshot.read(source.path);
				if (!found) return `source ${source.path} does not exist`;
				sources.push({ path: source.path, sha256: sha256(found.text) });
				seen.push(found.note?.seen ?? []);
			}
			const target = candidate.target!;
			if (!sources.some((s) => s.path === target) && (await ctx.snapshot.read(target))) return `${target} already exists and is not one of the sources`;
			if (notePathBeside(note, target) !== target) return `the merged note's kind does not match ${target}`;
			candidate.sources = sources;
			note.seen = mergeSeen(...seen, evidenceSeen);
			return undefined;
		}
		case "idea":
			return candidate.idea ? undefined : "idea needs the proposed change";
		case "idea-revise":
		case "idea-close":
			return resolveIdeaFile(candidate, ctx);
	}
}

/** Validates the worker's output and files the valid candidates in this host's candidates folder. */
export async function fileCandidates(plan: DreamPlan, config: DreamConfig, now: Date): Promise<FilingResult> {
	const names = (await readdir(plan.outDir).catch(() => [] as string[])).filter((n) => n.endsWith(".md")).sort();
	const snapshot = await loadSnapshot(plan.dir);
	const transcripts = plan.entries.map((e) => e.transcript);
	const memories = memoriesOf(config);
	const ctx: ValidationContext = {
		config,
		memories,
		transcripts: new Map(transcripts.map((t) => [t.sessionId, t])),
		snapshot,
		verbatim: new VerbatimCheck(transcripts, snapshot.texts),
		today: localDate(now),
	};
	// A candidate too broken to tell is private when the run read any private session.
	const runIsPrivate = transcripts.some((t) => t.private);
	const result: FilingResult = { filed: [], dropped: [], seenAgain: [] };
	const record = (isPrivate: boolean, event: { outcome: "dropped" | "seen-again"; kind: string; action?: string; subject: string; reason?: string }) =>
		appendOutcome(rootFor(memories, isPrivate), config.host, { date: ctx.today, source: "filing", ...event });
	const drop = async (name: string, reason: string, raw?: string) => {
		result.dropped.push({ file: name, reason });
		const parsed = raw === undefined ? undefined : parseCandidate(raw);
		const known = parsed?.ok ? { kind: candidateKind(parsed.candidate), action: parsed.candidate.action } : { kind: "unknown" };
		const isPrivate = parsed?.ok ? isPrivateCandidate(parsed.candidate, ctx.transcripts) : runIsPrivate;
		await record(isPrivate, { outcome: "dropped", ...known, subject: slugify(stripDatePrefix(name)), reason });
	};
	for (const name of names) {
		const slug = slugify(stripDatePrefix(name));
		const raw = await readFile(join(plan.outDir, name), "utf8").catch((error: Error) => error);
		if (result.filed.length >= config.maxCandidatesPerDream) {
			await drop(name, `over the limit of ${config.maxCandidatesPerDream} candidates per dream`, raw instanceof Error ? undefined : raw);
			continue;
		}
		const valid = raw instanceof Error ? `could not be read: ${raw.message}` : await validate(raw, slug, ctx);
		if (typeof valid === "string") {
			await drop(name, valid, raw instanceof Error ? undefined : raw);
			continue;
		}
		const { candidate: outcome, isPrivate } = valid;
		outcome.created = now.toISOString();
		const text = serializeCandidate(outcome);
		const check = parseCandidate(text);
		if (!check.ok) {
			await drop(name, `invalid after filling in known fields: ${check.error}`, text);
			continue;
		}
		try {
			if (outcome.action === "support" && (await applySupport(memories, outcome, ctx.today))) {
				result.seenAgain.push(outcome.target!);
				await record(isPrivate, { outcome: "seen-again", kind: candidateKind(outcome), action: "support", subject: outcome.target! });
				continue;
			}
			const filed = await writeUnique(join(rootFor(memories, isPrivate), "candidates", config.host), `${ctx.today}-${slug}`, text);
			result.filed.push(inMemory(`candidates/${config.host}/${filed}`, isPrivate));
		} catch (error) {
			throw new FilingError((error as Error).message, result);
		}
	}
	return result;
}
