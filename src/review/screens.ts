import { type Candidate, formatEvidence } from "../core/candidate.ts";
import { type Idea, ideaTitle } from "../core/idea-file.ts";
import { isPrivatePath, notePathBeside } from "../core/memory.ts";
import { type Note, serializeNote } from "../core/note.ts";
import type { Assessment, IdeaFiles, Pending } from "./pending.ts";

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

/** The first lines of every review: where the candidate is, and whether it is private. */
export function reviewHead(p: Pending, index: number, total: number): string[] {
	const line = `Review ${index} of ${total}: ${p.rel}`;
	if (!isPrivatePath(p.rel)) return [line];
	return [line, "Private: it rests on private sessions or files, so what it writes stays in the private memory, unless you approve it to shared."];
}

/** What a candidate rests on: transcript evidence, or for a tidy one the memory files it cites. */
export function grounds(c: Candidate): string[] {
	if (c.origin === "tidy") return ["Basis (tidy, from the memory itself):", ...(c.basis ?? []).map((path) => `- ${path}`)];
	return ["Evidence:", ...c.evidence.map((e) => `- ${formatEvidence(e)}`)];
}

export function describe(p: Pending, index: number, total: number, state: Assessment, result: Note | undefined): string {
	const c = p.candidate;
	const head = reviewHead(p, index, total);
	const marks: string[] = [];
	for (const path of state.gone) marks.push(`[gone: ${path} no longer exists]`);
	for (const path of state.stale) marks.push(`[STALE: ${path} changed since the dream read it]`);
	if (state.conflict) marks.push(`[conflict: ${c.target} already exists]`);
	const moved = c.action === "revise" && result && c.target ? notePathBeside(result, c.target) : undefined;
	const move = moved && moved !== c.target ? ` (moves to ${moved}; the old note is retired)` : "";
	head.push(`${c.action} ${c.target ?? ""}${move} ${marks.join(" ")}`.trim());
	head.push(`Rationale: ${c.rationale}`, ...grounds(c), "");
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

export function describeIdea(p: Pending, idea: Idea, index: number, total: number): string {
	const c = p.candidate;
	return [
		...reviewHead(p, index, total),
		`Idea: ${ideaTitle(idea)}`,
		`Rationale: ${c.rationale}`,
		...grounds(c),
		"",
		idea.body.trimEnd(),
	].join("\n");
}

export const ideaLines = (idea: Idea) => `${ideaTitle(idea)}\n\n${idea.body.trimEnd()}`;

/** A blocked one can only be rejected or skipped; only a revise has an idea to edit. */
export function ideaFileOptions(c: Candidate, blocked: boolean): string[] {
	if (blocked) return ["Reject", "Skip"];
	return c.action === "idea-revise" ? ["Approve", "Edit", "Reject", "Skip"] : ["Approve", "Reject", "Skip"];
}

export function describeIdeaFile(p: Pending, files: IdeaFiles, revised: Idea | undefined, index: number, total: number): string {
	const c = p.candidate;
	const marks = [...files.gone.map((path) => `[gone: ${path} is missing or no longer open]`), ...files.stale.map((path) => `[STALE: ${path} changed since the dream read it]`)];
	const head = [...reviewHead(p, index, total), `${c.action} ${c.file} ${marks.join(" ")}`.trim(), `Rationale: ${c.rationale}`, ...grounds(c), ""];
	if (c.action === "idea-close") {
		head.push(`Closes ${c.file} as ${c.close}, with the rationale as the reason:`);
		if (files.current) head.push(ideaLines(files.current.file.idea));
		return head.join("\n");
	}
	if (files.current && revised) head.push(`Diff against ${c.file}:`, lineDiff(ideaLines(files.current.file.idea), ideaLines(revised)));
	else if (revised) head.push("Revised idea:", ideaLines(revised));
	if (files.absorbed.length > 0) {
		head.push("", `Absorbs, each closed as merged into ${c.file}:`);
		for (const a of files.absorbed) head.push(`- ${a.rel}: ${ideaTitle(a.file.idea)}`, ...a.file.idea.body.trimEnd().split("\n").map((l) => `    ${l}`));
	}
	return head.join("\n");
}

export const OTHER_REASON = "other (type it)";

/** For a private candidate whose lesson is general: write it into the shared memory instead. */
export const TO_SHARED = "Approve to shared";

/** A general lesson or idea from private work usually belongs in the shared memory, a project note in the private one: that choice comes first. */
export function approveOptions(shareable: boolean, projectNote: boolean): string[] {
	if (!shareable) return ["Approve"];
	return projectNote ? ["Approve", TO_SHARED] : [TO_SHARED, "Approve"];
}
