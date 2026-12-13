import { asString, frontmatter, type Parsed, splitFrontmatter, stringList } from "./frontmatter.ts";
import { parseProjects } from "./note.ts";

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

/** The idea's own fields, shared by idea candidates and approved idea files. */
export function parseIdeaFields(data: Record<string, unknown>, body: string): Idea | string {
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

export function ideaFields(idea: Idea): Record<string, unknown> {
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
	return `${frontmatter(data)}${file.idea.body}`;
}
