import { asString, frontmatter, type Parsed, splitFrontmatter, stringList } from "./frontmatter.ts";
import { type Idea, ideaFields, parseIdeaFields } from "./idea-file.ts";
import { validBasisPath, validIdeaPath, validNotePath } from "./memory.ts";
import { type Note, parseNote, serializeNote } from "./note.ts";

export const CANDIDATE_ACTIONS = ["new", "support", "revise", "retire", "merge", "idea", "idea-revise", "idea-close"] as const;
export type CandidateAction = (typeof CANDIDATE_ACTIONS)[number];

/** How `idea-close` closes an idea: done (the change exists already) or dropped. */
export const IDEA_CLOSES = ["done", "dropped"] as const;
export type IdeaClose = (typeof IDEA_CLOSES)[number];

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

const EVIDENCE_LINE = /^(\S+) (\d{4}-\d{2}-\d{2}) (\S+) (\S+): (\S.*)$/;

export function formatEvidence(e: Evidence): string {
	return `${e.host} ${e.date} ${e.session} ${e.entry}: ${e.paraphrase}`;
}

/** The note's `seen` line for one piece of evidence: host, session date and session ID. */
export function seenLine(e: Evidence): string {
	return `${e.host} ${e.date} ${e.session}`;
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
	return `${frontmatter(head)}${body.join("\n")}\n`;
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
	const head = `${frontmatter(data)}`;
	if (candidate.idea) return head + candidate.idea.body;
	return candidate.note ? head + serializeNote(candidate.note) : head;
}
