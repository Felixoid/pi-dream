import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DreamPlan } from "./run-folder.ts";

/** A transcript counts as read in full when the worker saw at least this share of its lines. */
const FULL_READ = 0.95;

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
