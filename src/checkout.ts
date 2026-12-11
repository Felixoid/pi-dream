import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { realPath } from "./paths.ts";
import { git } from "./project.ts";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;
/** Enough for a build branch left over from every discard of one idea. */
const MAX_BRANCH_SUFFIX = 100;

/** Where a worktree build works: the build's own checkout, or one the user made. */
export interface Worktree {
	checkout: string;
	repo: string;
	branch: string;
	/** The commit the build starts from. */
	base: string;
}

/** Runs git and throws with git's own message, for the steps whose failure the user must see. */
async function gitOrThrow(cwd: string, ...args: string[]): Promise<void> {
	try {
		await execFileAsync("git", ["-C", cwd, ...args], { timeout: GIT_TIMEOUT_MS });
	} catch (error) {
		const stderr = (error as { stderr?: string }).stderr?.trim();
		throw new Error(`git ${args[0]} failed: ${stderr || (error as Error).message}`);
	}
}

/** `dream/<slug>`, or `dream/<slug>-2` and up when a discarded build kept the branch. */
export async function freeBranch(repo: string, slug: string): Promise<string> {
	for (let n = 1; n <= MAX_BRANCH_SUFFIX; n++) {
		const branch = n === 1 ? `dream/${slug}` : `dream/${slug}-${n}`;
		if ((await git(repo, "show-ref", "--verify", `refs/heads/${branch}`)) === undefined) return branch;
	}
	throw new Error(`dream/${slug} and its first ${MAX_BRANCH_SUFFIX - 1} suffixes are taken; delete old build branches`);
}

/** A new worktree of the repository at `<folder>/checkout`, on a new build branch from the base (HEAD by default). */
export async function prepareCheckout(request: { repo: string; slug: string; folder: string; base?: string }): Promise<Worktree> {
	const ref = request.base ?? "HEAD";
	const base = await git(request.repo, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
	if (!base) throw new Error(`${ref} is not a commit in ${request.repo}`);
	const branch = await freeBranch(request.repo, request.slug);
	const checkout = join(request.folder, "checkout");
	await mkdir(request.folder, { recursive: true, mode: 0o700 });
	try {
		await gitOrThrow(request.repo, "worktree", "add", "--quiet", "-b", branch, checkout, base);
	} catch (error) {
		// git creates the branch before it fails on the folder; the name was free, so the branch is ours.
		await git(request.repo, "branch", "-D", branch);
		throw error;
	}
	return { checkout: realPath(checkout), repo: request.repo, branch, base };
}

/** A checkout the user prepared for `--in`: the work tree around the folder, on a branch, holding the target. */
export async function useCheckout(dir: string, targetRel: string): Promise<Worktree> {
	if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`${dir} is not a folder`);
	const top = await git(dir, "rev-parse", "--show-toplevel");
	if (!top) throw new Error(`${dir} is not a git work tree`);
	const checkout = realPath(top);
	const branch = await git(checkout, "branch", "--show-current");
	if (!branch) throw new Error(`${checkout} has no branch checked out; check one out for the build to work on`);
	const base = await git(checkout, "rev-parse", "HEAD");
	if (!base) throw new Error(`${checkout} has no commits yet`);
	if (!existsSync(join(checkout, targetRel))) throw new Error(`${checkout} has no ${targetRel}; is it a checkout of the target's repository?`);
	return { checkout, repo: checkout, branch, base };
}
