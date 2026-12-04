import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir, hostname as osHostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface DreamConfig {
	/** Home folder; dot folders in it count as projects outside Git. */
	home: string;
	dreamDir: string;
	memoryRoot: string;
	/** True when the memory root is the default one inside the dream dir, which pi-dream may create. */
	memoryRootIsDefault: boolean;
	host: string;
	sessionsDir: string;
	budgetBytes: number;
	toolResultCap: number;
	maxSessionsPerDream: number;
	/** Total transcript bytes one dream may read; the newest session always fits. */
	maxDreamBytes: number;
	/** A worker still running after this long is stopped like /dream cancel. */
	workerTimeoutMinutes: number;
	maxCandidatesPerDream: number;
	/** Run folders kept in the dream dir; older ones are deleted when a dream starts. */
	keepRuns: number;
	/** Sessions whose name starts with one of these are subagent children with their own prompts, and are not dreamed. */
	skipSessionNamePrefixes: string[];
}

export interface Environment {
	/** Defaults to pi's own agent dir; tests pass a temporary one. */
	agentDir?: string;
	home?: string;
	hostname?: string;
	env?: Record<string, string | undefined>;
}

const NUMERIC_KEYS = [
	"budgetBytes",
	"toolResultCap",
	"maxSessionsPerDream",
	"maxDreamBytes",
	"workerTimeoutMinutes",
	"maxCandidatesPerDream",
	"keepRuns",
] as const;
const KNOWN_KEYS = new Set<string>(["host", "sessionsDir", "skipSessionNamePrefixes", ...NUMERIC_KEYS]);

function expandHome(path: string, home: string): string {
	if (path === "~") return home;
	if (path.startsWith("~/")) return join(home, path.slice(2));
	return resolve(path);
}

function shortHost(name: string): string {
	return (name.split(".")[0] ?? name).replace(/[^A-Za-z0-9_-]/g, "-") || "host";
}

function readConfigFile(file: string, warnings: string[]): Record<string, unknown> {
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
	const home = environment.home ?? homedir();
	const env = environment.env ?? process.env;
	const fromEnv = (name: string) => (env[name] ? expandHome(env[name], home) : undefined);
	const agentDir = environment.agentDir ?? getAgentDir();
	const dreamDir = fromEnv("PI_DREAM_DIR") ?? join(agentDir, "dreams");
	const warnings: string[] = [];
	const file = join(dreamDir, "config.json");
	const raw = readConfigFile(file, warnings);
	const defaultMemory = join(dreamDir, "memory");
	const memoryRoot = fromEnv("PI_DREAM_MEMORY") ?? defaultMemory;
	const configuredSessions = typeof raw.sessionsDir === "string" ? expandHome(raw.sessionsDir, home) : undefined;
	const config: DreamConfig = {
		home,
		dreamDir,
		memoryRoot,
		memoryRootIsDefault: memoryRoot === defaultMemory,
		host: shortHost(typeof raw.host === "string" ? raw.host : (environment.hostname ?? osHostname())),
		sessionsDir: fromEnv("PI_CODING_AGENT_SESSION_DIR") ?? configuredSessions ?? join(agentDir, "sessions"),
		budgetBytes: 16 * 1024,
		toolResultCap: 2 * 1024,
		maxSessionsPerDream: 20,
		maxDreamBytes: 1.5 * 1024 * 1024,
		workerTimeoutMinutes: 30,
		maxCandidatesPerDream: 20,
		keepRuns: 10,
		skipSessionNamePrefixes: ["agent_team "],
	};
	if (raw.skipSessionNamePrefixes !== undefined) {
		const value = raw.skipSessionNamePrefixes;
		if (Array.isArray(value) && value.every((v) => typeof v === "string")) config.skipSessionNamePrefixes = value;
		else warnings.push(`${file}: skipSessionNamePrefixes must be a list of strings, using the default`);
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
	for (const dir of ["notes/core", "notes/situational", "notes/project", `candidates/${config.host}`, "rejected"]) {
		await mkdir(join(config.memoryRoot, dir), { recursive: true });
	}
}
