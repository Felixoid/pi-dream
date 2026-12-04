import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export const NOTE_KINDS = ["core", "situational", "project"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
export const NOTE_STATUSES = ["active", "retired"] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];
export const CANDIDATE_ACTIONS = ["new", "support", "revise", "retire", "merge"] as const;
export type CandidateAction = (typeof CANDIDATE_ACTIONS)[number];

export interface Note {
	kind: NoteKind;
	/** Repositories a project note applies to; serialized as `project:`, a single key or a list. */
	projects?: string[];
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

export interface MergeSource {
	path: string;
	/** Hash of the source when the dream read it. */
	sha256?: string;
}

export interface Candidate {
	action: CandidateAction;
	/** Where the note goes; for `merge`, defaults to the first source. */
	target?: string;
	targetSha256?: string;
	/** For `merge`: the notes combined into one; every source but the target is retired. */
	sources?: MergeSource[];
	created?: string;
	evidence: Evidence[];
	rationale: string;
	/** The proposed note in full, for `new`, `revise` and `merge`. */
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
		data = parseYaml(match[1] ?? "", { schema: "failsafe" });
	} catch (error) {
		return { error: `frontmatter: ${(error as Error).message.split("\n")[0]}` };
	}
	if (data === null || data === undefined) data = {};
	if (typeof data !== "object" || Array.isArray(data)) return { error: "frontmatter: expected key: value pairs" };
	return { data: data as Record<string, unknown>, body: text.slice(match[0].length) };
}

/** Frontmatter is parsed with the failsafe schema, so every scalar arrives as a string. */
function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value.trim() || undefined : undefined;
}

function stringList(value: unknown, field: string): string[] | string {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) return `${field}: expected a list`;
	const items = value.map(asString);
	if (items.some((item) => item === undefined)) return `${field}: every item must be a line of text`;
	return items as string[];
}

/** `project:` holds one key or a list; returns the normalized keys or an error. */
function parseProjects(value: unknown): string[] | string {
	if (value === undefined) return [];
	const raw = Array.isArray(value) ? value.map(asString) : [asString(value)];
	if (raw.some((p) => p === undefined)) return "project: expected a project key or a list of them";
	const projects = [...new Set((raw as string[]).map(normalizeRemote))];
	const invalid = projects.find((p) => !validProjectKey(p));
	return invalid ? `project: ${invalid} is not a valid project key` : projects;
}

export function parseNote(text: string): Parsed<"note", Note> {
	const split = splitFrontmatter(text);
	if ("error" in split) return { ok: false, error: split.error };
	const { data, body } = split;
	const kind = data.kind;
	if (!NOTE_KINDS.includes(kind as NoteKind)) return { ok: false, error: `kind: expected one of ${NOTE_KINDS.join(", ")}` };
	const status = data.status ?? "active";
	if (!NOTE_STATUSES.includes(status as NoteStatus)) return { ok: false, error: `status: expected active or retired, got ${String(status)}` };
	const projects = parseProjects(data.project);
	if (typeof projects === "string") return { ok: false, error: projects };
	if (kind === "project" && projects.length === 0) return { ok: false, error: "project: required for project notes" };
	const when = asString(data.when);
	if ((kind === "situational" || kind === "project") && !when) return { ok: false, error: `when: required for ${String(kind)} notes` };
	const seen = stringList(data.seen, "seen");
	if (typeof seen === "string") return { ok: false, error: seen };
	const note: Note = { kind: kind as NoteKind, status: status as NoteStatus, seen, extra: {}, body };
	if (projects.length > 0) note.projects = projects;
	if (when) note.when = when;
	const updated = asString(data.updated);
	if (updated) note.updated = updated;
	for (const [key, value] of Object.entries(data)) if (!NOTE_KEYS.includes(key)) note.extra[key] = value;
	return { ok: true, note };
}

export function serializeNote(note: Note): string {
	const data: Record<string, unknown> = { kind: note.kind };
	if (note.projects?.length) data.project = note.projects.length === 1 ? note.projects[0] : note.projects;
	if (note.when) data.when = note.when;
	data.status = note.status;
	if (note.seen.length > 0) data.seen = note.seen;
	if (note.updated) data.updated = note.updated;
	Object.assign(data, note.extra);
	return `---\n${stringifyYaml(data, { lineWidth: 0 }).trimEnd()}\n---\n${note.body}`;
}

/** A project key is a normalized remote or home-relative folder, so every segment must be a plain name. */
export function validProjectKey(key: string): boolean {
	return !key.includes("\\") && key.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** Note paths are relative to the memory root and must stay inside `notes/`. */
export function validNotePath(path: string): boolean {
	return /^notes\/[^\0]+\.md$/.test(path) && !path.split("/").some((part) => part === ".." || part === "." || part === "");
}

export function notePath(note: Pick<Note, "kind">, slug: string): string {
	return `notes/${note.kind}/${slug}.md`;
}

/** The kind a note path implies; the inverse of notePath. */
export function pathKind(path: string): NoteKind {
	const folder = path.split("/")[1];
	return folder === "project" || folder === "situational" ? folder : "core";
}

export function formatEvidence(e: Evidence): string {
	return `${e.host} ${e.date} ${e.session} ${e.entry}: ${e.paraphrase}`;
}

/** The note's `seen` line for one piece of evidence: host, session date and session ID. */
export function seenLine(e: Evidence): string {
	return `${e.host} ${e.date} ${e.session}`;
}

/** A note keeps only its newest `seen` lines; older evidence adds little once a lesson is established. */
export const MAX_SEEN = 10;

/** The union of `seen` lists: the {@link MAX_SEEN} newest by session date, oldest first. */
export function mergeSeen(...lists: string[][]): string[] {
	const date = (line: string) => line.split(" ")[1] ?? "";
	const lines = [...new Set(lists.flat())].sort((a, b) => date(a).localeCompare(date(b)));
	return lines.slice(-MAX_SEEN);
}

/** Candidate and rejected files are named `<date>-<slug>.md`; this returns the slug. */
export function stripDatePrefix(name: string): string {
	return name.replace(/\.md$/, "").replace(/^\d{4}-\d{2}-\d{2}-/, "");
}

/** What `rejected/` keeps of a turned-down candidate: no evidence, just enough for a dream not to propose it again. */
export function serializeRejected(candidate: Candidate, fields: { from: string; rejected: string; reason: string }): string {
	const head: Record<string, unknown> = { action: candidate.action };
	if (candidate.target) head.target = candidate.target;
	if (candidate.sources) head.sources = candidate.sources.map((s) => s.path);
	Object.assign(head, fields);
	const body = [`Rationale: ${candidate.rationale}`];
	const note = candidate.note;
	if (note) body.push("", "Proposed note:", ...(note.when ? [`when: ${note.when}`] : []), note.body.trim());
	return `---\n${stringifyYaml(head, { lineWidth: 0 }).trimEnd()}\n---\n${body.join("\n")}\n`;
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

const SHA256 = /^[0-9a-f]{64}$/;

function parseSources(value: unknown): MergeSource[] | string {
	if (!Array.isArray(value) || value.length < 2) return "sources: merge needs a list of at least two note paths";
	const sources: MergeSource[] = [];
	for (const item of value) {
		const raw: Record<string, unknown> = item && typeof item === "object" ? (item as Record<string, unknown>) : { path: item };
		const path = asString(raw.path);
		if (!path || !validNotePath(path)) return `sources: ${String(path)} is not a note path under notes/`;
		const sha = asString(raw.sha256);
		if (sha && !SHA256.test(sha)) return `sources: sha256 of ${path} must be 64 hex characters`;
		if (sources.some((s) => s.path === path)) return `sources: ${path} is listed twice`;
		sources.push(sha ? { path, sha256: sha } : { path });
	}
	return sources;
}

/** Target, its hash and merge sources; returns an error naming the field, or the parsed parts. */
function parseTargets(action: CandidateAction, data: Record<string, unknown>): Pick<Candidate, "target" | "targetSha256" | "sources"> | string {
	const parts: Pick<Candidate, "target" | "targetSha256" | "sources"> = {};
	if (action === "merge") {
		const sources = parseSources(data.sources);
		if (typeof sources === "string") return sources;
		parts.sources = sources;
	}
	const target = asString(data.target) ?? parts.sources?.[0]?.path;
	if (action !== "new" && !target) return `target: required for action ${action}`;
	if (target && !validNotePath(target)) return `target: ${target} is not a note path under notes/`;
	if (target) parts.target = target;
	const targetSha256 = asString(data.target_sha256);
	if (targetSha256 && !SHA256.test(targetSha256)) return "target_sha256: expected 64 hex characters";
	if (targetSha256) parts.targetSha256 = targetSha256;
	return parts;
}

export function parseCandidate(text: string): Parsed<"candidate", Candidate> {
	const split = splitFrontmatter(text);
	if ("error" in split) return { ok: false, error: split.error };
	const { data, body } = split;
	const action = data.action as CandidateAction;
	if (!CANDIDATE_ACTIONS.includes(action)) return { ok: false, error: `action: expected one of ${CANDIDATE_ACTIONS.join(", ")}` };
	const targets = parseTargets(action, data);
	if (typeof targets === "string") return { ok: false, error: targets };
	const evidence = parseEvidence(data.evidence);
	if (typeof evidence === "string") return { ok: false, error: evidence };
	const rationale = asString(data.rationale);
	if (!rationale) return { ok: false, error: "rationale: required" };
	const candidate: Candidate = { action, ...targets, evidence, rationale };
	const created = asString(data.created);
	if (created) candidate.created = created;
	if (action === "new" || action === "revise" || action === "merge") {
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
	if (candidate.sources) data.sources = candidate.sources.map((s) => (s.sha256 ? { path: s.path, sha256: s.sha256 } : { path: s.path }));
	if (candidate.created) data.created = candidate.created;
	data.evidence = candidate.evidence.map(formatEvidence);
	data.rationale = candidate.rationale;
	const head = `---\n${stringifyYaml(data, { lineWidth: 0 }).trimEnd()}\n---\n`;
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
