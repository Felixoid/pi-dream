import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml, YAMLParseError } from "yaml";

export const NOTE_KINDS = ["core", "situational", "project"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
export const NOTE_STATUSES = ["active", "retired"] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];
export const CANDIDATE_ACTIONS = ["new", "support", "revise", "retire", "merge", "idea", "idea-revise", "idea-close"] as const;
/** How `idea-close` closes an idea: done (the change exists already) or dropped. */
export const IDEA_CLOSES = ["done", "dropped"] as const;
export type IdeaClose = (typeof IDEA_CLOSES)[number];
export type CandidateAction = (typeof CANDIDATE_ACTIONS)[number];
export const IDEA_TARGETS = ["agents-rule", "skill", "prompt-template", "extension"] as const;
export type IdeaTarget = (typeof IDEA_TARGETS)[number];
export const IDEA_CHANGES = ["new", "revise", "retire"] as const;
export type IdeaChange = (typeof IDEA_CHANGES)[number];
export const IDEA_STATUSES = ["open", "built", "done", "dropped"] as const;
export type IdeaStatus = (typeof IDEA_STATUSES)[number];
export const BUILD_KINDS = ["worktree", "copy"] as const;
export type BuildKind = (typeof BUILD_KINDS)[number];
export const BUILD_CHECKS = ["passed", "failed", "none"] as const;
export type BuildCheck = (typeof BUILD_CHECKS)[number];

/** A proposed change to the user's tooling; pi-dream never applies it, the user or a later session does. */
export interface Idea {
	target: IdeaTarget;
	/** The skill, template or extension name, or the rule's subject; a new name for `new`. */
	name: string;
	change: IdeaChange;
	/** The target comes from a package; acting on it means drafting an issue or PR for its maintainers. */
	upstream: boolean;
	projects?: string[];
	/** Problem, change and how to check it helped, in markdown. */
	body: string;
}

/** One line naming an idea's change, target and name, as menus show it. */
export function ideaTitle(idea: Idea): string {
	const where = idea.projects?.length ? ` in ${idea.projects.join(", ")}` : "";
	return `${idea.change} ${idea.target} ${idea.name}${idea.upstream ? " (upstream)" : ""}${where}`;
}

/** An approved idea in `ideas/`, waiting for the user to act on it. */
export interface IdeaFile {
	status: IdeaStatus;
	idea: Idea;
	seen: string[];
	created?: string;
	updated?: string;
	/** Why it was dropped, or what changed when it was done. */
	reason?: string;
	/** Where `/dream-build` left its change; kept once the idea is done. */
	build?: IdeaBuild;
}

export interface IdeaBuild {
	kind: BuildKind;
	/** The build folder, with summary.md and the logs. */
	folder: string;
	checkout: string;
	/** For a copy: the live file or folder that Apply writes to. */
	target?: string;
	/** For a worktree: the repository, the build branch and the commit it started from. */
	repo?: string;
	branch?: string;
	base?: string;
	check: BuildCheck;
	/** Committed on the build branch, or for a copy applied to the live files. */
	landed: boolean;
	/** For a worktree: the change was merged into the user's own checkout, uncommitted. */
	applied?: boolean;
	date: string;
}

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
	/** The proposed tooling change, for `idea`; the revised one, for `idea-revise`. */
	idea?: Idea;
	/** `tidy` for a proposal from /dream tidy, which rests on memory files instead of transcripts. */
	origin?: "tidy";
	/** For a tidy candidate: the notes, ideas and rejected proposals it rests on, relative to the memory root. */
	basis?: string[];
	/** For `idea-revise` and `idea-close`: the idea file, and its hash when the dream read it. */
	file?: string;
	fileSha256?: string;
	/** For `idea-revise`: other open ideas it absorbs, closed as merged into `file`. */
	absorbs?: MergeSource[];
	/** For `idea-close`. */
	close?: IdeaClose;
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
		data = parseFrontmatterYaml(match[1] ?? "");
	} catch (error) {
		return { error: `frontmatter: ${(error as Error).message.split("\n")[0]}` };
	}
	if (data === null || data === undefined) data = {};
	if (typeof data !== "object" || Array.isArray(data)) return { error: "frontmatter: expected key: value pairs" };
	return { data: data as Record<string, unknown>, body: text.slice(match[0].length) };
}

type YamlValue = ReturnType<typeof parseYaml>;

const TOP_LEVEL_SCALAR = /^([A-Za-z_][\w-]*):[ \t]+(\S.*)$/;
const CONTINUATION = /^[ \t]+\S/;

/**
 * Rewrites the top-level `key: value` entry around line `index`, with its indented continuation
 * lines, as one double-quoted line; false when that entry has no inline value.
 */
function quoteScalarEntry(lines: string[], index: number): boolean {
	let start = index;
	while (start > 0 && CONTINUATION.test(lines[start] ?? "")) start--;
	const [, key, value] = TOP_LEVEL_SCALAR.exec(lines[start] ?? "") ?? [];
	if (!key || !value) return false;
	let end = start + 1;
	while (end < lines.length && CONTINUATION.test(lines[end] ?? "")) end++;
	const text = [value, ...lines.slice(start + 1, end)].map((line) => line.trim()).join(" ");
	lines.splice(start, end - start, `${key}: ${JSON.stringify(text)}`);
	return true;
}

/**
 * Models write values like `name: @scope/pkg`, `name: Rule 3: text` or `rationale: "Ask" first`
 * unquoted, which YAML rejects. Each failing top-level entry gets quoted and parsed again; any
 * other error is the original one.
 */
function parseFrontmatterYaml(source: string): YamlValue {
	const lines = source.split(/\r?\n/);
	let firstError: unknown;
	for (let attempt = 0; attempt <= lines.length; attempt++) {
		try {
			return parseYaml(lines.join("\n"), { schema: "failsafe" });
		} catch (error) {
			firstError ??= error;
			const index = error instanceof YAMLParseError ? (error.linePos?.[0].line ?? 0) - 1 : -1;
			if (index < 0 || !quoteScalarEntry(lines, index)) break;
		}
	}
	throw firstError;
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

/** A memory path under this prefix lives in the private memory, which never syncs; any other in the shared one. */
export const PRIVATE_PREFIX = "private/";

export function isPrivatePath(path: string): boolean {
	return path.startsWith(PRIVATE_PREFIX);
}

/** The path inside its own memory, without the private prefix. */
export function inOwnMemory(path: string): string {
	return isPrivatePath(path) ? path.slice(PRIVATE_PREFIX.length) : path;
}

/** The same path in the private memory, or in the shared one. */
export function inMemory(path: string, isPrivate: boolean): string {
	const own = inOwnMemory(path);
	return isPrivate ? PRIVATE_PREFIX + own : own;
}

/** Note paths are relative to their memory, optionally under `private/`, and must stay inside `notes/`. */
export function validNotePath(path: string): boolean {
	const own = inOwnMemory(path);
	return /^notes\/[^\0]+\.md$/.test(own) && !own.split("/").some((part) => part === ".." || part === "." || part === "");
}

export function validIdeaPath(path: string): boolean {
	return /^ideas\/[^/\0]+\.md$/.test(inOwnMemory(path));
}

/** A note, idea or rejected proposal a tidy candidate may rest on. */
export function validBasisPath(path: string): boolean {
	return validNotePath(path) || validIdeaPath(path) || /^rejected\/[^/\0]+\.md$/.test(inOwnMemory(path));
}

/** Where a note of this kind goes in the shared memory. */
export function notePath(note: Pick<Note, "kind">, slug: string): string {
	return `notes/${note.kind}/${slug}.md`;
}

/** Where a note of this kind goes next to `target`: the same slug, in the same memory. */
export function notePathBeside(note: Pick<Note, "kind">, target: string): string {
	const slug = inOwnMemory(target).split("/").at(-1)!.replace(/\.md$/, "");
	return inMemory(notePath(note, slug), isPrivatePath(target));
}

/** The kind a note path implies; the inverse of notePath. */
export function pathKind(path: string): NoteKind {
	const folder = inOwnMemory(path).split("/")[1];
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
	if (candidate.idea) Object.assign(head, ideaFields(candidate.idea));
	if (candidate.target) head.target = candidate.target;
	if (candidate.sources) head.sources = candidate.sources.map((s) => s.path);
	if (candidate.file) head.file = candidate.file;
	if (candidate.absorbs) head.absorbs = candidate.absorbs.map((a) => a.path);
	if (candidate.close) head.close = candidate.close;
	if (candidate.origin) head.origin = candidate.origin;
	if (candidate.basis) head.basis = candidate.basis;
	Object.assign(head, fields);
	const body = [`Rationale: ${candidate.rationale}`];
	const note = candidate.note;
	if (note) body.push("", "Proposed note:", ...(note.when ? [`when: ${note.when}`] : []), note.body.trim());
	if (candidate.idea) body.push("", "Proposed idea:", candidate.idea.body.trim());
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

type IdeaFileParts = Pick<Candidate, "file" | "fileSha256" | "absorbs" | "close">;

function parseAbsorbs(value: unknown, file: string): MergeSource[] | string {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) return "absorbs: expected a list of idea paths";
	const absorbs: MergeSource[] = [];
	for (const item of value) {
		const raw: Record<string, unknown> = item && typeof item === "object" ? (item as Record<string, unknown>) : { path: item };
		const path = asString(raw.path);
		if (!path || !validIdeaPath(path)) return `absorbs: ${String(path)} is not an idea path under ideas/`;
		if (path === file || absorbs.some((a) => a.path === path)) return `absorbs: ${path} is listed twice`;
		const sha = asString(raw.sha256);
		if (sha && !SHA256.test(sha)) return `absorbs: sha256 of ${path} must be 64 hex characters`;
		absorbs.push(sha ? { path, sha256: sha } : { path });
	}
	return absorbs;
}

/** The idea file `idea-revise` and `idea-close` change, its hash, what it absorbs and how it closes. */
function parseIdeaFileParts(action: "idea-revise" | "idea-close", data: Record<string, unknown>): IdeaFileParts | string {
	const file = asString(data.file);
	if (!file || !validIdeaPath(file)) return `file: ${action} needs the idea's path under ideas/`;
	const parts: IdeaFileParts = { file };
	const sha = asString(data.file_sha256);
	if (sha && !SHA256.test(sha)) return "file_sha256: expected 64 hex characters";
	if (sha) parts.fileSha256 = sha;
	if (action === "idea-revise") {
		const absorbs = parseAbsorbs(data.absorbs, file);
		if (typeof absorbs === "string") return absorbs;
		if (absorbs.length > 0) parts.absorbs = absorbs;
		return parts;
	}
	const close = asString(data.close);
	if (!IDEA_CLOSES.includes(close as IdeaClose)) return `close: expected one of ${IDEA_CLOSES.join(", ")}`;
	parts.close = close as IdeaClose;
	return parts;
}

/** A tidy candidate's origin and basis; an error, or the parts to add. */
function parseOrigin(data: Record<string, unknown>): Pick<Candidate, "origin" | "basis"> | string {
	const origin = asString(data.origin);
	if (origin === undefined) return {};
	if (origin !== "tidy") return "origin: expected tidy or nothing";
	const basis = stringList(data.basis, "basis");
	if (typeof basis === "string") return basis;
	if (basis.length === 0) return "basis: a tidy candidate names the notes, ideas or rejected proposals it rests on";
	const bad = basis.find((path) => !validBasisPath(path));
	if (bad) return `basis: ${bad} is not a note, idea or rejected path`;
	return { origin, basis };
}

/** Target, its hash and merge sources; returns an error naming the field, or the parsed parts. */
function parseTargets(action: CandidateAction, data: Record<string, unknown>): Pick<Candidate, "target" | "targetSha256" | "sources"> | string {
	const parts: Pick<Candidate, "target" | "targetSha256" | "sources"> = {};
	if (action === "merge") {
		const sources = parseSources(data.sources);
		if (typeof sources === "string") return sources;
		parts.sources = sources;
	}
	if (action === "idea" || action === "idea-revise" || action === "idea-close") return parts;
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
	const origin = parseOrigin(data);
	if (typeof origin === "string") return { ok: false, error: origin };
	const evidence = origin.origin === "tidy" && data.evidence === undefined ? [] : parseEvidence(data.evidence);
	if (typeof evidence === "string") return { ok: false, error: evidence };
	const rationale = asString(data.rationale);
	if (!rationale) return { ok: false, error: "rationale: required" };
	const fileParts = action === "idea-revise" || action === "idea-close" ? parseIdeaFileParts(action, data) : {};
	if (typeof fileParts === "string") return { ok: false, error: fileParts };
	const candidate: Candidate = { action, ...targets, ...fileParts, ...origin, evidence, rationale };
	const created = asString(data.created);
	if (created) candidate.created = created;
	if (action === "new" || action === "revise" || action === "merge") {
		if (!body.trim()) return { ok: false, error: `note: action ${action} needs the proposed note in the body` };
		const note = parseNote(body.replace(/^\s*\n/, ""));
		if (!note.ok) return { ok: false, error: `note: ${note.error}` };
		candidate.note = note.note;
	}
	if (action === "idea" || action === "idea-revise") {
		const idea = parseIdeaFields(data, body);
		if (typeof idea === "string") return { ok: false, error: idea };
		candidate.idea = idea;
	}
	return { ok: true, candidate };
}

/** The idea's own fields, shared by idea candidates and approved idea files. */
function parseIdeaFields(data: Record<string, unknown>, body: string): Idea | string {
	const target = asString(data.target);
	if (!IDEA_TARGETS.includes(target as IdeaTarget)) return `target: an idea targets one of ${IDEA_TARGETS.join(", ")}`;
	const name = asString(data.name);
	if (!name) return "name: required for an idea";
	const change = asString(data.change) ?? "revise";
	if (!IDEA_CHANGES.includes(change as IdeaChange)) return `change: expected one of ${IDEA_CHANGES.join(", ")}`;
	const upstream = asString(data.upstream) ?? "false";
	if (upstream !== "true" && upstream !== "false") return "upstream: expected true or false";
	const projects = parseProjects(data.project);
	if (typeof projects === "string") return projects;
	if (!body.trim()) return "idea: the body must say the problem, the change and how to check it";
	const idea: Idea = { target: target as IdeaTarget, name, change: change as IdeaChange, upstream: upstream === "true", body: body.replace(/^\s*\n/, "") };
	if (projects.length > 0) idea.projects = projects;
	return idea;
}

function ideaFields(idea: Idea): Record<string, unknown> {
	const data: Record<string, unknown> = { target: idea.target, name: idea.name, change: idea.change, upstream: String(idea.upstream) };
	if (idea.projects?.length) data.project = idea.projects.length === 1 ? idea.projects[0] : idea.projects;
	return data;
}

const KIND_KEYS = { worktree: ["repo", "branch", "base"], copy: ["target"] } as const;
const OPTIONAL_KEYS = ["target", "repo", "branch", "base"] as const;

function parseBuild(value: unknown): IdeaBuild | string {
	if (!value || typeof value !== "object" || Array.isArray(value)) return "build: expected a mapping";
	const data = value as Record<string, unknown>;
	const kind = asString(data.kind);
	if (!BUILD_KINDS.includes(kind as BuildKind)) return `build.kind: expected one of ${BUILD_KINDS.join(", ")}`;
	const check = asString(data.check);
	if (!BUILD_CHECKS.includes(check as BuildCheck)) return `build.check: expected one of ${BUILD_CHECKS.join(", ")}`;
	const landed = asString(data.landed);
	if (landed !== "true" && landed !== "false") return "build.landed: expected true or false";
	const required = ["folder", "checkout", "date", ...KIND_KEYS[kind as BuildKind]];
	const missing = required.find((key) => !asString(data[key]));
	if (missing) return `build.${missing}: required for a ${kind} build`;
	const folder = asString(data.folder) ?? "";
	const checkout = asString(data.checkout) ?? "";
	const date = asString(data.date) ?? "";
	const build: IdeaBuild = { kind: kind as BuildKind, folder, checkout, check: check as BuildCheck, landed: landed === "true", date };
	for (const key of OPTIONAL_KEYS) {
		const text = asString(data[key]);
		if (text) build[key] = text;
	}
	if (asString(data.applied) === "true") build.applied = true;
	return build;
}

function buildFields(build: IdeaBuild): Record<string, unknown> {
	const data: Record<string, unknown> = { kind: build.kind, folder: build.folder, checkout: build.checkout };
	for (const key of OPTIONAL_KEYS) if (build[key]) data[key] = build[key];
	return { ...data, check: build.check, landed: String(build.landed), ...(build.applied ? { applied: "true" } : {}), date: build.date };
}

export function parseIdeaFile(text: string): Parsed<"file", IdeaFile> {
	const split = splitFrontmatter(text);
	if ("error" in split) return { ok: false, error: split.error };
	const { data, body } = split;
	const status = asString(data.status) ?? "open";
	if (!IDEA_STATUSES.includes(status as IdeaStatus)) return { ok: false, error: `status: expected one of ${IDEA_STATUSES.join(", ")}` };
	const idea = parseIdeaFields(data, body);
	if (typeof idea === "string") return { ok: false, error: idea };
	const seen = stringList(data.seen, "seen");
	if (typeof seen === "string") return { ok: false, error: seen };
	const file: IdeaFile = { status: status as IdeaStatus, idea, seen };
	for (const key of ["created", "updated", "reason"] as const) {
		const value = asString(data[key]);
		if (value) file[key] = value;
	}
	if (data.build !== undefined) {
		const build = parseBuild(data.build);
		if (typeof build === "string") return { ok: false, error: build };
		file.build = build;
	}
	if (file.status === "built" && !file.build) return { ok: false, error: "build: required for a built idea" };
	return { ok: true, file };
}

export function serializeIdeaFile(file: IdeaFile): string {
	const data: Record<string, unknown> = { status: file.status, ...ideaFields(file.idea) };
	if (file.seen.length > 0) data.seen = file.seen;
	for (const key of ["created", "updated", "reason"] as const) if (file[key]) data[key] = file[key];
	if (file.build) data.build = buildFields(file.build);
	return `---\n${stringifyYaml(data, { lineWidth: 0 }).trimEnd()}\n---\n${file.idea.body}`;
}

/** `file`, its hash, `absorbs` and `close`, for idea-revise and idea-close. */
function ideaFileFields(candidate: Candidate): Record<string, unknown> {
	const data: Record<string, unknown> = {};
	if (candidate.file) data.file = candidate.file;
	if (candidate.fileSha256) data.file_sha256 = candidate.fileSha256;
	if (candidate.absorbs) data.absorbs = candidate.absorbs.map((a) => (a.sha256 ? { path: a.path, sha256: a.sha256 } : { path: a.path }));
	if (candidate.close) data.close = candidate.close;
	return data;
}

function tidyFields(candidate: Candidate): Record<string, unknown> {
	return candidate.origin ? { origin: candidate.origin, basis: candidate.basis ?? [] } : {};
}

export function serializeCandidate(candidate: Candidate): string {
	const data: Record<string, unknown> = { action: candidate.action };
	if (candidate.target) data.target = candidate.target;
	if (candidate.targetSha256) data.target_sha256 = candidate.targetSha256;
	if (candidate.sources) data.sources = candidate.sources.map((s) => (s.sha256 ? { path: s.path, sha256: s.sha256 } : { path: s.path }));
	Object.assign(data, ideaFileFields(candidate));
	if (candidate.idea) Object.assign(data, ideaFields(candidate.idea));
	Object.assign(data, tidyFields(candidate));
	if (candidate.created) data.created = candidate.created;
	if (candidate.evidence.length > 0 || !candidate.origin) data.evidence = candidate.evidence.map(formatEvidence);
	data.rationale = candidate.rationale;
	const head = `---\n${stringifyYaml(data, { lineWidth: 0 }).trimEnd()}\n---\n`;
	if (candidate.idea) return head + candidate.idea.body;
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
