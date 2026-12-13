import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { IdeaBuild } from "../core/idea-file.ts";
import { listIdeas } from "../ideas/store.ts";
import type { Memories } from "../core/memory.ts";
import { isInside, realPath } from "../core/paths.ts";
import { git } from "../core/git.ts";

/** What pruning needs from a build's run.json: a worktree inside the folder is git's to remove. */
async function worktreeOf(folder: string): Promise<{ repo: string; checkout: string } | undefined> {
	try {
		const run = JSON.parse(await readFile(join(folder, "run.json"), "utf8")) as { kind?: unknown; repo?: unknown; checkout?: unknown };
		if (run.kind !== "worktree" || typeof run.repo !== "string" || typeof run.checkout !== "string") return undefined;
		return isInside(folder, run.checkout) ? { repo: run.repo, checkout: run.checkout } : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Keeps the newest `keep` build folders, so the build about to start makes `keep + 1`, and every
 * folder in `inUse` (an idea still built from it). A pruned worktree is removed from its repository;
 * its branch stays, as it may hold work. Build IDs start with a UTC timestamp, so names sort by age.
 */
export async function pruneBuilds(dreamDir: string, keep: number, inUse: ReadonlySet<string>): Promise<string[]> {
	const builds = join(dreamDir, "builds");
	const names = (await readdir(builds).catch(() => [] as string[])).sort();
	const used = new Set([...inUse].map(realPath));
	const pruned: string[] = [];
	for (const name of names.slice(0, Math.max(0, names.length - keep))) {
		const folder = join(builds, name);
		if (used.has(realPath(folder))) continue;
		await removeFolder(folder, await worktreeOf(folder));
		pruned.push(folder);
	}
	return pruned;
}

async function removeFolder(folder: string, worktree: { repo: string; checkout: string } | undefined): Promise<void> {
	if (worktree && existsSync(worktree.repo)) await git(worktree.repo, "worktree", "remove", "--force", worktree.checkout);
	await rm(folder, { recursive: true, force: true });
	// Covers a worktree git refused to remove: its folder is gone now, so prune forgets it.
	if (worktree && existsSync(worktree.repo)) await git(worktree.repo, "worktree", "prune");
}

/**
 * "Clean up now": removes a build's worktree, its branch and its folder. A checkout the user made
 * with --in lies outside the folder and stays, and so does its branch.
 */
export async function removeBuild(build: IdeaBuild): Promise<void> {
	const own = build.kind === "worktree" && build.repo && isInside(build.folder, build.checkout) ? { repo: build.repo, checkout: build.checkout } : undefined;
	await removeFolder(build.folder, own);
	if (own && build.branch && existsSync(own.repo)) await git(own.repo, "branch", "-D", build.branch);
}

/** The build folders of ideas still built: work the user has not reviewed, which pruning keeps. */
export async function builtFolders(memories: Memories): Promise<Set<string>> {
	const { ideas } = await listIdeas(memories);
	return new Set(ideas.flatMap((i) => (i.file.status === "built" && i.file.build ? [i.file.build.folder] : [])));
}
