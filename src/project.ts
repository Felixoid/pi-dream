import { execFile } from "node:child_process";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { normalizeRemote } from "./format.ts";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 5000;

/** The command's trimmed output; undefined when it fails, prints nothing, or git is missing. */
export async function git(cwd: string, ...args: string[]): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], { timeout: GIT_TIMEOUT_MS });
		return stdout.trim() || undefined;
	} catch {
		return undefined;
	}
}

/** A remote that is a local path or file URL differs between hosts, so it cannot name a project. */
function hostIndependent(url: string): boolean {
	return !isAbsolute(url) && !url.startsWith("file:") && !url.startsWith(".") && !url.startsWith("~");
}

/** The repository's normalized remote, origin first, such as `github.com/owner/repo`. */
export async function remoteKey(cwd: string): Promise<string | undefined> {
	const remotes = (await git(cwd, "remote"))?.split("\n").sort() ?? [];
	const ordered = remotes.includes("origin") ? ["origin", ...remotes.filter((r) => r !== "origin")] : remotes;
	for (const remote of ordered) {
		const url = await git(cwd, "remote", "get-url", remote);
		if (url && hostIndependent(url)) return normalizeRemote(url);
	}
	return undefined;
}

/** `github.com/owner/repo` -> `github.com/owner`; undefined when the key has no owner part. */
export function remoteOwner(key: string): string | undefined {
	const parts = key.split("/");
	return parts.length >= 3 ? parts.slice(0, -1).join("/") : undefined;
}

async function gitKey(cwd: string): Promise<string | undefined> {
	const fromRemote = await remoteKey(cwd);
	if (fromRemote) return fromRemote;
	const roots = (await git(cwd, "rev-list", "--max-parents=0", "HEAD"))?.split("\n").sort();
	return roots?.[0] ? `git/${roots[0].slice(0, 12)}` : undefined;
}

/**
 * The project a folder belongs to, the same on every host: a repository's remote, else its root
 * commit; outside Git, the top dot folder in $HOME (`~/.pi/agent` is `home/.pi`); otherwise none.
 */
export async function projectKey(cwd: string, home: string): Promise<string | undefined> {
	const fromGit = await gitKey(cwd);
	if (fromGit) return fromGit;
	const rel = relative(resolve(home), resolve(cwd));
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
	const top = rel.split(sep)[0]!;
	return top.startsWith(".") && top !== "." && top !== ".." ? `home/${top.toLowerCase()}` : undefined;
}
