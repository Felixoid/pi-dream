import { existsSync, readFileSync, renameSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir, hostname as osHostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isInside, realPath } from "./paths.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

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
const KNOWN_KEYS = new Set<string>(["host", "sessionsDir", "skipSessionNamePrefixes", "model", "thinking", "workerExtensions", "builder", "privatePaths", "publicPaths", "privateMemory", ...NUMERIC_KEYS]);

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

export interface DreamConfig extends Record<NumericKey, number> {
	/** Home folder; dot folders in it count as projects outside Git. */
	home: string;
	/** pi's agent dir; its AGENTS.md is the user's standing rules, given to the worker as context. */
	agentDir: string;
	dreamDir: string;
	memoryRoot: string;
	/** True when the memory root is the default one inside the dream dir, which pi-dream may create. */
	memoryRootIsDefault: boolean;
	/** Where lessons from private sessions live; never inside the shared memory, which syncs. */
	privateMemoryRoot: string;
	/** Sessions started inside one of these folders are private, unless a more specific public path holds them. */
	privatePaths: string[];
	publicPaths: string[];
	host: string;
	sessionsDir: string;
	/** Sessions whose name starts with one of these are subagent children with their own prompts, and are not dreamed. */
	skipSessionNamePrefixes: string[];
	/** The worker's model as `provider/model`; unset means the session's model. */
	model?: string;
	/** The worker's thinking level; unset means pi's default. */
	thinking?: ThinkingLevel;
	/** Extensions the worker loads, for providers it would otherwise lack; it loads no others. */
	workerExtensions: string[];
	builder: BuilderConfig;
}

export interface Environment {
	/** Defaults to pi's own agent dir; tests pass a temporary one. */
	agentDir?: string;
	home?: string;
	hostname?: string;
	env?: Record<string, string | undefined>;
}

export function expandHome(path: string, home: string): string {
	if (path === "~") return home;
	if (path.startsWith("~/")) return join(home, path.slice(2));
	return resolve(path);
}

export function shortHost(name: string): string {
	return (name.split(".")[0] ?? name).replace(/[^A-Za-z0-9_-]/g, "-") || "host";
}

/** The user's standing rules in pi's agent dir, in the order pi looks for them. */
const RULES_FILES = ["AGENTS.md", "CLAUDE.md"];

export function rulesFile(agentDir: string): string | undefined {
	return RULES_FILES.map((name) => join(agentDir, name)).find((path) => existsSync(path));
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return THINKING_LEVELS.includes(value as ThinkingLevel);
}

export function isModelRef(value: unknown): value is string {
	return typeof value === "string" && /^[^\s/]+\/\S+$/.test(value);
}

export interface Dirs {
	home: string;
	agentDir: string;
	dreamDir: string;
	memoryRoot: string;
	defaultMemory: string;
	settingsFile: string;
	/** Where each folder comes from: an env variable name, or "default". */
	dreamDirSource: string;
	memoryRootSource: string;
}

export function resolveDirs(environment: Environment = {}): Dirs {
	const home = environment.home ?? homedir();
	const env = environment.env ?? process.env;
	const fromEnv = (name: string) => (env[name] ? expandHome(env[name], home) : undefined);
	const agentDir = environment.agentDir ?? getAgentDir();
	const envDream = fromEnv("PI_DREAM_DIR");
	const dreamDir = envDream ?? join(agentDir, "dreams");
	const defaultMemory = join(dreamDir, "memory");
	const envMemory = fromEnv("PI_DREAM_MEMORY");
	return {
		home,
		agentDir,
		dreamDir,
		memoryRoot: envMemory ?? defaultMemory,
		defaultMemory,
		settingsFile: join(dreamDir, "settings.json"),
		dreamDirSource: envDream ? "PI_DREAM_DIR" : "default",
		memoryRootSource: envMemory ? "PI_DREAM_MEMORY" : "default",
	};
}

/** Up to v0.1.1 the settings were in config.json; moves it once and says what happened, or undefined. */
export function migrateSettingsFile(dirs: Dirs): string | undefined {
	const legacy = join(dirs.dreamDir, "config.json");
	if (!existsSync(legacy)) return undefined;
	if (existsSync(dirs.settingsFile)) return `${legacy} is ignored; the settings are in ${dirs.settingsFile}`;
	try {
		renameSync(legacy, dirs.settingsFile);
		return `moved ${legacy} to ${dirs.settingsFile}`;
	} catch (error) {
		return `could not move ${legacy} to ${dirs.settingsFile}: ${(error as Error).message}; using defaults`;
	}
}

export function readConfigFile(file: string, warnings: string[]): Record<string, unknown> {
	if (!existsSync(file)) return {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
		warnings.push(`${file}: expected a JSON object, using defaults`);
	} catch (error) {
		warnings.push(`${file}: ${(error as Error).message}, using defaults`);
	}
	return {};
}

const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string");

/** A pi package source, as `pi install` takes it, rather than a path. */
export function isPackageSource(entry: string): boolean {
	return /^(npm|git|github|http|https|ssh):/.test(entry);
}

/** A package source or `builtin:` entry stays as written; a path gets `~` expanded. */
function expandExtension(entry: string, home: string): string {
	return isPackageSource(entry) || entry.startsWith("builtin:") ? entry : expandHome(entry, home);
}

const oneOf =
	<T extends string>(values: readonly T[]) =>
	(value: unknown): T | undefined =>
		values.includes(value as T) ? (value as T) : undefined;

const isFolderCommands = (value: unknown): value is Record<string, string> =>
	!!value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every((command) => typeof command === "string" && command.trim() !== "");

const positiveInteger = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined);

interface BuilderField<K extends keyof BuilderConfig> {
	expected: string;
	/** The value as stored, or undefined when it is wrong. */
	parse: (value: unknown, home: string) => BuilderConfig[K] | undefined;
}

/** What each builder key accepts, and how it is stored. */
const BUILDER_FIELDS: { [K in keyof BuilderConfig]-?: BuilderField<K> } = {
	model: { expected: "provider/model", parse: (v) => (isModelRef(v) ? v : undefined) },
	thinking: { expected: `one of ${THINKING_LEVELS.join(", ")}`, parse: oneOf(THINKING_LEVELS) },
	extensions: { expected: "a list of package sources or paths", parse: (v, home) => (isStringList(v) ? v.map((e) => expandExtension(e, home)) : undefined) },
	contextFiles: { expected: "a list of paths", parse: (v, home) => (isStringList(v) ? v.map((p) => expandHome(p, home)) : undefined) },
	bash: { expected: "true or false", parse: (v) => (typeof v === "boolean" ? v : undefined) },
	git: { expected: BUILDER_GIT.join(" or "), parse: oneOf(BUILDER_GIT) },
	gh: { expected: "true or false", parse: (v) => (typeof v === "boolean" ? v : undefined) },
	finish: { expected: BUILDER_FINISH.join(" or "), parse: oneOf(BUILDER_FINISH) },
	checks: {
		expected: "an object of folder to command",
		parse: (v, home) => (isFolderCommands(v) ? Object.fromEntries(Object.entries(v).map(([root, command]) => [expandHome(root, home), command])) : undefined),
	},
	timeoutMinutes: { expected: "a positive integer", parse: positiveInteger },
	keepBuilds: { expected: "a positive integer", parse: positiveInteger },
};

/** The `builder` section; each bad value warns and keeps its default. */
export function parseBuilder(raw: unknown, file: string, home: string, warnings: string[]): BuilderConfig {
	const builder: BuilderConfig = { ...BUILDER_DEFAULTS, extensions: [], contextFiles: [], checks: {} };
	if (raw === undefined) return builder;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		warnings.push(`${file}: builder must be an object, using the defaults`);
		return builder;
	}
	for (const [key, value] of Object.entries(raw)) {
		if (!isBuilderKey(key)) warnings.push(`${file}: unknown key builder.${key} is ignored`);
		else if (!setBuilderField(builder, key, value, home)) warnings.push(`${file}: builder.${key} must be ${BUILDER_FIELDS[key].expected}, using the default`);
	}
	return builder;
}

function isBuilderKey(key: string): key is keyof BuilderConfig {
	return Object.hasOwn(BUILDER_FIELDS, key);
}

/** Stores the parsed value; false when it is wrong. */
function setBuilderField(builder: BuilderConfig, key: keyof BuilderConfig, value: unknown, home: string): boolean {
	const parsed = BUILDER_FIELDS[key].parse(value, home);
	if (parsed === undefined) return false;
	// The table's type ties each parser's result to its key's type; TypeScript cannot follow that through a union of keys.
	(builder as Record<keyof BuilderConfig, unknown>)[key] = parsed;
	return true;
}

/** PI_DREAM_PRIVATE_MEMORY, else `privateMemory` from the settings, else `<dream dir>/private-memory`. */
function privateMemoryRoot(env: Record<string, string | undefined>, configured: unknown, dirs: Dirs): string {
	if (env.PI_DREAM_PRIVATE_MEMORY) return expandHome(env.PI_DREAM_PRIVATE_MEMORY, dirs.home);
	if (typeof configured === "string" && configured.trim()) return expandHome(configured.trim(), dirs.home);
	return join(dirs.dreamDir, "private-memory");
}

/** A list of folders, `~` expanded; anything else warns and gives none. */
function pathList(value: unknown, key: string, file: string, home: string, warnings: string[]): string[] {
	if (value === undefined) return [];
	if (Array.isArray(value) && value.every((v) => typeof v === "string" && v.trim() !== "")) return value.map((p) => expandHome(p.trim(), home));
	warnings.push(`${file}: ${key} must be a list of folders, using none`);
	return [];
}

export function loadConfig(environment: Environment = {}): { config: DreamConfig; warnings: string[] } {
	const dirs = resolveDirs(environment);
	const env = environment.env ?? process.env;
	const warnings: string[] = [];
	const file = dirs.settingsFile;
	const raw = readConfigFile(file, warnings);
	const configuredSessions = typeof raw.sessionsDir === "string" ? expandHome(raw.sessionsDir, dirs.home) : undefined;
	const config: DreamConfig = {
		home: dirs.home,
		agentDir: dirs.agentDir,
		dreamDir: dirs.dreamDir,
		memoryRoot: dirs.memoryRoot,
		memoryRootIsDefault: dirs.memoryRoot === dirs.defaultMemory,
		privateMemoryRoot: privateMemoryRoot(env, raw.privateMemory, dirs),
		privatePaths: pathList(raw.privatePaths, "privatePaths", file, dirs.home, warnings),
		publicPaths: pathList(raw.publicPaths, "publicPaths", file, dirs.home, warnings),
		host: shortHost(typeof raw.host === "string" ? raw.host : (environment.hostname ?? osHostname())),
		sessionsDir: env.PI_CODING_AGENT_SESSION_DIR ? expandHome(env.PI_CODING_AGENT_SESSION_DIR, dirs.home) : (configuredSessions ?? join(dirs.agentDir, "sessions")),
		skipSessionNamePrefixes: [...DEFAULT_SKIP_PREFIXES],
		workerExtensions: [],
		builder: parseBuilder(raw.builder, file, dirs.home, warnings),
		...NUMERIC_DEFAULTS,
	};
	if (raw.workerExtensions !== undefined) {
		const value = raw.workerExtensions;
		if (Array.isArray(value) && value.every((v) => typeof v === "string")) config.workerExtensions = value.map((p) => expandHome(p, dirs.home));
		else warnings.push(`${file}: workerExtensions must be a list of paths, using none`);
	}
	if (raw.skipSessionNamePrefixes !== undefined) {
		const value = raw.skipSessionNamePrefixes;
		if (Array.isArray(value) && value.every((v) => typeof v === "string")) config.skipSessionNamePrefixes = value;
		else warnings.push(`${file}: skipSessionNamePrefixes must be a list of strings, using the default`);
	}
	if (raw.model !== undefined) {
		if (isModelRef(raw.model)) config.model = raw.model;
		else warnings.push(`${file}: model must look like provider/model, using the session model`);
	}
	if (raw.thinking !== undefined) {
		if (isThinkingLevel(raw.thinking)) config.thinking = raw.thinking;
		else warnings.push(`${file}: thinking must be one of ${THINKING_LEVELS.join(", ")}, using pi's default`);
	}
	for (const key of Object.keys(raw)) {
		if (!KNOWN_KEYS.has(key)) warnings.push(`${file}: unknown key ${key} is ignored`);
	}
	for (const key of NUMERIC_KEYS) {
		const value = raw[key];
		if (value === undefined) continue;
		if (typeof value === "number" && Number.isInteger(value) && value > 0) config[key] = value;
		else warnings.push(`${file}: ${key} must be a positive integer, using ${config[key]}`);
	}
	return { config, warnings };
}

/** The memory root can be used when it exists, its parent exists, or it is the default one pi-dream owns. */
export function memoryRootUsable(config: DreamConfig): boolean {
	return config.memoryRootIsDefault || existsSync(config.memoryRoot) || existsSync(dirname(config.memoryRoot));
}

const MEMORY_LAYOUT = (host: string) => ["notes/core", "notes/situational", "notes/project", `candidates/${host}`, "rejected", "ideas"];

/** Why the private memory cannot be used: it must not sit inside the shared memory, which syncs, nor hold it. */
export function privateMemoryProblem(config: DreamConfig): string | undefined {
	const shared = realPath(config.memoryRoot);
	const own = realPath(config.privateMemoryRoot);
	if (isInside(shared, own)) return `private memory ${config.privateMemoryRoot} is inside the shared memory ${config.memoryRoot}, which syncs; move it out with privateMemory or PI_DREAM_PRIVATE_MEMORY`;
	if (isInside(own, shared)) return `the shared memory ${config.memoryRoot} is inside the private memory ${config.privateMemoryRoot}; keep them apart`;
	return undefined;
}

export async function ensureLayout(config: DreamConfig): Promise<void> {
	if (!memoryRootUsable(config)) throw new Error(`memory root ${config.memoryRoot}: its parent folder does not exist`);
	for (const dir of MEMORY_LAYOUT(config.host)) await mkdir(join(config.memoryRoot, dir), { recursive: true });
	if (config.privatePaths.length === 0) return;
	const problem = privateMemoryProblem(config);
	if (problem) throw new Error(problem);
	for (const dir of MEMORY_LAYOUT(config.host)) await mkdir(join(config.privateMemoryRoot, dir), { recursive: true, mode: 0o700 });
}
