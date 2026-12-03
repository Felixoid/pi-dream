import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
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
export async function eligibleSessions(sessionsDir: string, state: DreamState, currentFile: string | undefined): Promise<SessionFile[]> {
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
