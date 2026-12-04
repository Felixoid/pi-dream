import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DreamConfig } from "./config.ts";
import {
	type Candidate,
	type Evidence,
	type MergeSource,
	type Note,
	notePath,
	parseCandidate,
	parseNote,
	serializeCandidate,
	sha256,
	slugify,
} from "./format.ts";
import { workerPrompt, workerTask } from "./prompt.ts";
import type { SessionFile } from "./sessions.ts";
import { createRunFolder, findSecret, prepareTranscript, type Transcript } from "./transcripts.ts";

const GUARD = fileURLToPath(new URL("./guard.ts", import.meta.url));
const VERBATIM_WORDS = 12;
const MAX_CANDIDATE_BYTES = 64 * 1024;

export interface DreamPlan {
	id: string;
	dir: string;
	outDir: string;
	selected: SessionFile[];
	waiting: number;
	transcripts: Transcript[];
	bytes: number;
}

export function localDate(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Creates the run folder: transcripts within the limits, a snapshot of the shared memory, the prompt and the output folder. */
export async function prepareDream(config: DreamConfig, eligible: SessionFile[], now: Date): Promise<DreamPlan> {
	const run = await createRunFolder(config, now);
	try {
		const selected: SessionFile[] = [];
		const transcripts: Transcript[] = [];
		let bytes = 0;
		for (const session of eligible.slice(0, config.maxSessionsPerDream)) {
			const transcript = await prepareTranscript(session.path, { cap: config.toolResultCap, home: config.home });
			const size = Buffer.byteLength(transcript.text);
			if (selected.length > 0 && bytes + size > config.maxDreamBytes) break;
			selected.push(session);
			transcripts.push(transcript);
			bytes += size;
		}
		await mkdir(join(run.dir, "transcripts"));
		for (const t of transcripts) await writeFile(join(run.dir, "transcripts", `${t.sessionId}.md`), t.text, { mode: 0o600 });
		for (const dir of ["notes", "candidates", "rejected"]) {
			const source = join(config.memoryRoot, dir);
			if (existsSync(source)) await cp(source, join(run.dir, dir), { recursive: true, dereference: true });
			else await mkdir(join(run.dir, dir));
		}
		const outDir = join(run.dir, "out");
		await mkdir(outDir);
		const prompt = workerPrompt({
			runDir: run.dir,
			outDir,
			host: config.host,
			today: localDate(now),
			transcripts: transcripts.map((t) => ({ file: `transcripts/${t.sessionId}.md`, sessionId: t.sessionId, date: t.date, ...(t.project ? { project: t.project } : {}) })),
		});
		await writeFile(join(run.dir, "prompt.md"), prompt);
		const plan: DreamPlan = { id: run.id, dir: run.dir, outDir, selected, waiting: eligible.length - selected.length, transcripts, bytes };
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
	const sessions = plan.transcripts.map((t, i) => ({ sessionId: t.sessionId, file: plan.selected[i]?.path, date: t.date }));
	await writeFile(file, `${JSON.stringify({ ...previous, id: plan.id, sessions, bytes: plan.bytes, ...fields }, null, 2)}\n`);
}

export async function discardRun(plan: DreamPlan): Promise<void> {
	await rm(plan.dir, { recursive: true, force: true });
}

export interface WorkerResult {
	code: number | null;
	signal: NodeJS.Signals | null;
	cancelled: boolean;
	error?: string;
	log: string;
}

export interface Worker {
	done: Promise<WorkerResult>;
	cancel(): void;
}

export function workerCommand(env: Record<string, string | undefined>): { command: string; prefix: string[] } {
	const parts = (env.PI_DREAM_WORKER_COMMAND ?? "pi").trim().split(/\s+/);
	return { command: parts[0] ?? "pi", prefix: parts.slice(1) };
}

export function startWorker(plan: DreamPlan, options: { model?: string; env: Record<string, string | undefined> }): Worker {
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
		"-e",
		GUARD,
		"--append-system-prompt",
		join(plan.dir, "prompt.md"),
		...(options.model ? ["--model", options.model] : []),
		"--print",
		workerTask(plan.outDir),
	];
	const log = join(plan.dir, "worker.log");
	const logStream = createWriteStream(log, { mode: 0o600 });
	let cancelled = false;
	let child: ChildProcess | undefined;
	let killTimer: NodeJS.Timeout | undefined;
	const done = new Promise<WorkerResult>((resolve) => {
		let spawnError: string | undefined;
		child = spawn(command, args, {
			cwd: plan.dir,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, ...options.env, PI_DREAM_WORKER: "1", PI_DREAM_RUN: plan.dir, PI_DREAM_OUT: plan.outDir },
		});
		child.stdout?.pipe(logStream, { end: false });
		child.stderr?.pipe(logStream, { end: false });
		child.on("error", (error) => {
			spawnError = error.message;
		});
		child.on("close", (code, signal) => {
			if (killTimer) clearTimeout(killTimer);
			logStream.end(() => {
				const result: WorkerResult = { code, signal, cancelled, log };
				if (spawnError) result.error = spawnError;
				resolve(result);
			});
		});
	});
	return {
		done,
		cancel() {
			if (!child || child.exitCode !== null || cancelled) return;
			cancelled = true;
			child.kill("SIGTERM");
			killTimer = setTimeout(() => child?.kill("SIGKILL"), 5000);
			killTimer.unref();
		},
	};
}

export interface Dropped {
	file: string;
	reason: string;
}

export interface FilingResult {
	filed: string[];
	dropped: Dropped[];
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

function ngrams(list: string[], n: number): Set<string> {
	const out = new Set<string>();
	for (let i = 0; i + n <= list.length; i++) out.add(list.slice(i, i + n).join(" "));
	return out;
}

/** Finds a run of VERBATIM_WORDS words shared with a transcript, unless the run is already in an approved note. */
class VerbatimCheck {
	private readonly transcriptWords: string[][];
	private readonly noteGrams: Set<string>;

	constructor(transcripts: Transcript[], noteTexts: string[]) {
		this.transcriptWords = transcripts.map((t) => words(t.text));
		this.noteGrams = ngrams(words(noteTexts.join("\n")), VERBATIM_WORDS);
	}

	find(text: string): string | undefined {
		const grams = [...ngrams(words(text), VERBATIM_WORDS)].filter((g) => !this.noteGrams.has(g));
		if (grams.length === 0) return undefined;
		const wanted = new Set(grams);
		for (const list of this.transcriptWords) {
			for (let i = 0; i + VERBATIM_WORDS <= list.length; i++) {
				const gram = list.slice(i, i + VERBATIM_WORDS).join(" ");
				if (wanted.has(gram)) return gram;
			}
		}
		return undefined;
	}
}

interface Snapshot {
	read(path: string): Promise<{ text: string; note?: Note } | undefined>;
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
	return {
		texts,
		async read(path) {
			const file = join(runDir, path);
			if (!existsSync(file)) return undefined;
			const text = await readFile(file, "utf8");
			const parsed = parseNote(text);
			return parsed.ok ? { text, note: parsed.note } : { text };
		},
	};
}

function union(...lists: string[][]): string[] {
	return [...new Set(lists.flat())];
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
	const evidenceSeen = union(candidate.evidence.map((e) => `${e.host} ${e.date} ${e.session}`));

	const targetError = await resolveTargets(candidate, slug, evidenceSeen, ctx);
	if (targetError) return targetError;

	const prose = [candidate.rationale, ...candidate.evidence.map((e) => e.paraphrase), candidate.note?.when ?? "", candidate.note?.body ?? ""].join("\n");
	const copied = ctx.verbatim.find(prose);
	if (copied) return `copies 12 or more words from a transcript: "${copied}"`;
	if (findSecret(serializeCandidate(candidate))) return "contains something that looks like a secret";
	return candidate;
}

async function resolveTargets(candidate: Candidate, slug: string, evidenceSeen: string[], ctx: ValidationContext): Promise<string | undefined> {
	const note = candidate.note;
	if (note) note.updated = ctx.today;
	switch (candidate.action) {
		case "new": {
			if (!note) return "new needs a proposed note";
			if (note.kind === "project" && ![...ctx.transcripts.values()].some((t) => t.project === note.project)) {
				return `project ${note.project} is not the project of any dreamed session`;
			}
			const path = notePath(note, candidate.target ? basename(candidate.target, ".md") : slug);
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
				if (notePath(note, basename(candidate.target!, ".md")) !== candidate.target) return `the revised note's kind or project does not match ${candidate.target}`;
				note.seen = union(target.note?.seen ?? [], evidenceSeen);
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
			if (notePath(note, basename(target, ".md")) !== target) return `the merged note's kind or project does not match ${target}`;
			candidate.sources = sources;
			note.seen = union(...seen, evidenceSeen);
			return undefined;
		}
	}
}

function fileSlug(name: string): string {
	return slugify(basename(name, ".md").replace(/^\d{4}-\d{2}-\d{2}-/, ""));
}

async function writeUnique(dir: string, base: string, text: string): Promise<string> {
	for (let n = 1; ; n++) {
		const name = n === 1 ? `${base}.md` : `${base}-${n}.md`;
		try {
			await writeFile(join(dir, name), text, { flag: "wx" });
			return name;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}

/** Validates the worker's output and files the valid candidates in this host's candidates folder. */
export async function fileCandidates(plan: DreamPlan, config: DreamConfig, now: Date): Promise<FilingResult> {
	const names = (await readdir(plan.outDir).catch(() => [] as string[])).filter((n) => n.endsWith(".md")).sort();
	const snapshot = await loadSnapshot(plan.dir);
	const ctx: ValidationContext = {
		config,
		transcripts: new Map(plan.transcripts.map((t) => [t.sessionId, t])),
		snapshot,
		verbatim: new VerbatimCheck(plan.transcripts, snapshot.texts),
		today: localDate(now),
	};
	const dir = join(config.memoryRoot, "candidates", config.host);
	await mkdir(dir, { recursive: true });
	const result: FilingResult = { filed: [], dropped: [] };
	for (const name of names) {
		const slug = fileSlug(name);
		const raw = await readFile(join(plan.outDir, name), "utf8").catch((error: Error) => error);
		const outcome = raw instanceof Error ? `could not be read: ${raw.message}` : await validate(raw, slug, ctx);
		if (typeof outcome === "string") {
			result.dropped.push({ file: name, reason: outcome });
			continue;
		}
		outcome.created = now.toISOString();
		const text = serializeCandidate(outcome);
		const check = parseCandidate(text);
		if (!check.ok) {
			result.dropped.push({ file: name, reason: `invalid after filling in known fields: ${check.error}` });
			continue;
		}
		try {
			const filed = await writeUnique(dir, `${ctx.today}-${slug}`, text);
			result.filed.push(`candidates/${config.host}/${filed}`);
		} catch (error) {
			throw new FilingError((error as Error).message, result);
		}
	}
	return result;
}
