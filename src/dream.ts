import { existsSync, realpathSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type DreamConfig, rulesFile } from "./config.ts";
import { type NoteText, readNoteFile, writeAtomic, writeUnique } from "./files.ts";
import {
	type Candidate,
	type Evidence,
	type MergeSource,
	inMemory,
	isPrivatePath,
	notePath,
	notePathBeside,
	parseCandidate,
	parseIdeaFile,
	seenLine,
	serializeCandidate,
	sha256,
	slugify,
	stripDatePrefix,
	mergeSeen,
	serializeNote,
	validIdeaPath,
	validNotePath,
} from "./format.ts";
import { type Memories, memoriesOf, memoryFile } from "./memory.ts";
import { appendOutcome, candidateKind, readOutcomes, renderOutcomes } from "./outcomes.ts";
import { type ContextFile, digestPrompt, digestTask, tidyPrompt, tidyTask, type TranscriptRef, workerPrompt, workerTask } from "./prompt.ts";
import type { SessionFile } from "./sessions.ts";
import { createRunFolder, findSecret, prepareTranscript, type Transcript } from "./transcripts.ts";
import { spawnPi, type Worker, type WorkerOptions, type WorkerResult } from "./worker.ts";

const GUARD = fileURLToPath(new URL("./guard.ts", import.meta.url));
export const VERBATIM_WORDS = 12;
const MAX_CANDIDATE_BYTES = 64 * 1024;
/** Run folder content that holds session text or copies of the shared memory; deleted once a run ends. */
const RUN_SCRATCH = ["transcripts", "notes", "candidates", "rejected", "ideas", "private", "context", "digests", "coverage.jsonl"];
/** Memory folders the worker gets a copy of. */
const MEMORY_COPIES = ["notes", "candidates", "rejected", "ideas"];
/** A transcript counts as read in full when the worker saw at least this share of its lines. */
const FULL_READ = 0.95;
/** How many recent outcome events the worker's summary covers. */
const OUTCOME_WINDOW = 200;

export interface DreamEntry {
	session: SessionFile;
	transcript: Transcript;
}

/** One digest worker's share of the transcripts. */
export interface DigestBatch {
	index: number;
	sessionIds: string[];
	prompt: string;
	log: string;
}

export interface DreamPlan {
	id: string;
	dir: string;
	outDir: string;
	digestDir: string;
	entries: DreamEntry[];
	batches: DigestBatch[];
	waiting: number;
	bytes: number;
}

/** Splits transcripts into batches of about `limit` bytes, keeping their order; one larger transcript gets a batch of its own. */
export function batchEntries<T>(items: readonly T[], size: (item: T) => number, limit: number): T[][] {
	const batches: T[][] = [];
	let current: T[] = [];
	let bytes = 0;
	for (const item of items) {
		const n = size(item);
		if (current.length > 0 && bytes + n > limit) {
			batches.push(current);
			current = [];
			bytes = 0;
		}
		current.push(item);
		bytes += n;
	}
	if (current.length > 0) batches.push(current);
	return batches;
}

export function localDate(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Copies only regular `.md` files and plain folders; symlinks in the synced memory are skipped. */
async function copyNotes(from: string, to: string): Promise<void> {
	await mkdir(to, { recursive: true });
	for (const entry of await readdir(from, { withFileTypes: true }).catch(() => [])) {
		if (entry.isDirectory()) await copyNotes(join(from, entry.name), join(to, entry.name));
		else if (entry.isFile() && entry.name.endsWith(".md")) await copyFile(join(from, entry.name), join(to, entry.name));
	}
}

/** The memory snapshot a worker reads: the shared memory at the top of the run folder, the private one under private/. */
async function copyMemory(config: DreamConfig, runDir: string): Promise<void> {
	for (const dir of MEMORY_COPIES) await copyNotes(join(config.memoryRoot, dir), join(runDir, dir));
	const own = memoriesOf(config).private;
	if (own) for (const dir of MEMORY_COPIES) await copyNotes(join(own, dir), join(runDir, "private", dir));
}

/** Creates the run folder: transcripts within the limits, a snapshot of both memories, the prompt and the output folder. */
export async function prepareDream(config: DreamConfig, eligible: SessionFile[], now: Date, extra: { tooling?: string } = {}): Promise<DreamPlan> {
	const run = await createRunFolder(config, now);
	try {
		const entries: DreamEntry[] = [];
		let bytes = 0;
		for (const session of eligible.slice(0, config.maxSessionsPerDream)) {
			const transcript = await prepareTranscript(session.path, { cap: config.toolResultCap, home: config.home, paths: config });
			const size = Buffer.byteLength(transcript.text);
			if (entries.length > 0 && bytes + size > config.maxDreamBytes) break;
			entries.push({ session, transcript });
			bytes += size;
		}
		await mkdir(join(run.dir, "transcripts"));
		for (const { transcript: t } of entries) await writeFile(join(run.dir, "transcripts", `${t.sessionId}.md`), t.text, { mode: 0o600 });
		await copyMemory(config, run.dir);
		const context = await writeContext(run.dir, config, extra.tooling);
		const outDir = join(run.dir, "out");
		const digestDir = join(run.dir, "digests");
		await mkdir(outDir);
		await mkdir(digestDir);
		const ref = ({ transcript: t }: DreamEntry): TranscriptRef => ({
			file: `transcripts/${t.sessionId}.md`,
			sessionId: t.sessionId,
			date: t.date,
			...(t.project ? { project: t.project } : {}),
			...(t.private ? { private: true } : {}),
		});
		const batches: DigestBatch[] = [];
		for (const [index, batch] of batchEntries(entries, (e) => Buffer.byteLength(e.transcript.text), config.digestBatchBytes).entries()) {
			const prompt = join(run.dir, `digest-${index + 1}.md`);
			await writeFile(prompt, digestPrompt({ runDir: run.dir, outDir: digestDir, verbatimWords: VERBATIM_WORDS, transcripts: batch.map(ref) }));
			batches.push({ index: index + 1, sessionIds: batch.map((e) => e.transcript.sessionId), prompt, log: join(run.dir, `digest-${index + 1}.log`) });
		}
		const prompt = workerPrompt({
			runDir: run.dir,
			outDir,
			host: config.host,
			today: localDate(now),
			verbatimWords: VERBATIM_WORDS,
			transcripts: entries.map(ref),
			context,
			privateMemory: memoriesOf(config).private !== undefined,
		});
		await writeFile(join(run.dir, "prompt.md"), prompt);
		const plan: DreamPlan = { id: run.id, dir: run.dir, outDir, digestDir, entries, batches, waiting: eligible.length - entries.length, bytes };
		await writeRunManifest(plan, { status: "prepared", created: now.toISOString(), host: config.host });
		return plan;
	} catch (error) {
		await rm(run.dir, { recursive: true, force: true });
		throw error;
	}
}

/** context/ in the run folder: the user's standing rules, their tooling and the recent outcomes, each when there is one. */
async function writeContext(runDir: string, config: DreamConfig, tooling: string | undefined): Promise<ContextFile[]> {
	const context: ContextFile[] = [];
	await mkdir(join(runDir, "context"));
	const rules = rulesFile(config.agentDir);
	if (rules) {
		await copyFile(rules, join(runDir, "context", "AGENTS.md"));
		context.push({ file: "context/AGENTS.md", about: "the user's standing rules, loaded in every session" });
	}
	if (tooling) {
		await writeFile(join(runDir, "context", "tooling.md"), tooling);
		context.push({ file: "context/tooling.md", about: "the user's skills, prompt templates and extensions, and who owns each" });
	}
	const own = memoriesOf(config).private;
	const events = [...(await readOutcomes(config.memoryRoot)), ...(own ? await readOutcomes(own) : [])];
	// Stable, so events of one day keep the order each log wrote them in.
	const outcomes = renderOutcomes(events.sort((a, b) => a.date.localeCompare(b.date)), OUTCOME_WINDOW);
	if (outcomes) {
		await writeFile(join(runDir, "context", "outcomes.md"), outcomes);
		context.push({ file: "context/outcomes.md", about: "how past proposals fared: what the user rejected and why, what they edited, what filing dropped" });
	}
	return context;
}

/** How much a tidy run reads: active notes and open ideas in its snapshot. */
export interface TidyScope {
	notes: number;
	ideas: number;
}

async function countFiles(dir: string, keep: (text: string) => boolean): Promise<number> {
	let count = 0;
	for (const entry of await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => [])) {
		if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
		if (keep(await readFile(join(entry.parentPath, entry.name), "utf8"))) count++;
	}
	return count;
}

/**
 * A tidy run folder: the memory snapshot, the same context a dream gets, and the tidy prompt. It has
 * no transcripts, so filing checks every proposal against the snapshot alone.
 */
export async function prepareTidy(config: DreamConfig, now: Date, extra: { tooling?: string } = {}): Promise<{ plan: DreamPlan; scope: TidyScope }> {
	const run = await createRunFolder(config, now);
	try {
		await copyMemory(config, run.dir);
		const context = await writeContext(run.dir, config, extra.tooling);
		const outDir = join(run.dir, "out");
		await mkdir(outDir);
		const privateMemory = memoriesOf(config).private !== undefined;
		await writeFile(join(run.dir, "prompt.md"), tidyPrompt({ runDir: run.dir, outDir, today: localDate(now), context, maxCandidates: config.maxCandidatesPerDream, privateMemory }));
		const plan: DreamPlan = { id: run.id, dir: run.dir, outDir, digestDir: join(run.dir, "digests"), entries: [], batches: [], waiting: 0, bytes: 0 };
		const scope = {
			notes: await countFiles(join(run.dir, "notes"), (text) => !/^status: retired$/m.test(text)),
			ideas: await countFiles(join(run.dir, "ideas"), (text) => parseIdeaFile(text).ok && /^status: open$/m.test(text)),
		};
		await writeRunManifest(plan, { kind: "tidy", status: "prepared", created: now.toISOString(), host: config.host, scope });
		return { plan, scope };
	} catch (error) {
		await rm(run.dir, { recursive: true, force: true });
		throw error;
	}
}

export async function writeRunManifest(plan: DreamPlan, fields: Record<string, unknown>): Promise<void> {
	const file = join(plan.dir, "run.json");
	const previous = existsSync(file) ? (JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>) : {};
	const sessions = plan.entries.map(({ session, transcript }) => ({ sessionId: transcript.sessionId, file: session.path, date: transcript.date }));
	await writeFile(file, `${JSON.stringify({ ...previous, id: plan.id, sessions, bytes: plan.bytes, ...fields }, null, 2)}\n`);
}

export async function discardRun(plan: DreamPlan): Promise<void> {
	await rm(plan.dir, { recursive: true, force: true });
}

/**
 * Deletes the transcripts and memory copies of a finished run; run.json, prompt.md, out/ and worker.log stay,
 * and so does tooling.md, moved out of context/, to check the owner labels the worker saw.
 */
export async function scrubRun(plan: DreamPlan, options: { keepDigests?: boolean } = {}): Promise<void> {
	await rename(join(plan.dir, "context", "tooling.md"), join(plan.dir, "tooling.md")).catch(() => undefined);
	for (const dir of RUN_SCRATCH) {
		if (options.keepDigests && dir === "digests") continue;
		await rm(join(plan.dir, dir), { recursive: true, force: true });
	}
}

/** Keeps the newest `keep` run folders, so the run about to start makes `keep + 1`; run IDs start with a UTC timestamp, so names sort by age. */
export async function pruneRuns(dreamDir: string, keep: number): Promise<void> {
	const runs = join(dreamDir, "runs");
	const names = (await readdir(runs).catch(() => [] as string[])).sort();
	for (const name of names.slice(0, Math.max(0, names.length - keep))) await rm(join(runs, name), { recursive: true, force: true });
}

/** One worker process: its prompt, task, the only folder it may write, and where its output goes. */
interface WorkerSpec {
	runDir: string;
	prompt: string;
	task: string;
	outDir: string;
	log: string;
	phase: "digest" | "synthesis";
}

/** A dream worker reads only its run folder and writes only its output folder; the guard holds it to that. */
function spawnWorker(spec: WorkerSpec, options: WorkerOptions): Worker {
	const env = {
		PI_DREAM_WORKER: "1",
		PI_DREAM_PHASE: spec.phase,
		PI_DREAM_RUN: spec.runDir,
		PI_DREAM_OUT: spec.outDir,
		PI_DREAM_COVERAGE: join(spec.runDir, "coverage.jsonl"),
	};
	return spawnPi({ cwd: spec.runDir, tools: "read,grep,find,ls,write", guard: GUARD, prompt: spec.prompt, task: spec.task, log: spec.log, env }, options);
}

export interface DreamResult extends WorkerResult {
	/** The phase the result comes from: the synthesis, or the digests when the dream stopped there. */
	phase: "digest" | "synthesis";
	/** Sessions with a digest; only these count as dreamed. */
	digested: string[];
	/** Digest workers that failed; their sessions stay new unless another digest covers them. */
	failedBatches: number;
}

export interface DreamWorker {
	done: Promise<DreamResult>;
	cancel(): void;
}

/** Sessions whose digest file exists and is not empty. */
async function digestedSessions(plan: DreamPlan): Promise<string[]> {
	const done: string[] = [];
	for (const { transcript: t } of plan.entries) {
		const text = await readFile(join(plan.digestDir, `${t.sessionId}.md`), "utf8").catch(() => "");
		if (text.trim()) done.push(t.sessionId);
	}
	return done;
}

/** Runs the digest workers, at most `concurrency` at once, then the synthesis worker over their digests. */
export function runDream(plan: DreamPlan, options: WorkerOptions & { concurrency: number }): DreamWorker {
	const live = new Set<Worker>();
	let cancelled = false;
	const cancel = () => {
		cancelled = true;
		for (const worker of live) worker.cancel();
	};
	const track = async (worker: Worker): Promise<WorkerResult> => {
		live.add(worker);
		try {
			return await worker.done;
		} finally {
			live.delete(worker);
		}
	};
	const done = (async (): Promise<DreamResult> => {
		const results: WorkerResult[] = [];
		const queue = [...plan.batches];
		const lane = async (): Promise<void> => {
			for (let batch = queue.shift(); batch && !cancelled; batch = queue.shift()) {
				const spec: WorkerSpec = { runDir: plan.dir, prompt: batch.prompt, task: digestTask(plan.digestDir), outDir: plan.digestDir, log: batch.log, phase: "digest" };
				results.push(await track(spawnWorker(spec, options)));
			}
		};
		await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency, plan.batches.length)) }, lane));
		const failed = results.filter((r) => r.code !== 0 || r.error);
		const digested = await digestedSessions(plan);
		const stopped = results.find((r) => r.cancelled);
		if (cancelled || stopped) {
			const base = stopped ?? { code: null, signal: null, cancelled: true, timedOut: false, log: plan.batches[0]?.log ?? "" };
			return { ...base, cancelled: true, phase: "digest", digested, failedBatches: failed.length };
		}
		if (digested.length === 0) {
			const base = failed[0] ?? { code: 1, signal: null, cancelled: false, timedOut: false, log: plan.batches[0]?.log ?? "" };
			const error = base.error ?? (failed.length > 0 ? undefined : "no digest was written");
			return { ...base, code: base.code === 0 ? 1 : base.code, ...(error ? { error } : {}), phase: "digest", digested, failedBatches: failed.length };
		}
		const spec: WorkerSpec = { runDir: plan.dir, prompt: join(plan.dir, "prompt.md"), task: workerTask(plan.outDir), outDir: plan.outDir, log: join(plan.dir, "worker.log"), phase: "synthesis" };
		const result = await track(spawnWorker(spec, options));
		return { ...result, cancelled: result.cancelled || cancelled, phase: "synthesis", digested, failedBatches: failed.length };
	})();
	return { done, cancel };
}

/** One worker over the memory snapshot; its proposals go through the same filing as a dream's. */
export function runTidy(plan: DreamPlan, options: WorkerOptions): DreamWorker {
	const spec: WorkerSpec = { runDir: plan.dir, prompt: join(plan.dir, "prompt.md"), task: tidyTask(plan.outDir), outDir: plan.outDir, log: join(plan.dir, "worker.log"), phase: "synthesis" };
	const worker = spawnWorker(spec, options);
	return { done: worker.done.then((result) => ({ ...result, phase: "synthesis" as const, digested: [], failedBatches: 0 })), cancel: worker.cancel };
}

export interface Coverage {
	/** Transcripts the workers read at least {@link FULL_READ} of. */
	full: number;
	/** Transcripts the workers opened at all. */
	opened: number;
	total: number;
	/** Share of all transcript lines the workers saw. */
	lines: number;
}

/** Reads the guard's log of read calls; undefined when the workers left none (a worker without the guard). */
export async function readCoverage(plan: DreamPlan): Promise<Coverage | undefined> {
	const raw = await readFile(join(plan.dir, "coverage.jsonl"), "utf8").catch(() => undefined);
	if (raw === undefined) return undefined;
	const root = realpathSync(plan.dir);
	const seen = new Map<string, Set<number>>();
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const { path, start, lines } = JSON.parse(line) as { path: string; start: number; lines: number };
			const set = seen.get(path) ?? new Set<number>();
			for (let n = start; n < start + lines; n++) set.add(n);
			seen.set(path, set);
		} catch {
			// A torn line from a killed worker.
		}
	}
	let full = 0;
	let opened = 0;
	let read = 0;
	let total = 0;
	for (const { transcript: t } of plan.entries) {
		const count = t.text.split("\n").length;
		const lines = seen.get(join(root, "transcripts", `${t.sessionId}.md`));
		const got = lines ? [...lines].filter((n) => n >= 1 && n <= count).length : 0;
		total += count;
		read += got;
		if (lines) opened++;
		if (got >= FULL_READ * count) full++;
	}
	return { full, opened, total: plan.entries.length, lines: total > 0 ? read / total : 0 };
}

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

function words(text: string): string[] {
	return text.toLowerCase().match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu) ?? [];
}

/** 53-bit string hash (cyrb53); collisions are negligible at transcript sizes. */
function hash(text: string): number {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 2654435761);
		h2 = Math.imul(h2 ^ c, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

function gramList(text: string): string[] {
	const list = words(text);
	const grams: string[] = [];
	for (let i = 0; i + VERBATIM_WORDS <= list.length; i++) grams.push(list.slice(i, i + VERBATIM_WORDS).join(" "));
	return grams;
}

/** Finds a run of VERBATIM_WORDS words shared with a transcript, unless the run is already in an approved note. */
class VerbatimCheck {
	private readonly transcriptGrams: Set<number>;
	private readonly noteGrams: Set<number>;

	constructor(transcripts: Transcript[], noteTexts: string[]) {
		this.transcriptGrams = new Set(transcripts.flatMap((t) => gramList(t.text).map(hash)));
		this.noteGrams = new Set(gramList(noteTexts.join("\n")).map(hash));
	}

	find(text: string): string | undefined {
		return gramList(text).find((gram) => {
			const h = hash(gram);
			return this.transcriptGrams.has(h) && !this.noteGrams.has(h);
		});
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

	const evidence: Evidence[] = [];
	for (const e of candidate.evidence) {
		const transcript = ctx.transcripts.get(e.session);
		if (!transcript) return `evidence cites unknown session ${e.session}`;
		if (!transcript.entryIds.has(e.entry)) return `evidence cites unknown entry ${e.entry} in session ${e.session}`;
		evidence.push({ ...e, host: ctx.config.host, date: transcript.date });
	}
	candidate.evidence = evidence.filter((e, i) => evidence.findIndex((o) => o.session === e.session && o.entry === e.entry) === i);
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
	// Where a candidate goes and is logged; one too broken to tell is private when the run read any private session.
	const rootFor = (isPrivate: boolean) => (isPrivate && memories.private ? memories.private : memories.shared);
	const runIsPrivate = transcripts.some((t) => t.private);
	const result: FilingResult = { filed: [], dropped: [], seenAgain: [] };
	const record = (isPrivate: boolean, event: { outcome: "dropped" | "seen-again"; kind: string; action?: string; subject: string; reason?: string }) =>
		appendOutcome(rootFor(isPrivate), config.host, { date: ctx.today, source: "filing", ...event });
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
			const filed = await writeUnique(join(rootFor(isPrivate), "candidates", config.host), `${ctx.today}-${slug}`, text);
			result.filed.push(inMemory(`candidates/${config.host}/${filed}`, isPrivate));
		} catch (error) {
			throw new FilingError((error as Error).message, result);
		}
	}
	return result;
}
