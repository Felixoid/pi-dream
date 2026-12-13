import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type DreamConfig, rulesFile } from "../core/config.ts";
import { parseIdeaFile } from "../core/idea-file.ts";
import { inMemory, memoriesOf, privacyOrder, rootFor } from "../core/memory.ts";
import { type OutcomeEvent, readOutcomes, renderOutcomes } from "../core/outcomes.ts";
import type { ContextFile, TranscriptRef } from "./prompts/common.ts";
import { digestPrompt } from "./prompts/digest.ts";
import { workerPrompt } from "./prompts/synthesis.ts";
import { tidyPrompt } from "./prompts/tidy.ts";
import type { SessionFile } from "./sessions.ts";
import { localDate } from "../core/text.ts";
import { createRunFolder, prepareTranscript, type Transcript } from "./transcripts.ts";
import { VERBATIM_WORDS } from "./verbatim.ts";

/** Run folder content that holds session text or copies of the shared memory; deleted once a run ends. */
const RUN_SCRATCH = ["transcripts", "notes", "candidates", "rejected", "ideas", "private", "context", "digests", "coverage.jsonl"];

/** Memory folders the worker gets a copy of. */
const MEMORY_COPIES = ["notes", "candidates", "rejected", "ideas"];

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
	const memories = memoriesOf(config);
	for (const isPrivate of privacyOrder(memories)) {
		for (const dir of MEMORY_COPIES) await copyNotes(join(rootFor(memories, isPrivate), dir), join(runDir, inMemory(dir, isPrivate)));
	}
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
	const memories = memoriesOf(config);
	const events: OutcomeEvent[] = [];
	for (const isPrivate of privacyOrder(memories)) events.push(...(await readOutcomes(rootFor(memories, isPrivate))));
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
