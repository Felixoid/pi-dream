import { asString, frontmatter, type Parsed, splitFrontmatter, stringList } from "./frontmatter.ts";
import { normalizeRemote } from "./project.ts";

export const NOTE_KINDS = ["core", "situational", "project"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

export const NOTE_STATUSES = ["active", "retired"] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];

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

const NOTE_KEYS = ["kind", "project", "when", "status", "seen", "updated"];

/** `project:` holds one key or a list; returns the normalized keys or an error. */
export function parseProjects(value: unknown): string[] | string {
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
	return `${frontmatter(data)}${note.body}`;
}

/** A project key is a normalized remote or home-relative folder, so every segment must be a plain name. */
export function validProjectKey(key: string): boolean {
	return !key.includes("\\") && key.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** A note keeps only its newest `seen` lines; older evidence adds little once a lesson is established. */
export const MAX_SEEN = 10;

/** The union of `seen` lists: the {@link MAX_SEEN} newest by session date, oldest first. */
export function mergeSeen(...lists: string[][]): string[] {
	const date = (line: string) => line.split(" ")[1] ?? "";
	const lines = [...new Set(lists.flat())].sort((a, b) => date(a).localeCompare(date(b)));
	return lines.slice(-MAX_SEEN);
}
