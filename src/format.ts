import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export const NOTE_KINDS = ["core", "situational", "project"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
export const NOTE_STATUSES = ["active", "retired"] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];
export const CANDIDATE_ACTIONS = ["new", "support", "revise", "retire"] as const;
export type CandidateAction = (typeof CANDIDATE_ACTIONS)[number];

export interface Note {
	kind: NoteKind;
	project?: string;
	when?: string;
	status: NoteStatus;
	seen: string[];
	updated?: string;
	/** Frontmatter keys this format does not own, kept so hand-added fields survive a rewrite. */
	extra: Record<string, unknown>;
	body: string;
}

export interface Evidence {
	host: string;
	date: string;
	session: string;
	entry: string;
	paraphrase: string;
}

export interface Candidate {
	action: CandidateAction;
	target?: string;
	targetSha256?: string;
	created?: string;
	evidence: Evidence[];
	rationale: string;
	/** The proposed note in full, for `new` and `revise`. */
	note?: Note;
}

export type Parsed<K extends string, T> = ({ ok: true } & Record<K, T>) | { ok: false; error: string };

const NOTE_KEYS = ["kind", "project", "when", "status", "seen", "updated"];
const EVIDENCE_LINE = /^(\S+) (\d{4}-\d{2}-\d{2}) (\S+) (\S+): (\S.*)$/;

export function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

export function slugify(text: string): string {
	return (
		text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 60)
			.replace(/-+$/, "") || "note"
	);
}

/** Splits off the first `---` frontmatter block; the body is everything after it, verbatim. */
export function splitFrontmatter(text: string): { data: Record<string, unknown>; body: string } | { error: string } {
	const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
	if (!match) return { error: "frontmatter: missing --- block at the start" };
	let data: unknown;
	try {
		data = parseYaml(match[1] ?? "");
	} catch (error) {
		return { error: `frontmatter: ${(error as Error).message.split("\n")[0]}` };
	}
	if (data === null || data === undefined) data = {};
	if (typeof data !== "object" || Array.isArray(data)) return { error: "frontmatter: expected key: value pairs" };
	return { data: data as Record<string, unknown>, body: text.slice(match[0].length) };
}

function asString(value: unknown): string | undefined {
	if (typeof value === "string") return value.trim() || undefined;
	if (value instanceof Date) return value.toISOString().slice(0, 10);
	if (typeof value === "number") return String(value);
	return undefined;
}

function stringList(value: unknown, field: string): string[] | string {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) return `${field}: expected a list`;
	const items = value.map(asString);
	if (items.some((item) => item === undefined)) return `${field}: every item must be a line of text`;
	return items as string[];
}

export function parseNote(text: string): Parsed<"note", Note> {
	const split = splitFrontmatter(text);
	if ("error" in split) return { ok: false, error: split.error };
	const { data, body } = split;
	const kind = data.kind;
	if (!NOTE_KINDS.includes(kind as NoteKind)) return { ok: false, error: `kind: expected one of ${NOTE_KINDS.join(", ")}` };
	const status = data.status ?? "active";
	if (!NOTE_STATUSES.includes(status as NoteStatus)) return { ok: false, error: `status: expected active or retired, got ${String(status)}` };
	const projectRaw = asString(data.project);
	if (kind === "project" && !projectRaw) return { ok: false, error: "project: required for project notes" };
	const when = asString(data.when);
	if (kind === "situational" && !when) return { ok: false, error: "when: required for situational notes" };
	const seen = stringList(data.seen, "seen");
	if (typeof seen === "string") return { ok: false, error: seen };
	const note: Note = { kind: kind as NoteKind, status: status as NoteStatus, seen, extra: {}, body };
	if (projectRaw) note.project = normalizeRemote(projectRaw);
	if (when) note.when = when;
	const updated = asString(data.updated);
	if (updated) note.updated = updated;
	for (const [key, value] of Object.entries(data)) if (!NOTE_KEYS.includes(key)) note.extra[key] = value;
	return { ok: true, note };
}

export function serializeNote(note: Note): string {
	const data: Record<string, unknown> = { kind: note.kind };
	if (note.project) data.project = note.project;
	if (note.when) data.when = note.when;
	data.status = note.status;
	if (note.seen.length > 0) data.seen = note.seen;
	if (note.updated) data.updated = note.updated;
	Object.assign(data, note.extra);
	return `---\n${stringifyYaml(data).trimEnd()}\n---\n${note.body}`;
}

/** Note paths are relative to the memory root and must stay inside `notes/`. */
export function validNotePath(path: string): boolean {
	return /^notes\/[^\0]+\.md$/.test(path) && !path.split("/").some((part) => part === ".." || part === "." || part === "");
}

export function notePath(note: Pick<Note, "kind" | "project">, slug: string): string {
	return note.kind === "project" ? `notes/project/${note.project}/${slug}.md` : `notes/${note.kind}/${slug}.md`;
}

export function formatEvidence(e: Evidence): string {
	return `${e.host} ${e.date} ${e.session} ${e.entry}: ${e.paraphrase}`;
}

function parseEvidence(value: unknown): Evidence[] | string {
	const lines = stringList(value, "evidence");
	if (typeof lines === "string") return lines;
	if (lines.length === 0) return "evidence: at least one line is required";
	const evidence: Evidence[] = [];
	for (const line of lines) {
		const m = EVIDENCE_LINE.exec(line);
		if (!m) return `evidence: expected "host date session-id entry-id: paraphrase", got "${line}"`;
		evidence.push({ host: m[1]!, date: m[2]!, session: m[3]!, entry: m[4]!, paraphrase: m[5]!.trim() });
	}
	return evidence;
}

export function parseCandidate(text: string): Parsed<"candidate", Candidate> {
	const split = splitFrontmatter(text);
	if ("error" in split) return { ok: false, error: split.error };
	const { data, body } = split;
	const action = data.action;
	if (!CANDIDATE_ACTIONS.includes(action as CandidateAction)) return { ok: false, error: `action: expected one of ${CANDIDATE_ACTIONS.join(", ")}` };
	const target = asString(data.target);
	if (action !== "new" && !target) return { ok: false, error: `target: required for action ${String(action)}` };
	if (target && !validNotePath(target)) return { ok: false, error: `target: ${target} is not a note path under notes/` };
	const targetSha256 = asString(data.target_sha256);
	if (targetSha256 && !/^[0-9a-f]{64}$/.test(targetSha256)) return { ok: false, error: "target_sha256: expected 64 hex characters" };
	const evidence = parseEvidence(data.evidence);
	if (typeof evidence === "string") return { ok: false, error: evidence };
	const rationale = asString(data.rationale);
	if (!rationale) return { ok: false, error: "rationale: required" };
	const candidate: Candidate = { action: action as CandidateAction, evidence, rationale };
	if (target) candidate.target = target;
	if (targetSha256) candidate.targetSha256 = targetSha256;
	const created = asString(data.created);
	if (created) candidate.created = created;
	if (action === "new" || action === "revise") {
		if (!body.trim()) return { ok: false, error: `note: action ${action} needs the proposed note in the body` };
		const note = parseNote(body.replace(/^\s*\n/, ""));
		if (!note.ok) return { ok: false, error: `note: ${note.error}` };
		candidate.note = note.note;
	}
	return { ok: true, candidate };
}

export function serializeCandidate(candidate: Candidate): string {
	const data: Record<string, unknown> = { action: candidate.action };
	if (candidate.target) data.target = candidate.target;
	if (candidate.targetSha256) data.target_sha256 = candidate.targetSha256;
	if (candidate.created) data.created = candidate.created;
	data.evidence = candidate.evidence.map(formatEvidence);
	data.rationale = candidate.rationale;
	const head = `---\n${stringifyYaml(data).trimEnd()}\n---\n`;
	return candidate.note ? head + serializeNote(candidate.note) : head;
}

export function normalizeRemote(remote: string): string {
	return remote
		.trim()
		.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
		.replace(/^[^@/]+@/, "")
		.replace(/^([^/:]+):(\d+\/)?/, (_all, host: string) => `${host}/`)
		.replace(/\/+$/, "")
		.replace(/\.git$/, "")
		.replace(/\/+$/, "")
		.toLowerCase();
}

export interface NoteFile {
	/** Relative to the memory root, with forward slashes. */
	path: string;
	note: Note;
	text: string;
}

/** Reads the `.md` notes directly in one folder; invalid notes are skipped with a warning naming the file. */
export async function readNotes(memoryRoot: string, relDir: string): Promise<{ notes: NoteFile[]; warnings: string[] }> {
	let names: string[];
	try {
		names = (await readdir(join(memoryRoot, relDir))).filter((name) => name.endsWith(".md")).sort();
	} catch {
		return { notes: [], warnings: [] };
	}
	const notes: NoteFile[] = [];
	const warnings: string[] = [];
	for (const name of names) {
		const path = `${relDir}/${name}`;
		let text: string;
		try {
			text = await readFile(join(memoryRoot, path), "utf8");
		} catch (error) {
			warnings.push(`${path}: ${(error as Error).message}`);
			continue;
		}
		const parsed = parseNote(text);
		if (parsed.ok) notes.push({ path, note: parsed.note, text });
		else warnings.push(`${path}: skipped, ${parsed.error}`);
	}
	return { notes, warnings };
}
