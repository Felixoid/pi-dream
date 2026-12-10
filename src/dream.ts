import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, existsSync, realpathSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DreamConfig } from "./config.ts";
import { type NoteText, readNoteFile, writeAtomic, writeUnique } from "./files.ts";
import {
	type Candidate,
	type Evidence,
	type MergeSource,
	notePath,
	parseCandidate,
	seenLine,
	serializeCandidate,
	sha256,
	slugify,
	stripDatePrefix,
	mergeSeen,
	serializeNote,
	validNotePath,
} from "./format.ts";
import { appendOutcome, candidateKind, readOutcomes, renderOutcomes } from "./outcomes.ts";
import { type ContextFile, digestPrompt, digestTask, type TranscriptRef, workerPrompt, workerTask } from "./prompt.ts";
import type { SessionFile } from "./sessions.ts";
import { createRunFolder, findSecret, prepareTranscript, type Transcript } from "./transcripts.ts";
import { extensionArgs, workerCommand } from "./worker-models.ts";

const GUARD = fileURLToPath(new URL("./guard.ts", import.meta.url));
export const VERBATIM_WORDS = 12;
const MAX_CANDIDATE_BYTES = 64 * 1024;
/** How long a worker gets between SIGTERM and SIGKILL. */
const KILL_GRACE_MS = 5000;
/** Run folder content that holds session text or copies of the shared memory; deleted once a run ends. */
const RUN_SCRATCH = ["transcripts", "notes", "candidates", "rejected", "ideas", "context", "digests", "coverage.jsonl"];
/** Memory folders the worker gets a copy of. */
const MEMORY_COPIES = ["notes", "candidates", "rejected", "ideas"];
/** The user's standing rules in pi's agent dir, in the order pi looks for them. */
const CONTEXT_FILES = ["AGENTS.md", "CLAUDE.md"];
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

/** Creates the run folder: transcripts within the limits, a snapshot of the shared memory, the prompt and the output folder. */
export async function prepareDream(config: DreamConfig, eligible: SessionFile[], now: Date, extra: { tooling?: string } = {}): Promise<DreamPlan> {
	const run = await createRunFolder(config, now);
	try {
		const entries: DreamEntry[] = [];
		let bytes = 0;
		for (const session of eligible.slice(0, config.maxSessionsPerDream)) {
			const transcript = await prepareTranscript(session.path, { cap: config.toolResultCap, home: config.home });
			const size = Buffer.byteLength(transcript.text);
			if (entries.length > 0 && bytes + size > config.maxDreamBytes) break;
			entries.push({ session, transcript });
			bytes += size;
		}
		await mkdir(join(run.dir, "transcripts"));
		for (const { transcript: t } of entries) await writeFile(join(run.dir, "transcripts", `${t.sessionId}.md`), t.text, { mode: 0o600 });
		for (const dir of MEMORY_COPIES) await copyNotes(join(config.memoryRoot, dir), join(run.dir, dir));
		const context: ContextFile[] = [];
		await mkdir(join(run.dir, "context"));
		const rules = CONTEXT_FILES.map((name) => join(config.agentDir, name)).find((path) => existsSync(path));
		if (rules) {
			await copyFile(rules, join(run.dir, "context", "AGENTS.md"));
			context.push({ file: "context/AGENTS.md", about: "the user's standing rules, loaded in every session" });
		}
		if (extra.tooling) {
			await writeFile(join(run.dir, "context", "tooling.md"), extra.tooling);
			context.push({ file: "context/tooling.md", about: "the user's skills, prompt templates and extensions, and who owns each" });
		}
		const outcomes = renderOutcomes(await readOutcomes(config.memoryRoot), OUTCOME_WINDOW);
		if (outcomes) {
			await writeFile(join(run.dir, "context", "outcomes.md"), outcomes);
			context.push({ file: "context/outcomes.md", about: "how past proposals fared: what the user rejected and why, what they edited, what filing dropped" });
		}
		const outDir = join(run.dir, "out");
		const digestDir = join(run.dir, "digests");
		await mkdir(outDir);
		await mkdir(digestDir);
		const ref = ({ transcript: t }: DreamEntry): TranscriptRef => ({
			file: `transcripts/${t.sessionId}.md`,
			sessionId: t.sessionId,
			date: t.date,
			...(t.project ? { project: t.project } : {}),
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

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** One dream per host at a time, across pi processes; a lock left by a dead process is taken over. Returns a release function, or the holder's pid. */
export async function acquireDreamLock(dreamDir: string): Promise<(() => Promise<void>) | number> {
	const file = join(dreamDir, "dream.lock");
	await mkdir(dreamDir, { recursive: true });
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			await writeFile(file, `${process.pid}\n`, { flag: "wx" });
			return async () => {
				const holder = Number((await readFile(file, "utf8").catch(() => "")).trim());
				if (holder === process.pid) await rm(file, { force: true });
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const holder = Number((await readFile(file, "utf8").catch(() => "")).trim());
			if (holder && processAlive(holder)) return holder;
			await rm(file, { force: true });
		}
	}
	throw new Error(`could not take ${file}`);
}

export interface WorkerResult {
	code: number | null;
	signal: NodeJS.Signals | null;
	cancelled: boolean;
	timedOut: boolean;
	error?: string;
	log: string;
}

export interface Worker {
	done: Promise<WorkerResult>;
	cancel(): void;
}

export interface WorkerOptions {
	/** Loaded with `-e` before the guard. */
	extensions: readonly string[];
	model?: string;
	thinking?: string;
	env: Record<string, string | undefined>;
	timeoutMs: number;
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

function spawnWorker(spec: WorkerSpec, options: WorkerOptions): Worker {
	const { command, prefix } = workerCommand(options.env);
	const args = [
		...prefix,
		"--no-session",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-context-files",
		"--tools",
		"read,grep,find,ls,write",
		...extensionArgs(options.extensions),
		"-e",
		GUARD,
		"--append-system-prompt",
		spec.prompt,
		...(options.model ? ["--model", options.model] : []),
		...(options.thinking ? ["--thinking", options.thinking] : []),
		"--print",
		spec.task,
	];
	const log = spec.log;
	const logStream = createWriteStream(log, { mode: 0o600 });
	let cancelled = false;
	let timedOut = false;
	let child: ChildProcess | undefined;
	let killTimer: NodeJS.Timeout | undefined;
	const stop = () => {
		if (!child || child.exitCode !== null || cancelled) return;
		cancelled = true;
		child.kill("SIGTERM");
		killTimer = setTimeout(() => child?.kill("SIGKILL"), KILL_GRACE_MS);
		killTimer.unref();
	};
	const timeout = setTimeout(() => {
		timedOut = true;
		stop();
	}, options.timeoutMs);
	timeout.unref();
	const done = new Promise<WorkerResult>((resolve) => {
		let spawnError: string | undefined;
		child = spawn(command, args, {
			cwd: spec.runDir,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				...options.env,
				PI_DREAM_WORKER: "1",
				PI_DREAM_PHASE: spec.phase,
				PI_DREAM_RUN: spec.runDir,
				PI_DREAM_OUT: spec.outDir,
				PI_DREAM_COVERAGE: join(spec.runDir, "coverage.jsonl"),
			},
		});
		child.stdout?.pipe(logStream, { end: false });
		child.stderr?.pipe(logStream, { end: false });
		child.on("error", (error) => {
			spawnError = error.message;
		});
		child.on("close", (code, signal) => {
			clearTimeout(timeout);
			if (killTimer) clearTimeout(killTimer);
			logStream.end(() => {
				const result: WorkerResult = { code, signal, cancelled, timedOut, log };
				if (spawnError) result.error = spawnError;
				resolve(result);
			});
		});
	});
	return { done, cancel: stop };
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
async function applySupport(memoryRoot: string, candidate: Candidate, today: string): Promise<boolean> {
	const path = join(memoryRoot, candidate.target!);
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
	return { texts, read: (path) => readNoteFile(join(runDir, path)) };
}

interface ValidationContext {
	config: DreamConfig;
	transcripts: Map<string, Transcript>;
	snapshot: Snapshot;
	verbatim: VerbatimCheck;
	today: string;
}

/** Checks one worker output and fills in what the code knows better than the model; returns the candidate or why it was dropped. */
async function validate(text: string, slug: string, ctx: ValidationContext): Promise<Candidate | string> {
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

	const targetError = await resolveTargets(candidate, slug, mergeSeen(candidate.evidence.map(seenLine)), ctx);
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
	return candidate;
}

async function resolveTargets(candidate: Candidate, slug: string, evidenceSeen: string[], ctx: ValidationContext): Promise<string | undefined> {
	const note = candidate.note;
	if (note) note.updated = ctx.today;
	switch (candidate.action) {
		case "new": {
			if (!note) return "new needs a proposed note";
			const dreamed = new Set([...ctx.transcripts.values()].map((t) => t.project));
			const unknown = note.kind === "project" ? note.projects?.find((p) => !dreamed.has(p)) : undefined;
			if (unknown) return `project ${unknown} is not the project of any dreamed session`;
			const path = notePath(note, candidate.target ? basename(candidate.target, ".md") : slug);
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
				if (notePath(note, basename(candidate.target!, ".md")) !== candidate.target) return `the revised note's kind does not match ${candidate.target}`;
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
			if (notePath(note, basename(target, ".md")) !== target) return `the merged note's kind does not match ${target}`;
			candidate.sources = sources;
			note.seen = mergeSeen(...seen, evidenceSeen);
			return undefined;
		}
		case "idea":
			return candidate.idea ? undefined : "idea needs the proposed change";
	}
}

/** Validates the worker's output and files the valid candidates in this host's candidates folder. */
export async function fileCandidates(plan: DreamPlan, config: DreamConfig, now: Date): Promise<FilingResult> {
	const names = (await readdir(plan.outDir).catch(() => [] as string[])).filter((n) => n.endsWith(".md")).sort();
	const snapshot = await loadSnapshot(plan.dir);
	const transcripts = plan.entries.map((e) => e.transcript);
	const ctx: ValidationContext = {
		config,
		transcripts: new Map(transcripts.map((t) => [t.sessionId, t])),
		snapshot,
		verbatim: new VerbatimCheck(transcripts, snapshot.texts),
		today: localDate(now),
	};
	const dir = join(config.memoryRoot, "candidates", config.host);
	const result: FilingResult = { filed: [], dropped: [], seenAgain: [] };
	const record = (event: { outcome: "dropped" | "seen-again"; kind: string; action?: string; subject: string; reason?: string }) =>
		appendOutcome(config.memoryRoot, config.host, { date: ctx.today, source: "filing", ...event });
	const drop = async (name: string, reason: string, raw?: string) => {
		result.dropped.push({ file: name, reason });
		const parsed = raw === undefined ? undefined : parseCandidate(raw);
		const known = parsed?.ok ? { kind: candidateKind(parsed.candidate), action: parsed.candidate.action } : { kind: "unknown" };
		await record({ outcome: "dropped", ...known, subject: slugify(stripDatePrefix(name)), reason });
	};
	for (const name of names) {
		if (result.filed.length >= config.maxCandidatesPerDream) {
			await drop(name, `over the limit of ${config.maxCandidatesPerDream} candidates per dream`);
			continue;
		}
		const slug = slugify(stripDatePrefix(name));
		const raw = await readFile(join(plan.outDir, name), "utf8").catch((error: Error) => error);
		const outcome = raw instanceof Error ? `could not be read: ${raw.message}` : await validate(raw, slug, ctx);
		if (typeof outcome === "string") {
			await drop(name, outcome, raw instanceof Error ? undefined : raw);
			continue;
		}
		outcome.created = now.toISOString();
		const text = serializeCandidate(outcome);
		const check = parseCandidate(text);
		if (!check.ok) {
			await drop(name, `invalid after filling in known fields: ${check.error}`, text);
			continue;
		}
		try {
			if (outcome.action === "support" && (await applySupport(config.memoryRoot, outcome, ctx.today))) {
				result.seenAgain.push(outcome.target!);
				await record({ outcome: "seen-again", kind: candidateKind(outcome), action: "support", subject: outcome.target! });
				continue;
			}
			const filed = await writeUnique(dir, `${ctx.today}-${slug}`, text);
			result.filed.push(`candidates/${config.host}/${filed}`);
		} catch (error) {
			throw new FilingError((error as Error).message, result);
		}
	}
	return result;
}
