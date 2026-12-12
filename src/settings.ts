import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import {
	BUILDER_DEFAULTS,
	BUILDER_FINISH,
	BUILDER_GIT,
	DEFAULT_SKIP_PREFIXES,
	type Environment,
	expandHome,
	isModelRef,
	isPackageSource,
	loadConfig,
	NUMERIC_DEFAULTS,
	type NumericKey,
	privateMemoryProblem,
	readConfigFile,
	resolveDirs,
	shortHost,
	THINKING_LEVELS,
} from "./config.ts";
import type { ModelChoice } from "./completions.ts";
import { writeAtomic } from "./files.ts";
import { runMove } from "./migrate.ts";
import { searchableSelect } from "./pick.ts";
import { UNAVAILABLE_HINT } from "./worker-models.ts";

type Kind = "model" | "thinking" | "number" | "text" | "list" | "extensions" | "sources" | "choice" | "json" | "section";

interface Field {
	key: string;
	kind: Kind;
	/** What the setting means when it is not in settings.json. */
	fallback: string;
	/** For a choice: the values to pick from. */
	values?: readonly unknown[];
}

const RESET = "Reset to default";
const SET = "Set a value…";
const SAVE = "Save";
const MOVE_PRIVATE = "Move private content to the private memory…";
const CANCEL = "Cancel";
const BACK = "Back";

function fields(hostname: string | undefined): Field[] {
	return [
		{ key: "model", kind: "model", fallback: "the session's model" },
		{ key: "thinking", kind: "thinking", fallback: "pi's default" },
		{ key: "host", kind: "text", fallback: shortHost(hostname ?? osHostname()) },
		...Object.entries(NUMERIC_DEFAULTS).map(([key, value]) => ({ key, kind: "number" as const, fallback: String(value) })),
		{ key: "workerExtensions", kind: "extensions", fallback: "none" },
		{ key: "skipSessionNamePrefixes", kind: "list", fallback: DEFAULT_SKIP_PREFIXES.map((p) => JSON.stringify(p)).join(", ") },
		{ key: "sessionsDir", kind: "text", fallback: "pi's sessions folder" },
		{ key: "privatePaths", kind: "list", fallback: "none; every session is shared" },
		{ key: "publicPaths", kind: "list", fallback: "none" },
		{ key: "privateMemory", kind: "text", fallback: "<dream dir>/private-memory" },
		{ key: "builder", kind: "section", fallback: "defaults" },
	];
}

/** Extensions pi ships, offered in the builder's picker. */
const BUILTIN_EXTENSIONS = ["builtin:mcp", "builtin:codemode"];

const BUILDER_FIELDS: Field[] = [
	{ key: "model", kind: "model", fallback: "the session's model" },
	{ key: "thinking", kind: "thinking", fallback: "pi's default" },
	{ key: "extensions", kind: "sources", fallback: "none" },
	{ key: "contextFiles", kind: "list", fallback: "none" },
	{ key: "bash", kind: "choice", values: [true, false], fallback: String(BUILDER_DEFAULTS.bash) },
	{ key: "git", kind: "choice", values: BUILDER_GIT, fallback: BUILDER_DEFAULTS.git },
	{ key: "gh", kind: "choice", values: [false, true], fallback: String(BUILDER_DEFAULTS.gh) },
	{ key: "finish", kind: "choice", values: BUILDER_FINISH, fallback: BUILDER_DEFAULTS.finish },
	{ key: "checks", kind: "json", fallback: "none" },
	{ key: "timeoutMinutes", kind: "number", fallback: String(BUILDER_DEFAULTS.timeoutMinutes) },
	{ key: "keepBuilds", kind: "number", fallback: String(BUILDER_DEFAULTS.keepBuilds) },
];

function show(value: unknown): string {
	if (Array.isArray(value)) return value.map((v) => JSON.stringify(v)).join(", ");
	return String(value);
}

function line(field: Field, draft: Record<string, unknown>): string {
	const value = draft[field.key];
	if (field.kind === "section") {
		const changed = Object.keys(compactBuilder(value) ?? {}).length;
		return `${field.key}: ${changed > 0 ? `${changed} changed` : field.fallback} (opens its own menu)`;
	}
	if (field.kind === "json" && value !== undefined) return `${field.key}: ${JSON.stringify(value)}`;
	return value === undefined ? `${field.key}: ${field.fallback} (default)` : `${field.key}: ${show(value)}`;
}

/** Labels a model the worker cannot load, so picking it is a visible choice rather than a later failure. */
const UNAVAILABLE_MARK = " (not available to the worker)";

/** Lists the models the worker can use first, then the session's other models, marked. */
function modelOptions(models: readonly ModelChoice[], workerModels: ReadonlySet<string> | undefined): string[] {
	const refs = models.map((m) => `${m.provider}/${m.id}`);
	if (!workerModels) return refs;
	return [...refs.filter((r) => workerModels.has(r)), ...refs.filter((r) => !workerModels.has(r)).map((r) => r + UNAVAILABLE_MARK)];
}

const DONE = "Done";

/** Stored as `~/…` when under home, so one config works on hosts with the same layout. */
function tilde(path: string, home: string): string {
	if (path === home) return "~";
	return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** How one extension list is picked: the worker's takes paths, the builder's also package sources and built-ins. */
interface ExtensionList {
	title: string;
	add: string;
	prompt: string;
	prefill: string;
	/** Whether an entry is stored as typed rather than as a path that must exist. */
	asTyped: (entry: string) => boolean;
}

const WORKER_EXTENSIONS: ExtensionList = {
	title: "workerExtensions: extensions the worker loads, for providers it lacks",
	add: "Add a path…",
	prompt: "Extension path:",
	prefill: "~/.pi/agent/extensions/",
	asTyped: () => false,
};

const BUILDER_EXTENSIONS: ExtensionList = {
	title: "builder.extensions: what the builder loads; it gets every tool they register",
	add: "Add a package source or path…",
	prompt: "Package source (npm:…, git:…), builtin:<name> or path:",
	prefill: "npm:",
	asTyped: (entry) => isPackageSource(entry) || entry.startsWith("builtin:"),
};

/** A toggle list over the known extensions, plus any entry typed in; returns the chosen ones, or undefined to keep. */
async function pickExtensions(ctx: ExtensionContext, list: ExtensionList, current: unknown, candidates: readonly string[], home: string): Promise<unknown> {
	const stored = (entry: string) => (list.asTyped(entry) ? entry : tilde(expandHome(entry, home), home));
	const chosen = new Set((Array.isArray(current) ? (current as string[]) : []).map(stored));
	const known = candidates.map(stored);
	const reset = `${RESET} (none)`;
	for (;;) {
		const listed = [...known, ...[...chosen].filter((p) => !known.includes(p))];
		const rows = listed.map((p) => `${chosen.has(p) ? "[x]" : "[ ]"} ${p}`);
		const choice = await searchableSelect(ctx, `${list.title} (${chosen.size} selected)`, [reset, ...rows, list.add, DONE]);
		if (choice === undefined) return undefined;
		if (choice === reset) return null;
		if (choice === DONE) return chosen.size > 0 ? [...chosen] : null;
		if (choice === list.add) {
			const typed = (await ctx.ui.input(list.prompt, list.prefill))?.trim();
			if (!typed) continue;
			if (list.asTyped(typed) || existsSync(expandHome(typed, home))) chosen.add(stored(typed));
			else ctx.ui.notify(`pi-dream: ${typed} does not exist.`, "error");
			continue;
		}
		const path = listed[rows.indexOf(choice)];
		if (path === undefined) continue;
		if (chosen.has(path)) chosen.delete(path);
		else chosen.add(path);
	}
}

/** Asks for one setting's new value; undefined keeps it, null resets it to the default. */
async function pick(ctx: ExtensionContext, field: Field, current: unknown, models: readonly ModelChoice[], workerModels: ReadonlySet<string> | undefined, command = "/dream"): Promise<unknown> {
	const reset = `${RESET} (${field.fallback})`;
	if (field.kind === "model" || field.kind === "thinking") {
		const values = field.kind === "model" ? modelOptions(models, workerModels) : [...THINKING_LEVELS];
		const choice = await searchableSelect(ctx, `${field.key} (now ${current === undefined ? field.fallback : show(current)})`, [reset, ...values]);
		if (choice === undefined) return undefined;
		if (choice === reset) return null;
		if (!choice.endsWith(UNAVAILABLE_MARK)) return choice;
		const model = choice.slice(0, -UNAVAILABLE_MARK.length);
		ctx.ui.notify(`pi-dream: ${model} is ${UNAVAILABLE_HINT}; ${command} will refuse it until then.`, "warning");
		return model;
	}
	if (field.kind === "choice") {
		const values = field.values ?? [];
		const labels = values.map(show);
		const choice = await ctx.ui.select(`${field.key} (now ${current === undefined ? field.fallback : show(current)})`, [reset, ...labels]);
		if (choice === undefined) return undefined;
		return choice === reset ? null : values[labels.indexOf(choice)];
	}
	if (field.kind === "json") return editFolderCommands(ctx, field, current);
	const choice = await ctx.ui.select(`${field.key} (now ${current === undefined ? field.fallback : show(current)})`, [reset, SET]);
	if (choice === undefined) return undefined;
	if (choice === reset) return null;
	for (;;) {
		const text = (await ctx.ui.input(`${field.key}:`, current === undefined ? field.fallback : show(current)))?.trim();
		if (!text) return undefined;
		if (field.kind === "text") return text;
		if (field.kind === "list") return text.split(",").map((p) => p.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
		const n = Number(text);
		if (Number.isInteger(n) && n > 0) return n;
		ctx.ui.notify(`pi-dream: ${field.key} must be a positive whole number.`, "error");
	}
}

/** `builder.checks` as JSON in the editor: folder to command. An empty object resets it. */
async function editFolderCommands(ctx: ExtensionContext, field: Field, current: unknown): Promise<unknown> {
	let text = JSON.stringify(current ?? { "~/src/repo": "make test" }, null, 2);
	for (;;) {
		const edited = await ctx.ui.editor(`${field.key}: a folder (repository root or target) to the command that checks a build there`, text);
		if (edited === undefined) return undefined;
		try {
			const value: unknown = JSON.parse(edited);
			const entries = value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : undefined;
			if (entries?.every(([, command]) => typeof command === "string" && command.trim())) return entries.length > 0 ? value : null;
		} catch {
			// Shown below, with the text kept for another try.
		}
		ctx.ui.notify(`pi-dream: ${field.key} must be a JSON object of folder to command.`, "error");
		text = edited;
	}
}

/** Drops builder values equal to their default; undefined when nothing is left. */
function compactBuilder(section: unknown): Record<string, unknown> | undefined {
	if (!section || typeof section !== "object") return undefined;
	const defaults: Record<string, unknown> = BUILDER_DEFAULTS;
	const out = Object.fromEntries(Object.entries(section).filter(([key, value]) => value !== undefined && value !== defaults[key]));
	return Object.keys(out).length > 0 ? out : undefined;
}

/** Drops values equal to their default, so settings.json keeps only what the user changed. */
function compact(draft: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(draft)) {
		if (value === undefined) continue;
		if (key in NUMERIC_DEFAULTS && value === NUMERIC_DEFAULTS[key as NumericKey]) continue;
		if (key === "skipSessionNamePrefixes" && JSON.stringify(value) === JSON.stringify(DEFAULT_SKIP_PREFIXES)) continue;
		if (key === "builder") {
			const builder = compactBuilder(value);
			if (builder) out[key] = builder;
			continue;
		}
		out[key] = value;
	}
	return out;
}

/** The move sorts files by the private paths in effect, so changed ones must be saved first. */
async function moveFromMenu(ctx: ExtensionContext, environment: Environment, draft: Record<string, unknown>, saved: Record<string, unknown>): Promise<void> {
	const unsaved = (key: string) => JSON.stringify(draft[key] ?? []) !== JSON.stringify(saved[key] ?? []);
	if (unsaved("privatePaths") || unsaved("publicPaths")) {
		ctx.ui.notify("pi-dream: save the changed privatePaths and publicPaths first, then move.", "warning");
		return;
	}
	const config = loadConfig(environment).config;
	const problem = config.privatePaths.length > 0 ? privateMemoryProblem(config) : undefined;
	if (problem) ctx.ui.notify(`pi-dream: ${problem}`, "error");
	else await runMove(ctx, config);
}

/** `/dream config`: one menu of every setting, saved to settings.json only on Save. */
export interface SettingsSources {
	models: readonly ModelChoice[];
	workerModelsFor: (extensions: readonly string[]) => Promise<Set<string> | undefined>;
	/** Extensions found on this host, offered in the workerExtensions and builder.extensions pickers. */
	extensions: readonly string[];
	/** The package sources in pi's settings, offered in the builder.extensions picker. */
	packages: readonly string[];
	/** Where pi installed a package source for the user, or undefined. */
	installedPath: (source: string) => string | undefined;
}

function workerExtensionPaths(draft: Record<string, unknown>, home: string): string[] {
	return Array.isArray(draft.workerExtensions) ? (draft.workerExtensions as string[]).map((p) => expandHome(p, home)) : [];
}

/**
 * What the builder loads that can be listed without installing anything: workerExtensions, then
 * builder.extensions that are paths, built-ins or packages the user installed. A model from a
 * package not installed yet shows as unavailable until the first build installs it.
 */
function builderExtensionPaths(draft: Record<string, unknown>, section: Record<string, unknown>, sources: SettingsSources, home: string): string[] {
	const entries = Array.isArray(section.extensions) ? (section.extensions as string[]) : [];
	const loadable = entries.flatMap((entry) => {
		if (entry.startsWith("builtin:")) return [entry];
		if (!isPackageSource(entry)) return [expandHome(entry, home)];
		const installed = sources.installedPath(entry);
		return installed ? [installed] : [];
	});
	return [...new Set([...workerExtensionPaths(draft, home), ...loadable])];
}

/** The builder's own menu; changes go into the draft, which the main menu saves. */
async function runBuilderMenu(ctx: ExtensionContext, draft: Record<string, unknown>, sources: SettingsSources, home: string): Promise<void> {
	const section: Record<string, unknown> = draft.builder && typeof draft.builder === "object" ? { ...(draft.builder as Record<string, unknown>) } : {};
	const title = "pi-dream builder settings: how /dream-build runs its worker";
	for (;;) {
		const options = [...BUILDER_FIELDS.map((f) => line(f, section)), BACK];
		const choice = await searchableSelect(ctx, title, options);
		if (choice === undefined || choice === BACK) break;
		const field = BUILDER_FIELDS[options.indexOf(choice)];
		if (!field) continue;
		const value =
			field.kind === "sources"
				? await pickExtensions(ctx, BUILDER_EXTENSIONS, section[field.key], [...sources.packages, ...BUILTIN_EXTENSIONS, ...sources.extensions], home)
				: await pick(ctx, field, section[field.key], sources.models, field.kind === "model" ? await sources.workerModelsFor(builderExtensionPaths(draft, section, sources, home)) : undefined, "/dream-build");
		if (value === null) delete section[field.key];
		else if (value !== undefined) section[field.key] = value;
	}
	if (Object.keys(section).length > 0) draft.builder = section;
	else delete draft.builder;
}

export async function runSettings(ctx: ExtensionContext, environment: Environment, sources: SettingsSources): Promise<void> {
	const dirs = resolveDirs(environment);
	const warnings: string[] = [];
	const saved = readConfigFile(dirs.settingsFile, warnings);
	const draft: Record<string, unknown> = { ...saved };
	if (warnings.length > 0) ctx.ui.notify(["pi-dream:", ...warnings].join("\n"), "warning");
	const all = fields(environment.hostname);
	const title = [
		"pi-dream settings",
		`Dream dir: ${dirs.dreamDir} (${dirs.dreamDirSource === "default" ? "default; set PI_DREAM_DIR to change it" : `from ${dirs.dreamDirSource}`})`,
		`Memory: ${dirs.memoryRoot} (${dirs.memoryRootSource === "default" ? "default; set PI_DREAM_MEMORY to change it" : `from ${dirs.memoryRootSource}`})`,
		`Settings file: ${dirs.settingsFile}`,
	].join("\n");
	for (;;) {
		const options = [...all.map((f) => line(f, draft)), MOVE_PRIVATE, SAVE, CANCEL];
		const choice = await searchableSelect(ctx, title, options);
		if (choice === undefined || choice === CANCEL) {
			ctx.ui.notify("pi-dream: settings not changed.");
			return;
		}
		if (choice === MOVE_PRIVATE) {
			await moveFromMenu(ctx, environment, draft, saved);
			continue;
		}
		if (choice === SAVE) {
			if (draft.model !== undefined && !isModelRef(draft.model)) {
				ctx.ui.notify("pi-dream: model must look like provider/model.", "error");
				continue;
			}
			const builderModel = (draft.builder as Record<string, unknown> | undefined)?.model;
			if (builderModel !== undefined && !isModelRef(builderModel)) {
				ctx.ui.notify("pi-dream: builder.model must look like provider/model.", "error");
				continue;
			}
			await writeAtomic(dirs.settingsFile, `${JSON.stringify(compact(draft), null, 2)}\n`);
			ctx.ui.notify(`pi-dream: saved ${dirs.settingsFile}; it applies to the next /dream.`);
			return;
		}
		const field = all[options.indexOf(choice)];
		if (!field) continue;
		if (field.kind === "section") {
			await runBuilderMenu(ctx, draft, sources, dirs.home);
			continue;
		}
		const extensions = workerExtensionPaths(draft, dirs.home);
		const value =
			field.kind === "extensions"
				? await pickExtensions(ctx, WORKER_EXTENSIONS, draft[field.key], sources.extensions, dirs.home)
				: await pick(ctx, field, draft[field.key], sources.models, field.kind === "model" ? await sources.workerModelsFor(extensions) : undefined);
		if (value === null) delete draft[field.key];
		else if (value !== undefined) draft[field.key] = value;
	}
}
