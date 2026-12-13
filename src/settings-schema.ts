import { expandHome } from "./paths.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return THINKING_LEVELS.includes(value as ThinkingLevel);
}

export function isModelRef(value: unknown): value is string {
	return typeof value === "string" && /^[^\s/]+\/\S+$/.test(value);
}

export function shortHost(name: string): string {
	return (name.split(".")[0] ?? name).replace(/[^A-Za-z0-9_-]/g, "-") || "host";
}

/** A pi package source, as `pi install` takes it, rather than a path. */
export function isPackageSource(entry: string): boolean {
	return /^(npm|git|github|http|https|ssh):/.test(entry);
}

export const NUMERIC_DEFAULTS = {
	budgetBytes: 16 * 1024,
	toolResultCap: 2 * 1024,
	maxSessionsPerDream: 20,
	maxDreamBytes: 1.5 * 1024 * 1024,
	workerTimeoutMinutes: 30,
	maxCandidatesPerDream: 20,
	keepRuns: 10,
	/** Transcript bytes per digest worker; about a quarter of that in tokens. */
	digestBatchBytes: 400_000,
	digestConcurrency: 3,
	/** A session changed more recently is still in use; dreaming it now would redo it once it grows. */
	minIdleMinutes: 120,
};
export type NumericKey = keyof typeof NUMERIC_DEFAULTS;
export const NUMERIC_KEYS = Object.keys(NUMERIC_DEFAULTS) as NumericKey[];
export const DEFAULT_SKIP_PREFIXES = ["agent_team "];

export const BUILDER_GIT = ["read", "full"] as const;
export const BUILDER_FINISH = ["leave", "commit"] as const;

/** The `builder` section: how `/dream-build` runs its worker. */
export interface BuilderConfig {
	/** Unset means the session's model, not the dream's, which may be a cheaper one. */
	model?: string;
	thinking?: ThinkingLevel;
	/** Package sources, paths or `builtin:<name>`; resolved when a build starts. The builder gets every tool they register. */
	extensions: string[];
	/** The user's own style or rules for the builder, instead of their AGENTS.md. */
	contextFiles: string[];
	bash: boolean;
	git: (typeof BUILDER_GIT)[number];
	gh: boolean;
	finish: (typeof BUILDER_FINISH)[number];
	/** A repository root or target folder to the command that checks a build there. */
	checks: Record<string, string>;
	timeoutMinutes: number;
	/** Build folders kept; older ones go, except those whose idea is still built. */
	keepBuilds: number;
}

export const BUILDER_DEFAULTS = { bash: true, git: "read", gh: false, finish: "leave", timeoutMinutes: 30, keepBuilds: 20 } as const;

/** What the top level of settings.json can set, as read; anything unset takes its default in the config. */
export interface Settings extends Partial<Record<NumericKey, number>> {
	model?: string;
	thinking?: ThinkingLevel;
	host?: string;
	workerExtensions?: string[];
	skipSessionNamePrefixes?: string[];
	sessionsDir?: string;
	privatePaths?: string[];
	publicPaths?: string[];
	privateMemory?: string;
}

/** How the `/dream config` menu edits a setting. */
export type MenuKind = "model" | "thinking" | "number" | "text" | "list" | "extensions" | "sources" | "choice" | "json";

/** One key of settings.json: how it is read, what a bad value warns, and how the menu shows and edits it. */
export interface Setting<T> {
	/** The value as stored, or undefined when it is wrong. */
	parse: (value: unknown, home: string) => T | undefined;
	/** The warning for a bad value reads `<key> must <expected>, using <instead>`. */
	expected: string;
	instead: string;
	menu: MenuKind;
	/** What the setting means when it is not set, as the menu shows it. */
	fallback: string;
	/** For a choice: the values to pick from. */
	values?: readonly unknown[];
	/** Saving drops a value equal to this, so settings.json keeps only what the user changed. */
	default?: unknown;
}

export type SettingsTable<T> = { [K in keyof T]-?: Setting<NonNullable<T[K]>> };

/** Any settings table, as the menu walks it. */
export type AnySettingsTable = Readonly<Record<string, Setting<unknown>>>;

const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string");

const oneOf =
	<T extends string>(values: readonly T[]) =>
	(value: unknown): T | undefined =>
		values.includes(value as T) ? (value as T) : undefined;

const positiveInteger = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined);

const isFolderCommands = (value: unknown): value is Record<string, string> =>
	!!value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every((command) => typeof command === "string" && command.trim() !== "");

/** A package source or `builtin:` entry stays as written; a path gets `~` expanded. */
function expandExtension(entry: string, home: string): string {
	return isPackageSource(entry) || entry.startsWith("builtin:") ? entry : expandHome(entry, home);
}

/** A path typed as text, `~` expanded. */
const path = (v: unknown, home: string) => (typeof v === "string" && v.trim() ? expandHome(v.trim(), home) : undefined);

const folders = (v: unknown, home: string) => (Array.isArray(v) && v.every((p) => typeof p === "string" && p.trim() !== "") ? v.map((p: string) => expandHome(p.trim(), home)) : undefined);

function numeric(key: NumericKey): Setting<number> {
	const value = NUMERIC_DEFAULTS[key];
	return { parse: positiveInteger, expected: "be a positive integer", instead: String(value), menu: "number", fallback: String(value), default: value };
}

/** The top-level settings in menu order; `hostname` is this host's, the default for `host`. */
export function topSettings(hostname: string): SettingsTable<Settings> {
	const host = shortHost(hostname);
	return {
		model: { parse: (v) => (isModelRef(v) ? v : undefined), expected: "look like provider/model", instead: "the session model", menu: "model", fallback: "the session's model" },
		thinking: { parse: oneOf(THINKING_LEVELS), expected: `be one of ${THINKING_LEVELS.join(", ")}`, instead: "pi's default", menu: "thinking", fallback: "pi's default" },
		host: { parse: (v) => (typeof v === "string" ? shortHost(v) : undefined), expected: "be text", instead: host, menu: "text", fallback: host },
		budgetBytes: numeric("budgetBytes"),
		toolResultCap: numeric("toolResultCap"),
		maxSessionsPerDream: numeric("maxSessionsPerDream"),
		maxDreamBytes: numeric("maxDreamBytes"),
		workerTimeoutMinutes: numeric("workerTimeoutMinutes"),
		maxCandidatesPerDream: numeric("maxCandidatesPerDream"),
		keepRuns: numeric("keepRuns"),
		digestBatchBytes: numeric("digestBatchBytes"),
		digestConcurrency: numeric("digestConcurrency"),
		minIdleMinutes: numeric("minIdleMinutes"),
		workerExtensions: { parse: (v, home) => (isStringList(v) ? v.map((p) => expandHome(p, home)) : undefined), expected: "be a list of paths", instead: "none", menu: "extensions", fallback: "none" },
		skipSessionNamePrefixes: {
			parse: (v) => (isStringList(v) ? v : undefined),
			expected: "be a list of strings",
			instead: "the default",
			menu: "list",
			fallback: DEFAULT_SKIP_PREFIXES.map((p) => JSON.stringify(p)).join(", "),
			default: DEFAULT_SKIP_PREFIXES,
		},
		sessionsDir: { parse: path, expected: "be a path", instead: "pi's sessions folder", menu: "text", fallback: "pi's sessions folder" },
		privatePaths: { parse: folders, expected: "be a list of folders", instead: "none", menu: "list", fallback: "none; every session is shared" },
		publicPaths: { parse: folders, expected: "be a list of folders", instead: "none", menu: "list", fallback: "none" },
		privateMemory: { parse: path, expected: "be a path", instead: "<dream dir>/private-memory", menu: "text", fallback: "<dream dir>/private-memory" },
	};
}

/** The `builder` section's settings in menu order. */
export const BUILDER_SETTINGS: SettingsTable<BuilderConfig> = {
	model: { parse: (v) => (isModelRef(v) ? v : undefined), expected: "be provider/model", instead: "the default", menu: "model", fallback: "the session's model" },
	thinking: { parse: oneOf(THINKING_LEVELS), expected: `be one of ${THINKING_LEVELS.join(", ")}`, instead: "the default", menu: "thinking", fallback: "pi's default" },
	extensions: { parse: (v, home) => (isStringList(v) ? v.map((e) => expandExtension(e, home)) : undefined), expected: "be a list of package sources or paths", instead: "the default", menu: "sources", fallback: "none" },
	contextFiles: { parse: (v, home) => (isStringList(v) ? v.map((p) => expandHome(p, home)) : undefined), expected: "be a list of paths", instead: "the default", menu: "list", fallback: "none" },
	bash: { parse: (v) => (typeof v === "boolean" ? v : undefined), expected: "be true or false", instead: "the default", menu: "choice", values: [true, false], fallback: String(BUILDER_DEFAULTS.bash), default: BUILDER_DEFAULTS.bash },
	git: { parse: oneOf(BUILDER_GIT), expected: `be ${BUILDER_GIT.join(" or ")}`, instead: "the default", menu: "choice", values: BUILDER_GIT, fallback: BUILDER_DEFAULTS.git, default: BUILDER_DEFAULTS.git },
	gh: { parse: (v) => (typeof v === "boolean" ? v : undefined), expected: "be true or false", instead: "the default", menu: "choice", values: [false, true], fallback: String(BUILDER_DEFAULTS.gh), default: BUILDER_DEFAULTS.gh },
	finish: { parse: oneOf(BUILDER_FINISH), expected: `be ${BUILDER_FINISH.join(" or ")}`, instead: "the default", menu: "choice", values: BUILDER_FINISH, fallback: BUILDER_DEFAULTS.finish, default: BUILDER_DEFAULTS.finish },
	checks: {
		parse: (v, home) => (isFolderCommands(v) ? Object.fromEntries(Object.entries(v).map(([root, command]) => [expandHome(root, home), command])) : undefined),
		expected: "be an object of folder to command",
		instead: "the default",
		menu: "json",
		fallback: "none",
	},
	timeoutMinutes: { parse: positiveInteger, expected: "be a positive integer", instead: "the default", menu: "number", fallback: String(BUILDER_DEFAULTS.timeoutMinutes), default: BUILDER_DEFAULTS.timeoutMinutes },
	keepBuilds: { parse: positiveInteger, expected: "be a positive integer", instead: "the default", menu: "number", fallback: String(BUILDER_DEFAULTS.keepBuilds), default: BUILDER_DEFAULTS.keepBuilds },
};

/**
 * Reads one section of settings.json against its table: each known key parsed, each bad value and
 * unknown key warned about with `prefix` (`builder.` for the section) before its name.
 */
export function readSettings<T>(table: SettingsTable<T>, raw: Record<string, unknown>, where: { file: string; prefix: string; home: string }, warnings: string[]): Partial<T> {
	const out: Record<string, unknown> = {};
	const specs = table as Record<string, Setting<unknown> | undefined>;
	for (const [key, value] of Object.entries(raw)) {
		const spec = Object.hasOwn(specs, key) ? specs[key] : undefined;
		if (!spec) {
			warnings.push(`${where.file}: unknown key ${where.prefix}${key} is ignored`);
			continue;
		}
		if (value === undefined) continue;
		const parsed = spec.parse(value, where.home);
		if (parsed === undefined) warnings.push(`${where.file}: ${where.prefix}${key} must ${spec.expected}, using ${spec.instead}`);
		else out[key] = parsed;
	}
	return out as Partial<T>;
}

/** True when saving would drop the value: it equals the setting's default. */
export function isDefault(spec: Setting<unknown> | undefined, value: unknown): boolean {
	return spec?.default !== undefined && JSON.stringify(value) === JSON.stringify(spec.default);
}
