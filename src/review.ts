import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import {
	type Candidate,
	formatEvidence,
	type Note,
	type NoteKind,
	notePath,
	parseCandidate,
	parseNote,
	serializeNote,
	sha256,
} from "./format.ts";

export interface Pending {
	/** Relative to the memory root. */
	rel: string;
	host: string;
	text: string;
	candidate: Candidate;
	order: string;
}

export async function listPending(memoryRoot: string): Promise<{ pending: Pending[]; warnings: string[] }> {
	const pending: Pending[] = [];
	const warnings: string[] = [];
	const hosts = await readdir(join(memoryRoot, "candidates"), { withFileTypes: true }).catch(() => []);
	for (const host of hosts.filter((h) => h.isDirectory())) {
		const names = await readdir(join(memoryRoot, "candidates", host.name)).catch(() => [] as string[]);
		for (const name of names.filter((n) => n.endsWith(".md"))) {
			const rel = `candidates/${host.name}/${name}`;
			const text = await readFile(join(memoryRoot, rel), "utf8").catch(() => undefined);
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
	pending.sort((a, b) => a.order.localeCompare(b.order) || a.rel.localeCompare(b.rel));
	return { pending, warnings };
}

interface Current {
	text: string;
	note?: Note;
}

async function readCurrent(memoryRoot: string, path: string): Promise<Current | undefined> {
	const text = await readFile(join(memoryRoot, path), "utf8").catch(() => undefined);
	if (text === undefined) return undefined;
	const parsed = parseNote(text);
	return parsed.ok ? { text, note: parsed.note } : { text };
}

function union(...lists: string[][]): string[] {
	return [...new Set(lists.flat())];
}

function evidenceSeen(candidate: Candidate): string[] {
	return union(candidate.evidence.map((e) => `${e.host} ${e.date} ${e.session}`));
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
}

async function assess(memoryRoot: string, candidate: Candidate): Promise<Assessment> {
	const currents = new Map<string, Current>();
	const gone: string[] = [];
	const stale: string[] = [];
	for (const path of requiredPaths(candidate)) {
		const current = await readCurrent(memoryRoot, path);
		if (!current) {
			gone.push(path);
			continue;
		}
		currents.set(path, current);
		const expected = candidate.action === "merge" ? candidate.sources?.find((s) => s.path === path)?.sha256 : candidate.targetSha256;
		if (expected && expected !== sha256(current.text)) stale.push(path);
	}
	const conflict = candidate.action === "new" && !!candidate.target && existsSync(join(memoryRoot, candidate.target));
	return { currents, gone, stale, conflict };
}

/** The note an approval writes at the candidate's target, built from the files as they are now. */
function resultNote(candidate: Candidate, currents: Map<string, Current>, today: string): Note | undefined {
	const current = candidate.target ? currents.get(candidate.target)?.note : undefined;
	const copy = (note: Note): Note => ({ ...note, seen: [...note.seen], extra: { ...note.extra } });
	switch (candidate.action) {
		case "new":
			return candidate.note && { ...copy(candidate.note), updated: today };
		case "support":
			return current && { ...copy(current), seen: union(current.seen, evidenceSeen(candidate)), updated: today };
		case "retire":
			return current && { ...copy(current), status: "retired", updated: today };
		case "revise":
			return candidate.note && { ...copy(candidate.note), seen: union(candidate.note.seen, current?.seen ?? []), updated: today };
		case "merge": {
			if (!candidate.note) return undefined;
			const sourceSeen = (candidate.sources ?? []).map((s) => currents.get(s.path)?.note?.seen ?? []);
			return { ...copy(candidate.note), seen: union(candidate.note.seen, ...sourceSeen), updated: today };
		}
	}
}

function kindFromPath(path: string): NoteKind {
	const folder = path.split("/")[1];
	return folder === "situational" || folder === "project" ? folder : "core";
}

/** What the editor starts with when the candidate cannot apply as proposed. */
function fallbackNote(candidate: Candidate, today: string): Note {
	if (candidate.note) return { ...candidate.note, seen: union(candidate.note.seen, evidenceSeen(candidate)), updated: today };
	const kind = kindFromPath(candidate.target ?? "notes/core/x.md");
	const note: Note = { kind, status: "active", seen: evidenceSeen(candidate), updated: today, extra: {}, body: `${candidate.rationale}\n` };
	if (kind !== "core") note.when = "when this applies";
	if (kind === "project") note.project = candidate.target?.split("/").slice(2, -1).join("/") ?? "";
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

function describe(p: Pending, index: number, total: number, state: Assessment, result: Note | undefined): string {
	const c = p.candidate;
	const head = [`Review ${index} of ${total}: ${p.rel}`];
	const marks: string[] = [];
	for (const path of state.gone) marks.push(`[gone: ${path} no longer exists]`);
	for (const path of state.stale) marks.push(`[STALE: ${path} changed since the dream read it]`);
	if (state.conflict) marks.push(`[conflict: ${c.target} already exists]`);
	head.push(`${c.action} ${c.target ?? ""} ${marks.join(" ")}`.trim());
	head.push(`Rationale: ${c.rationale}`, "Evidence:", ...c.evidence.map((e) => `- ${formatEvidence(e)}`), "");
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

async function writeAtomic(file: string, text: string): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const temp = join(dirname(file), `.${basename(file)}.${process.pid}.tmp`);
	await writeFile(temp, text);
	await rename(temp, file);
}

async function writeUnique(dir: string, base: string, text: string): Promise<string> {
	await mkdir(dir, { recursive: true });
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

function slugOf(rel: string): string {
	return basename(rel, ".md").replace(/^\d{4}-\d{2}-\d{2}-/, "");
}

type Outcome = "approved" | "rejected" | "skipped" | "stop";

export interface ReviewContext {
	ctx: ExtensionContext;
	memoryRoot: string;
	today: string;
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
		return join(this.r.memoryRoot, rel);
	}

	/** Rereads the candidate right before acting, so a candidate another host already handled is not applied twice. */
	private async stillPending(p: Pending): Promise<boolean> {
		const text = await readFile(this.path(p.rel), "utf8").catch(() => undefined);
		if (text === p.text) return true;
		this.notify(`pi-dream: ${p.rel} was already handled or changed elsewhere; skipped.`, "warning");
		return false;
	}

	async one(p: Pending, index: number, total: number): Promise<Outcome> {
		const c = p.candidate;
		for (;;) {
			const state = await assess(this.r.memoryRoot, c);
			const result = resultNote(c, state.currents, this.r.today);
			const blocked = state.gone.length > 0 || state.conflict;
			const options = blocked ? ["Reject", "Edit as a new note", "Skip"] : ["Approve", "Edit", "Reject", "Skip"];
			const choice = await this.r.ctx.ui.select(describe(p, index, total, state, result), options);
			if (choice === undefined) return "stop";
			if (choice === "Skip") return "skipped";
			if (choice === "Reject") {
				if (await this.reject(p)) return "rejected";
				continue;
			}
			if (choice === "Approve") {
				if (state.stale.length > 0) {
					const sure = await this.r.ctx.ui.confirm("Approve a stale candidate?", `${state.stale.join(", ")} changed since the dream read it. Approve anyway?`);
					if (!sure) continue;
				}
				if (await this.apply(p, undefined)) return "approved";
				return "skipped";
			}
			const prefill = serializeNote(result ?? fallbackNote(c, this.r.today));
			const edited = await this.r.ctx.ui.editor(blocked ? "Edit, then save to write it as a new note" : "Edit, then save to approve", prefill);
			if (edited === undefined) continue;
			const parsed = parseNote(edited);
			if (!parsed.ok) {
				this.notify(`pi-dream: the edited note is invalid (${parsed.error}); nothing written.`, "error");
				continue;
			}
			if (await this.apply(p, { text: edited, note: parsed.note, asNew: blocked })) return "approved";
			return "skipped";
		}
	}

	private async reject(p: Pending): Promise<boolean> {
		const reason = (await this.r.ctx.ui.input("Why reject this candidate? (one line)"))?.trim();
		if (!reason) return false;
		if (!(await this.stillPending(p))) return true;
		const c = p.candidate;
		const head: Record<string, unknown> = { action: c.action };
		if (c.target) head.target = c.target;
		if (c.sources) head.sources = c.sources.map((s) => s.path);
		Object.assign(head, { from: p.host, rejected: this.r.today, reason });
		const body = [`Rationale: ${c.rationale}`];
		if (c.note) body.push("", "Proposed note:", ...(c.note.when ? [`when: ${c.note.when}`] : []), c.note.body.trim());
		const text = `---\n${stringifyYaml(head, { lineWidth: 0 }).trimEnd()}\n---\n${body.join("\n")}\n`;
		await writeUnique(this.path("rejected"), `${this.r.today}-${slugOf(p.rel)}`, text);
		await unlink(this.path(p.rel)).catch(() => undefined);
		return true;
	}

	/** Applies the candidate, or the user's edited note; returns false when nothing was written. */
	private async apply(p: Pending, edited: { text: string; note: Note; asNew: boolean } | undefined): Promise<boolean> {
		if (!(await this.stillPending(p))) return false;
		const c = p.candidate;
		if (edited?.asNew || c.action === "new") {
			const note = edited?.note ?? resultNote(c, new Map(), this.r.today)!;
			const slug = basename(c.target ?? slugOf(p.rel), ".md");
			const target = notePath(note, slug);
			const text = edited?.text ?? serializeNote(note);
			if (edited) {
				const name = await writeUnique(this.path(dirname(target)), slug, text);
				this.notify(`pi-dream: wrote ${dirname(target)}/${name}`);
			} else {
				try {
					await mkdir(dirname(this.path(target)), { recursive: true });
					await writeFile(this.path(target), text, { flag: "wx" });
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
					this.notify(`pi-dream: ${target} already exists; candidate left for review.`, "warning");
					return false;
				}
			}
			await unlink(this.path(p.rel)).catch(() => undefined);
			return true;
		}
		const state = await assess(this.r.memoryRoot, c);
		if (state.gone.length > 0) {
			this.notify(`pi-dream: ${state.gone.join(", ")} no longer exists; candidate left for review.`, "warning");
			return false;
		}
		const note = edited?.note ?? resultNote(c, state.currents, this.r.today);
		if (!note) {
			this.notify(`pi-dream: ${c.target} is not a valid note; candidate left for review.`, "warning");
			return false;
		}
		if (notePath(note, basename(c.target!, ".md")) !== c.target) {
			this.notify("pi-dream: the edit changed the note's kind or project, which would move it; nothing written.", "error");
			return false;
		}
		await writeAtomic(this.path(c.target!), edited?.text ?? serializeNote(note));
		if (c.action === "merge") {
			for (const source of c.sources ?? []) {
				if (source.path === c.target) continue;
				const current = state.currents.get(source.path)?.note;
				if (current) await writeAtomic(this.path(source.path), serializeNote({ ...current, status: "retired", updated: this.r.today }));
			}
		}
		await unlink(this.path(p.rel)).catch(() => undefined);
		return true;
	}
}

export async function runReview(r: ReviewContext): Promise<void> {
	const { pending, warnings } = await listPending(r.memoryRoot);
	if (warnings.length > 0) r.ctx.ui.notify(["pi-dream:", ...warnings].join("\n"), "warning");
	if (pending.length === 0) {
		r.ctx.ui.notify("pi-dream: no candidates to review.");
		return;
	}
	const review = new Review(r);
	const counts = { approved: 0, rejected: 0, skipped: 0 };
	let index = 0;
	for (const p of pending) {
		index++;
		const outcome = await review.one(p, index, pending.length);
		if (outcome === "stop") break;
		counts[outcome]++;
	}
	const left = pending.length - counts.approved - counts.rejected;
	r.ctx.ui.notify(`pi-dream review: approved ${counts.approved}, rejected ${counts.rejected}, ${left} left for later.`);
}
