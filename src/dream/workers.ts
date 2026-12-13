import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { digestTask } from "./prompts/digest.ts";
import { workerTask } from "./prompts/synthesis.ts";
import { tidyTask } from "./prompts/tidy.ts";
import type { DreamPlan } from "./run-folder.ts";
import { spawnPi, type Worker, type WorkerOptions, type WorkerResult } from "../core/worker.ts";

const GUARD = fileURLToPath(new URL("./guard.ts", import.meta.url));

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
