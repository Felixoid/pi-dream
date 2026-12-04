import type { Dirent } from "node:fs";
import { mkdir, open, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export interface SessionFile {
	path: string;
	size: number;
	mtimeMs: number;
}

export interface DreamedSession {
	size: number;
	mtimeMs: number;
	dreamedAt: string;
	runId: string;
}

export interface DreamState {
	version: 1;
	/** Keyed by absolute session file path. */
	sessions: Record<string, DreamedSession>;
}

export async function loadState(file: string): Promise<{ state: DreamState; warning?: string }> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch {
		return { state: { version: 1, sessions: {} } };
	}
	try {
		const parsed = JSON.parse(text) as Partial<DreamState>;
		if (parsed && typeof parsed.sessions === "object" && parsed.sessions !== null) return { state: { version: 1, sessions: parsed.sessions } };
		throw new Error("no sessions map");
	} catch (error) {
		return { state: { version: 1, sessions: {} }, warning: `${file}: ${(error as Error).message}; every session counts as new` };
	}
}

async function walk(dir: string, found: string[]): Promise<void> {
	let entries: Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) await walk(path, found);
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) found.push(path);
	}
}

/** Session files not dreamed yet, or changed since their dream, newest first; the current session is left out. */
const HEAD_BYTES = 16 * 1024;

/** The session's display name from a session_info entry near the top of the file, if any. */
async function sessionName(path: string): Promise<string | undefined> {
	let handle;
	try {
		handle = await open(path, "r");
		const buffer = Buffer.alloc(HEAD_BYTES);
		const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
		for (const line of buffer.subarray(0, bytesRead).toString("utf8").split("\n").slice(0, 20)) {
			if (!line.includes('"session_info"')) continue;
			try {
				const entry = JSON.parse(line) as { type?: string; name?: unknown };
				if (entry.type === "session_info" && typeof entry.name === "string") return entry.name;
			} catch {
				// A line cut at the read boundary.
			}
		}
		return undefined;
	} catch {
		return undefined;
	} finally {
		await handle?.close();
	}
}

export async function eligibleSessions(
	sessionsDir: string,
	state: DreamState,
	currentFile: string | undefined,
	skipNamePrefixes: string[] = [],
): Promise<SessionFile[]> {
	const paths: string[] = [];
	await walk(resolve(sessionsDir), paths);
	const current = currentFile ? resolve(currentFile) : undefined;
	const files: SessionFile[] = [];
	for (const path of paths) {
		if (path === current) continue;
		const info = await stat(path).catch(() => undefined);
		if (!info) continue;
		const dreamed = state.sessions[path];
		if (dreamed && dreamed.size === info.size && dreamed.mtimeMs === info.mtimeMs) continue;
		if (skipNamePrefixes.length > 0) {
			const name = await sessionName(path);
			if (name && skipNamePrefixes.some((prefix) => name.startsWith(prefix))) continue;
		}
		files.push({ path, size: info.size, mtimeMs: info.mtimeMs });
	}
	return files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
}

export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
	await rename(temp, file);
}

/** Records the sessions a finished dream used, with the size and time they had when it read them. */
export async function markDreamed(file: string, state: DreamState, used: SessionFile[], runId: string, now: Date): Promise<DreamState> {
	const next: DreamState = { version: 1, sessions: { ...state.sessions } };
	for (const session of used) {
		next.sessions[session.path] = { size: session.size, mtimeMs: session.mtimeMs, dreamedAt: now.toISOString(), runId };
	}
	await writeJsonAtomic(file, next);
	return next;
}
