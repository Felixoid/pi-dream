import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
/** For commands that change a worktree, merge or commit; a query gets less. */
const TIMEOUT_MS = 60_000;
const QUERY_TIMEOUT_MS = 5000;
/** A build's diff or one of its files can be large. */
const MAX_BUFFER = 64 * 1024 * 1024;

export interface GitOptions {
	cwd?: string;
	/** Added to this process's environment. */
	env?: Record<string, string | undefined>;
}

function execOptions(options: GitOptions) {
	return { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, cwd: options.cwd, env: options.env ? { ...process.env, ...options.env } : undefined };
}

/** git's stdout; throws when git exits non-zero, with its `code`, `stdout` and `stderr` on the error. */
export async function runGit(args: readonly string[], options: GitOptions = {}): Promise<string> {
	const { stdout } = await execFileAsync("git", [...args], execOptions(options));
	return stdout;
}

/** The same for output that may not be text, such as a file at a commit. */
export async function runGitBuffer(args: readonly string[]): Promise<Buffer> {
	const { stdout } = await execFileAsync("git", [...args], { ...execOptions({}), encoding: "buffer" });
	return stdout;
}

/** A query's trimmed output; undefined when it fails, prints nothing, or git is missing. */
export async function git(cwd: string, ...args: string[]): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], { timeout: QUERY_TIMEOUT_MS });
		return stdout.trim() || undefined;
	} catch {
		return undefined;
	}
}

/** What git said when it failed: its stderr, else the error's message. */
export function gitMessage(error: unknown): string {
	return (error as { stderr?: string }).stderr?.trim() || (error as Error).message;
}

/** `git diff --no-index` of two paths in `cwd`: the diff, or "" when they match. Exit code 1 only means they differ. */
export async function diffNoIndex(cwd: string, a: string, b: string): Promise<string> {
	try {
		await runGit(["diff", "--no-index", "--no-color", "--", a, b], { cwd });
		return "";
	} catch (error) {
		const failure = error as { code?: number; stdout?: string };
		if (failure.code === 1 && failure.stdout !== undefined) return failure.stdout;
		throw new Error(`git diff failed: ${gitMessage(error)}`);
	}
}
