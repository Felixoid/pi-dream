import { existsSync, readFileSync, renameSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir, hostname as osHostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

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
const KNOWN_KEYS = new Set<string>(["host", "sessionsDir", "skipSessionNamePrefixes", "model", "thinking", "workerExtensions", ...NUMERIC_KEYS]);

export interface DreamConfig extends Record<NumericKey, number> {
	/** Home folder; dot folders in it count as projects outside Git. */
	home: string;
	/** pi's agent dir; its AGENTS.md is the user's standing rules, given to the worker as context. */
	agentDir: string;
	dreamDir: string;
	memoryRoot: string;
	/** True when the memory root is the default one inside the dream dir, which pi-dream may create. */
	memoryRootIsDefault: boolean;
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
		host: shortHost(typeof raw.host === "string" ? raw.host : (environment.hostname ?? osHostname())),
		sessionsDir: env.PI_CODING_AGENT_SESSION_DIR ? expandHome(env.PI_CODING_AGENT_SESSION_DIR, dirs.home) : (configuredSessions ?? join(dirs.agentDir, "sessions")),
		skipSessionNamePrefixes: [...DEFAULT_SKIP_PREFIXES],
		workerExtensions: [],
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

export async function ensureLayout(config: DreamConfig): Promise<void> {
	if (!memoryRootUsable(config)) throw new Error(`memory root ${config.memoryRoot}: its parent folder does not exist`);
	for (const dir of ["notes/core", "notes/situational", "notes/project", `candidates/${config.host}`, "rejected", "ideas"]) {
		await mkdir(join(config.memoryRoot, dir), { recursive: true });
	}
}
