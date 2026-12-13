import { existsSync, readFileSync, renameSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir, hostname as osHostname } from "node:os";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { expandHome, isInside, realPath } from "./paths.ts";
import {
	BUILDER_DEFAULTS,
	BUILDER_SETTINGS,
	type BuilderConfig,
	DEFAULT_SKIP_PREFIXES,
	NUMERIC_DEFAULTS,
	NUMERIC_KEYS,
	type NumericKey,
	readSettings,
	shortHost,
	type ThinkingLevel,
	topSettings,
} from "./settings-schema.ts";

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

/** The user's standing rules in pi's agent dir, in the order pi looks for them. */
const RULES_FILES = ["AGENTS.md", "CLAUDE.md"];

export function rulesFile(agentDir: string): string | undefined {
	return RULES_FILES.map((name) => join(agentDir, name)).find((path) => existsSync(path));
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

/** The builder section: its defaults, with what settings.json sets; a section that is not an object warns and keeps them all. */
function builderOf(raw: unknown, file: string, home: string, warnings: string[]): BuilderConfig {
	const builder: BuilderConfig = { ...BUILDER_DEFAULTS, extensions: [], contextFiles: [], checks: {} };
	if (raw === undefined) return builder;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		warnings.push(`${file}: builder must be an object, using the defaults`);
		return builder;
	}
	return { ...builder, ...readSettings(BUILDER_SETTINGS, raw as Record<string, unknown>, { file, prefix: "builder.", home }, warnings) };
}

export function loadConfig(environment: Environment = {}): { config: DreamConfig; warnings: string[] } {
	const dirs = resolveDirs(environment);
	const env = environment.env ?? process.env;
	const warnings: string[] = [];
	const file = dirs.settingsFile;
	const { builder, ...raw } = readConfigFile(file, warnings);
	const settings = readSettings(topSettings(environment.hostname ?? osHostname()), raw, { file, prefix: "", home: dirs.home }, warnings);
	const fromEnv = (name: string) => (env[name] ? expandHome(env[name], dirs.home) : undefined);
	const config: DreamConfig = {
		...NUMERIC_DEFAULTS,
		home: dirs.home,
		agentDir: dirs.agentDir,
		dreamDir: dirs.dreamDir,
		memoryRoot: dirs.memoryRoot,
		memoryRootIsDefault: dirs.memoryRoot === dirs.defaultMemory,
		privateMemoryRoot: fromEnv("PI_DREAM_PRIVATE_MEMORY") ?? settings.privateMemory ?? join(dirs.dreamDir, "private-memory"),
		privatePaths: settings.privatePaths ?? [],
		publicPaths: settings.publicPaths ?? [],
		host: settings.host ?? shortHost(environment.hostname ?? osHostname()),
		sessionsDir: fromEnv("PI_CODING_AGENT_SESSION_DIR") ?? settings.sessionsDir ?? join(dirs.agentDir, "sessions"),
		skipSessionNamePrefixes: settings.skipSessionNamePrefixes ?? [...DEFAULT_SKIP_PREFIXES],
		workerExtensions: settings.workerExtensions ?? [],
		builder: builderOf(builder, file, dirs.home, warnings),
	};
	for (const key of NUMERIC_KEYS) {
		const value = settings[key];
		if (value !== undefined) config[key] = value;
	}
	if (settings.model) config.model = settings.model;
	if (settings.thinking) config.thinking = settings.thinking;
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
