import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Candidate } from "./candidate.ts";
import type { Idea } from "./idea-file.ts";
import type { Note } from "./note.ts";
import { pathKind } from "./memory.ts";

export type OutcomeSource = "review" | "filing" | "ideas" | "build" | "run";
export type OutcomeResult = "approved" | "rejected" | "skipped" | "dropped" | "seen-again" | "done" | "discarded" | "applied" | "restored" | "built" | "failed" | "revised";

/** One line of `outcomes/<host>.jsonl`. */
export interface OutcomeEvent {
	date: string;
	source: OutcomeSource;
	outcome: OutcomeResult;
	/** core, situational, project, idea, or friction for a friction group the worker skipped. */
	kind: string;
	/** new, support, revise, merge, retire or idea; absent for friction groups. */
	action?: string;
	/** The candidate's or idea file's slug, the note a support updated, or the friction group. */
	subject: string;
	reason?: string;
	/** What the user changed before approving. */
	edits?: string[];
	/** Who closed an idea: the user in /dream-ideas, or an agent through dream_idea_done. */
	by?: "user" | "agent";
}

export const REJECT_REASONS = ["too niche", "belongs to a project", "outdated", "duplicate", "wrong"];

const OUTCOMES = "outcomes";

/** Best effort: a lost event must not undo the review or filing that caused it. */
export async function appendOutcome(memoryRoot: string, host: string, event: OutcomeEvent): Promise<void> {
	try {
		await mkdir(join(memoryRoot, OUTCOMES), { recursive: true });
		await appendFile(join(memoryRoot, OUTCOMES, `${host}.jsonl`), `${JSON.stringify(event)}\n`);
	} catch {
		// See above.
	}
}

export function candidateKind(c: Candidate): string {
	if (c.idea || c.action === "idea-close") return "idea";
	return c.note?.kind ?? (c.target ? pathKind(c.target) : "core");
}

function bodyChange(before: string, after: string): string | undefined {
	if (before.trim() === after.trim()) return undefined;
	const ratio = after.trim().length / Math.max(1, before.trim().length);
	if (ratio < 0.8) return "body shorter";
	if (ratio > 1.25) return "body longer";
	return "body reworded";
}

function whenChange(before: string | undefined, after: string | undefined): string | undefined {
	if (before === after) return undefined;
	if (before === undefined) return "when added";
	if (after === undefined) return "when removed";
	return "when rewritten";
}

export function noteEdits(before: Note, after: Note): string[] {
	const edits: string[] = [];
	if (before.kind !== after.kind) edits.push(`kind ${before.kind} to ${after.kind}`);
	if (before.status !== after.status) edits.push(`status ${before.status} to ${after.status}`);
	const when = whenChange(before.when, after.when);
	if (when) edits.push(when);
	if (JSON.stringify(before.projects ?? []) !== JSON.stringify(after.projects ?? [])) edits.push("projects changed");
	const body = bodyChange(before.body, after.body);
	if (body) edits.push(body);
	return edits;
}

export function ideaEdits(before: Idea, after: Idea): string[] {
	const edits: string[] = [];
	if (before.target !== after.target) edits.push(`target ${before.target} to ${after.target}`);
	if (before.name !== after.name) edits.push("name changed");
	if (before.change !== after.change) edits.push(`change ${before.change} to ${after.change}`);
	if (before.upstream !== after.upstream) edits.push(after.upstream ? "marked upstream" : "marked not upstream");
	const body = bodyChange(before.body, after.body);
	if (body) edits.push(body);
	return edits;
}

/** The worker's reply lists friction groups it did not turn into ideas, as "skipped <group>: <reason>". */
export function skippedGroups(reply: string): Array<{ group: string; reason: string }> {
	const groups: Array<{ group: string; reason: string }> = [];
	for (const line of reply.split("\n")) {
		const m = /^\s*(?:[-*]\s+)?skipped\s+(.+?):\s+(.+?)\s*$/i.exec(line);
		if (m) groups.push({ group: m[1]!.replace(/`/g, ""), reason: m[2]! });
	}
	return groups;
}

export async function recordSkippedFriction(memoryRoot: string, host: string, date: string, reply: string): Promise<void> {
	for (const { group, reason } of skippedGroups(reply)) {
		await appendOutcome(memoryRoot, host, { date, source: "run", outcome: "skipped", kind: "friction", subject: group, reason });
	}
}

/** Filing reasons are free text; these buckets let the summary group them. */
export function dropCategory(reason: string): string {
	if (/over the limit/.test(reason)) return "over the limit";
	if (/evidence cites/.test(reason)) return "unknown citation";
	if (/copies \d+ or more words/.test(reason)) return "copied text";
	if (/secret/.test(reason)) return "looks like a secret";
	if (/is not the project of any dreamed session/.test(reason)) return "unknown project";
	if (/does not exist|already exists|not a note path|kind does not match/.test(reason)) return "bad target";
	return "invalid";
}

function isEvent(value: unknown): value is OutcomeEvent {
	const e = value as Partial<OutcomeEvent> | null;
	return !!e && typeof e.date === "string" && typeof e.source === "string" && typeof e.outcome === "string" && typeof e.kind === "string" && typeof e.subject === "string";
}

/** Every host's events, oldest first; lines that do not parse are skipped. */
export async function readOutcomes(memoryRoot: string): Promise<OutcomeEvent[]> {
	const events: OutcomeEvent[] = [];
	const names = (await readdir(join(memoryRoot, OUTCOMES)).catch(() => [] as string[])).filter((n) => n.endsWith(".jsonl"));
	for (const name of names) {
		const text = await readFile(join(memoryRoot, OUTCOMES, name), "utf8").catch(() => "");
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			try {
				const value: unknown = JSON.parse(line);
				if (isEvent(value)) events.push(value);
			} catch {
				// A half-written line from a sync conflict.
			}
		}
	}
	return events.sort((a, b) => a.date.localeCompare(b.date));
}

/** "too niche ×2; outdated"; semicolons, since a typed reason may hold commas. */
function tally(values: string[]): string {
	const counts = new Map<string, number>();
	for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
	return [...counts]
		.sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
		.map(([v, n]) => (n > 1 ? `${v} ×${n}` : v))
		.join("; ");
}

function reviewLines(kind: string, events: OutcomeEvent[]): string[] {
	const approved = events.filter((e) => e.outcome === "approved");
	const edited = approved.filter((e) => e.edits?.length);
	const rejected = events.filter((e) => e.outcome === "rejected");
	const skipped = events.filter((e) => e.outcome === "skipped");
	const parts: string[] = [];
	if (approved.length > 0) parts.push(`${approved.length} approved${edited.length > 0 ? `, ${edited.length} after edits: ${tally(edited.flatMap((e) => e.edits ?? []))}` : ""}`);
	if (rejected.length > 0) parts.push(`${rejected.length} rejected: ${tally(rejected.map((e) => e.reason ?? "no reason"))}`);
	if (skipped.length > 0) parts.push(`${skipped.length} skipped for later`);
	return [`- ${kind}`, ...parts.map((p) => `  - ${p}`)];
}

const KIND_ORDER = ["core", "situational", "project", "idea"];

function reviewSection(events: OutcomeEvent[]): string[] {
	const review = events.filter((e) => e.source === "review");
	if (review.length === 0) return [];
	const kinds = [...new Set(review.map((e) => e.kind))].sort((a, b) => KIND_ORDER.indexOf(a) - KIND_ORDER.indexOf(b));
	return ["## Review", "", ...kinds.flatMap((k) => reviewLines(k, review.filter((e) => e.kind === k))), ""];
}

function filingSection(events: OutcomeEvent[]): string[] {
	const dropped = events.filter((e) => e.source === "filing" && e.outcome === "dropped");
	const seenAgain = events.filter((e) => e.source === "filing" && e.outcome === "seen-again");
	if (dropped.length === 0 && seenAgain.length === 0) return [];
	const lines = ["## Filing", ""];
	if (dropped.length > 0) lines.push(`- dropped before review: ${tally(dropped.map((e) => dropCategory(e.reason ?? "")))}`);
	if (seenAgain.length > 0) lines.push(`- supports applied without review: ${tally(seenAgain.map((e) => e.subject))}`);
	return [...lines, ""];
}

const CLOSED_BY = { user: "by the user", agent: "by a session" };
/** The worker's ideas/ copy keeps the full reason. */
const MAX_IDEA_REASON = 120;

function shortReason(reason: string): string {
	return reason.length > MAX_IDEA_REASON ? `${reason.slice(0, MAX_IDEA_REASON - 1)}…` : reason;
}

function ideasSection(events: OutcomeEvent[]): string[] {
	const ideas = events.filter((e) => e.source === "ideas" || e.source === "build");
	if (ideas.length === 0) return [];
	const line = (e: OutcomeEvent) => `- ${e.source === "build" ? "build " : ""}${e.outcome}${e.by ? ` ${CLOSED_BY[e.by]}` : ""}: ${e.subject}${e.reason ? ` (${shortReason(e.reason)})` : ""}`;
	return ["## Ideas acted on", "", ...ideas.map(line), ""];
}

function frictionSection(events: OutcomeEvent[]): string[] {
	const skipped = events.filter((e) => e.source === "run" && e.outcome === "skipped");
	if (skipped.length === 0) return [];
	const groups = new Map<string, OutcomeEvent[]>();
	for (const e of skipped) groups.set(e.subject, [...(groups.get(e.subject) ?? []), e]);
	const repeated = [...groups].filter(([, list]) => list.length > 1);
	if (repeated.length === 0) return [];
	const line = ([group, list]: [string, OutcomeEvent[]]) => `- ${group}, skipped in ${list.length} dreams; last reason: ${list.at(-1)!.reason ?? "none"}`;
	return ["## Friction skipped more than once", "", ...repeated.map(line), ""];
}

/** The worker's view of the recent outcomes: grouped reasons, no acceptance rate to chase. */
export function renderOutcomes(all: OutcomeEvent[], limit: number): string | undefined {
	const events = all.slice(-limit);
	const sections = [...reviewSection(events), ...filingSection(events), ...ideasSection(events), ...frictionSection(events)];
	if (sections.length === 0) return undefined;
	return [
		"# How past proposals fared",
		"",
		`The last ${events.length} outcomes of dream proposals, from every host. Learn from the reasons: what the`,
		"user rejects, what they change before approving, and what never gets past filing. This is not a score.",
		"",
		...sections,
	].join("\n");
}
