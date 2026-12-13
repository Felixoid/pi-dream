import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DreamConfig } from "../core/config.ts";
import { acquireDreamLock, handOver } from "../core/lock.ts";
import { isPrivatePath, memoriesOf, rootFor } from "../core/memory.ts";
import { recordSkippedFriction } from "../core/outcomes.ts";
import { count, localDate } from "../core/text.ts";
import type { WorkerOptions } from "../core/worker.ts";
import { type Chosen, choose, modelAvailable, sessionModel, UNAVAILABLE_HINT } from "../core/worker-models.ts";
import type { Job, JobSlot } from "../jobs.ts";
import { type Coverage, readCoverage } from "./coverage.ts";
import { FilingError, fileCandidates } from "./filing.ts";
import { discardRun, type DreamPlan, prepareDream, prepareTidy, pruneRuns, scrubRun, writeRunManifest } from "./run-folder.ts";
import { eligibleSessions, loadState, markDreamed } from "./sessions.ts";
import { type DreamResult, type DreamWorker, runDream, runTidy } from "./workers.ts";

export interface DreamArgs {
	subcommand?: "cancel" | "config" | "tidy";
	model?: string;
	thinking?: string;
	keepDigests?: boolean;
	/** The user's tooling as the worker sees it; filled by the command handler, which has the pi API. */
	tooling?: string;
	/** The first word the parser could not read; a typo must not start a dream with defaults. */
	unknown?: string;
}

export function parseDreamArgs(args: string): DreamArgs {
	const words = args.trim().split(/\s+/).filter(Boolean);
	if (words[0] === "cancel" || words[0] === "config" || words[0] === "settings") {
		if (words.length > 1) return { unknown: words[1] };
		return { subcommand: words[0] === "cancel" ? "cancel" : "config" };
	}
	const parsed: DreamArgs = {};
	// A tidy reads no transcripts, so it has no digests to keep.
	const tidy = words[0] === "tidy";
	if (tidy) parsed.subcommand = "tidy";
	for (let i = tidy ? 1 : 0; i < words.length; i++) {
		const word = words[i];
		const value = words[i + 1];
		if (word === "--keep-digests" && !tidy) {
			parsed.keepDigests = true;
		} else if (word === "--model" && value) {
			parsed.model = value;
			i++;
		} else if (word === "--thinking" && value) {
			parsed.thinking = value;
			i++;
		} else {
			return { unknown: word };
		}
	}
	return parsed;
}

/** What a dream or tidy needs from the session that starts it. */
export interface DreamCommandDeps {
	config: DreamConfig;
	env: Record<string, string | undefined>;
	now: () => Date;
	tell: (message: string, level?: "info" | "warning" | "error") => void;
	/** The dream or tidy running in this session; one at a time. */
	slot: JobSlot<Job>;
}

/** A run folder ready to start, with the dialog that asks the user first. */
interface Prepared {
	plan: DreamPlan;
	title: string;
	preview: string;
}

/** What differs between a dream and a tidy; everything else in starting one is shared. */
interface RunKind {
	name: "dream" | "tidy";
	/** The status line while it runs. */
	status: string;
	/** The run folder and the dialog, or undefined after telling the user why there is nothing to start. */
	prepare(ctx: ExtensionContext, deps: DreamCommandDeps, model: Chosen, thinking: Chosen): Promise<Prepared | undefined>;
	run(plan: DreamPlan, options: WorkerOptions, config: DreamConfig): DreamWorker;
	/** Files the worker's output and reports it, or says why there is nothing to file. */
	file(deps: DreamCommandDeps, plan: DreamPlan, result: DreamResult): Promise<void>;
	/** What scrubbing the run folder keeps. */
	keep: { keepDigests?: boolean };
}

/** `/dream` and `/dream tidy`: one at a time per host, with the same model choice. */
export async function startWorker(ctx: ExtensionContext, args: DreamArgs, deps: DreamCommandDeps): Promise<void> {
	const { config } = deps;
	const lock = await acquireDreamLock(config.dreamDir);
	if (typeof lock === "number") return deps.tell(`pi-dream: another pi process (pid ${lock}) is dreaming on this host.`, "warning");
	const model = choose(args.model, { value: config.model, source: "config" }, sessionModel(ctx.model));
	const thinking = choose(args.thinking, { value: config.thinking, source: "config" }, { source: "default" });
	const kind = args.subcommand === "tidy" ? tidyRun(args) : dreamRun(args);
	await handOver(lock, (release) => start(ctx, deps, kind, model, thinking, release));
}

/** Returns true once the worker runs in the background; the lock is released when it finishes. */
async function start(ctx: ExtensionContext, deps: DreamCommandDeps, kind: RunKind, model: Chosen, thinking: Chosen, release: () => Promise<void>): Promise<boolean> {
	const { config, env } = deps;
	if (!(await modelAvailable(model.value, env, config.workerExtensions))) {
		deps.tell(`pi-dream: model ${model.value} (${model.source}) is ${UNAVAILABLE_HINT}.`, "error");
		return false;
	}
	await pruneRuns(config.dreamDir, config.keepRuns - 1);
	const prepared = await kind.prepare(ctx, deps, model, thinking);
	if (!prepared) return false;
	const { plan } = prepared;
	if (!ctx.hasUI || !(await ctx.ui.confirm(prepared.title, prepared.preview))) {
		await discardRun(plan);
		deps.tell(`pi-dream: ${kind.name} not started.`);
		return false;
	}
	const worker = kind.run(plan, {
		extensions: config.workerExtensions,
		env,
		timeoutMs: config.workerTimeoutMinutes * 60_000,
		...(model.value ? { model: model.value } : {}),
		...(thinking.value ? { thinking: thinking.value } : {}),
	}, config);
	ctx.ui.setStatus("pi-dream", kind.status);
	const finished = worker.done
		.then((result) => kind.file(deps, plan, result))
		.catch(async (error: unknown) => {
			const filed = error instanceof FilingError ? error.partial.filed : [];
			await writeRunManifest(plan, { status: "failed", error: (error as Error).message, filed }).catch(() => undefined);
			const partly = filed.length > 0 ? ` ${filed.length} candidate(s) were filed before it stopped: ${filed.join(", ")}.` : "";
			deps.tell(`pi-dream: the ${kind.name} failed: ${(error as Error).message}.${partly} Run folder: ${plan.dir}`, "error");
		})
		.finally(async () => {
			await scrubRun(plan, kind.keep).catch(() => undefined);
			await release().catch(() => undefined);
			try {
				ctx.ui.setStatus("pi-dream", undefined);
			} catch {
				// Session already gone.
			}
		});
	deps.slot.track({ cancel: worker.cancel, finished });
	return true;
}

/** Says why a worker that was cancelled, stopped for time or failed filed nothing; false when its output can be filed. */
async function reportStopped(name: RunKind["name"], deps: DreamCommandDeps, plan: DreamPlan, result: DreamResult): Promise<boolean> {
	if (result.cancelled) {
		await writeRunManifest(plan, { status: result.timedOut ? "timeout" : "cancelled" });
		const why = result.timedOut ? `the worker ran longer than ${deps.config.workerTimeoutMinutes} minutes and was stopped` : `${name} cancelled`;
		deps.tell(`pi-dream: ${why}; nothing filed. Log: ${result.log}`, "warning");
		return true;
	}
	if (result.code !== 0 || result.error) {
		await writeRunManifest(plan, { status: "failed", code: result.code, signal: result.signal, error: result.error });
		deps.tell(`pi-dream: the ${name} worker ${result.error ?? `exited with code ${result.code ?? result.signal}`}; nothing filed. Log: ${result.log}`, "error");
		return true;
	}
	return false;
}

function kilobytes(bytes: number): string {
	return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Sessions changed within `minIdleMinutes` are probably still in use. */
function activeLine(active: number, config: DreamConfig): string {
	return `${count(active, "active session")} (changed in the last ${config.minIdleMinutes} minutes) wait until idle`;
}

function preview(plan: DreamPlan, config: DreamConfig, model: Chosen, thinking: Chosen, keepDigests: boolean, active: number): string {
	const sessionCount = `${count(plan.entries.length, "new session")} (${kilobytes(plan.bytes)} of transcripts)`;
	const waiting = (plan.waiting > 0 ? `; ${plan.waiting} more wait for the next dream` : "") + (active > 0 ? `; ${activeLine(active, config)}` : "");
	const sessions = plan.entries.map(({ transcript: t }) => `- ${t.date} ${t.project ?? t.cwd ?? t.sessionId} (${kilobytes(Buffer.byteLength(t.text))})`);
	return [
		`${sessionCount}${waiting}`,
		...sessions,
		`Digests: ${count(plan.batches.length, "worker")}, up to ${config.digestConcurrency} at a time, then one synthesis worker${keepDigests ? "; digests are kept in the run folder" : ""}`,
		`Model: ${model.value ?? "pi's default model"} (${model.source})`,
		`Thinking: ${thinking.value ?? "pi's default"} (${thinking.source})`,
		`Run folder: ${plan.dir}`,
		`Memory: ${config.memoryRoot} (host ${config.host})`,
	].join("\n");
}

/** A dream: the digest workers over the new idle sessions, then the synthesis worker. */
function dreamRun(args: DreamArgs): RunKind {
	const keepDigests = args.keepDigests === true;
	return {
		name: "dream",
		status: "dreaming",
		keep: { keepDigests },
		async prepare(ctx, deps, model, thinking) {
			const { config } = deps;
			const { state, warning } = await loadState(stateFile(config));
			if (warning) deps.tell(`pi-dream: ${warning}`, "warning");
			try {
				const eligible = await eligibleSessions(config.sessionsDir, state, ctx.sessionManager.getSessionFile(), config.skipSessionNamePrefixes);
				const cutoff = deps.now().getTime() - config.minIdleMinutes * 60_000;
				const idle = eligible.filter((s) => s.mtimeMs <= cutoff);
				const active = eligible.length - idle.length;
				if (idle.length === 0) {
					deps.tell(active > 0 ? `pi-dream: no idle sessions to dream over; ${activeLine(active, config)}.` : "pi-dream: no new sessions to dream over.");
					return undefined;
				}
				const plan = await prepareDream(config, idle, deps.now(), args.tooling ? { tooling: args.tooling } : {});
				return { plan, title: "Start a dream?", preview: preview(plan, config, model, thinking, keepDigests, active) };
			} catch (error) {
				deps.tell(`pi-dream: could not prepare the dream: ${(error as Error).message}`, "error");
				return undefined;
			}
		},
		run: (plan, options, config) => runDream(plan, { ...options, concurrency: config.digestConcurrency }),
		file: fileDream,
	};
}

function stateFile(config: DreamConfig): string {
	return join(config.dreamDir, "state.json");
}

/** Files a finished dream's candidates, logs the friction it skipped, and marks the digested sessions dreamed. */
async function fileDream(deps: DreamCommandDeps, plan: DreamPlan, result: DreamResult): Promise<void> {
	const { config } = deps;
	const coverage = await readCoverage(plan);
	await writeRunManifest(plan, { digested: result.digested, failedBatches: result.failedBatches, ...(coverage ? { coverage } : {}) });
	if (await reportStopped("dream", deps, plan, result)) return;
	const filing = await fileCandidates(plan, config, deps.now());
	const reply = await readFile(join(plan.dir, "worker.log"), "utf8").catch(() => "");
	// Friction groups name tools; after a private session they may name internal ones.
	const frictionRoot = rootFor(memoriesOf(config), plan.entries.some((e) => e.transcript.private));
	await recordSkippedFriction(frictionRoot, config.host, localDate(deps.now()), reply);
	const digested = new Set(result.digested);
	const sessions = plan.entries.filter((e) => digested.has(e.transcript.sessionId)).map((e) => e.session);
	const { state: latest } = await loadState(stateFile(config));
	await markDreamed(stateFile(config), latest, sessions, plan.id, deps.now());
	await writeRunManifest(plan, { status: "finished", filed: filing.filed, dropped: filing.dropped, seenAgain: filing.seenAgain });
	const lines = [`pi-dream: filed ${count(filing.filed.length, "candidate")} in candidates/${config.host}/${privateCount(filing.filed)}; review with /dream-review.`];
	if (filing.seenAgain.length > 0) lines.push(`Seen again, updated without review: ${filing.seenAgain.join(", ")}.`);
	lines.push(readingLine(plan.entries.length, sessions.length, coverage));
	if (filing.dropped.length > 0) lines.push(`Dropped ${filing.dropped.length}:`, ...filing.dropped.map((d) => `- ${d.file}: ${d.reason}`));
	lines.push(`Run folder: ${plan.dir}`);
	deps.tell(lines.join("\n"), filing.dropped.length > 0 ? "warning" : "info");
}

/** A tidy: one worker over the memory alone; no session is read or marked dreamed. */
function tidyRun(args: DreamArgs): RunKind {
	return {
		name: "tidy",
		status: "tidying",
		keep: {},
		async prepare(_ctx, deps, model, thinking) {
			const { config } = deps;
			let prepared: Awaited<ReturnType<typeof prepareTidy>>;
			try {
				prepared = await prepareTidy(config, deps.now(), args.tooling ? { tooling: args.tooling } : {});
			} catch (error) {
				deps.tell(`pi-dream: could not prepare the tidy: ${(error as Error).message}`, "error");
				return undefined;
			}
			const { plan, scope } = prepared;
			if (scope.notes + scope.ideas === 0) {
				await discardRun(plan);
				deps.tell("pi-dream: the memory has no active notes or open ideas to tidy.");
				return undefined;
			}
			const preview = [
				`One worker reads ${count(scope.notes, "active note")} and ${count(scope.ideas, "open idea")}, with rejected/ and the outcomes, and proposes merges, splits, moves, retirements and closed ideas.`,
				"No sessions are read or marked dreamed; the proposals go to /dream-review.",
				`Model: ${model.value ?? "pi's default model"} (${model.source})`,
				`Thinking: ${thinking.value ?? "pi's default"} (${thinking.source})`,
				`Run folder: ${plan.dir}`,
				`Memory: ${config.memoryRoot} (host ${config.host})`,
			].join("\n");
			return { plan, title: "Tidy the memory?", preview };
		},
		run: (plan, options) => runTidy(plan, options),
		file: fileTidy,
	};
}

async function fileTidy(deps: DreamCommandDeps, plan: DreamPlan, result: DreamResult): Promise<void> {
	const { config } = deps;
	if (await reportStopped("tidy", deps, plan, result)) return;
	const filing = await fileCandidates(plan, config, deps.now());
	await writeRunManifest(plan, { status: "finished", filed: filing.filed, dropped: filing.dropped });
	const lines = [`pi-dream: the tidy filed ${count(filing.filed.length, "proposal")} in candidates/${config.host}/${privateCount(filing.filed)}; review with /dream-review.`];
	if (filing.dropped.length > 0) lines.push(`Dropped ${filing.dropped.length}:`, ...filing.dropped.map((d) => `- ${d.file}: ${d.reason}`));
	lines.push(`Run folder: ${plan.dir}`);
	deps.tell(lines.join("\n"), filing.dropped.length > 0 ? "warning" : "info");
}

/** The part of filed candidates that went to the private memory, said only when there is one. */
function privateCount(filed: readonly string[]): string {
	const n = filed.filter(isPrivatePath).length;
	return n > 0 ? `, ${n} of them in the private memory, which never syncs` : "";
}

/** How much of the transcripts the workers saw; sessions without a digest stay new for the next dream. */
function readingLine(total: number, digested: number, coverage: Coverage | undefined): string {
	const read = coverage ? `Read ${coverage.full} of ${total} transcripts in full (${Math.round(coverage.lines * 100)}% of lines). ` : "";
	const left = total - digested;
	return `${read}Digested ${digested} of ${total} sessions${left > 0 ? `; the other ${left} stay new for the next dream` : ""}.`;
}
