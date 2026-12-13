import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { IdeaBuild } from "../core/idea-file.ts";
import { diffNoIndex, runGit, runGitBuffer } from "../core/git.ts";

function gitText(cwd: string, ...args: string[]): Promise<string> {
	return runGit(["-C", cwd, ...args]);
}

/** A file's content at a commit, or undefined when the commit does not have it. */
async function atCommit(repo: string, commit: string, path: string): Promise<Buffer | undefined> {
	try {
		return await runGitBuffer(["-C", repo, "show", `${commit}:${path}`]);
	} catch {
		return undefined;
	}
}

async function fileOrUndefined(path: string): Promise<Buffer | undefined> {
	return existsSync(path) ? readFile(path) : undefined;
}

/** Paths the build changed since its base: committed, uncommitted and new files. */
export async function changedPaths(build: IdeaBuild): Promise<string[]> {
	if (!build.base) return [];
	const tracked = (await gitText(build.checkout, "diff", "--name-only", "--no-renames", build.base)).split("\n");
	const untracked = (await gitText(build.checkout, "ls-files", "--others", "--exclude-standard")).split("\n");
	return [...new Set([...tracked, ...untracked].filter(Boolean))].sort();
}

/** The whole change since the base as one diff, new files included. */
export async function worktreeDiff(build: IdeaBuild): Promise<string> {
	if (!build.base) return "";
	const tracked = await gitText(build.checkout, "diff", "--no-color", build.base);
	const untracked = (await gitText(build.checkout, "ls-files", "--others", "--exclude-standard")).split("\n").filter(Boolean);
	const added: string[] = [];
	// A new file git cannot diff is left out of the view; landing still writes it.
	for (const path of untracked) added.push(await diffNoIndex(build.checkout, "/dev/null", path).catch(() => ""));
	return tracked + added.join("");
}

/** A three-way merge of one file: the merged text, and whether it holds conflict markers. */
async function mergeFile(scratch: string, ours: Buffer, base: Buffer, theirs: Buffer): Promise<{ content: Buffer; conflicts: boolean } | undefined> {
	await mkdir(scratch, { recursive: true });
	const files = { ours: join(scratch, "ours"), base: join(scratch, "base"), theirs: join(scratch, "theirs") };
	await writeFile(files.ours, ours);
	await writeFile(files.base, base);
	await writeFile(files.theirs, theirs);
	const labels = ["-L", "your checkout", "-L", "base", "-L", "build"];
	try {
		return { content: await runGitBuffer(["merge-file", "-p", ...labels, files.ours, files.base, files.theirs]), conflicts: false };
	} catch (error) {
		// A positive exit code counts the conflicts, and stdout holds the text with markers; a negative one is an error, such as a binary file.
		const failure = error as { code?: number; stdout?: Buffer };
		return typeof failure.code === "number" && failure.code > 0 && failure.stdout ? { content: failure.stdout, conflicts: true } : undefined;
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

const same = (a: Buffer | undefined, b: Buffer | undefined) => (a === undefined || b === undefined ? a === b : a.equals(b));

type Landed = { kind: "unchanged" } | { kind: "write"; content: Buffer | "delete" } | { kind: "markers"; content: Buffer } | { kind: "conflict" };

/** What landing does with one path: write new content or delete it, leave it, write it with markers, or give up. */
async function landed(scratch: string, ours: Buffer | undefined, base: Buffer | undefined, theirs: Buffer | undefined): Promise<Landed> {
	if (same(ours, theirs)) return { kind: "unchanged" };
	if (same(ours, base)) return { kind: "write", content: theirs ?? "delete" };
	// Added on both sides or deleted on one: no common text to mark conflicts in.
	if (ours === undefined || base === undefined || theirs === undefined) return { kind: "conflict" };
	const merged = await mergeFile(scratch, ours, base, theirs);
	if (!merged) return { kind: "conflict" };
	return merged.conflicts ? { kind: "markers", content: merged.content } : { kind: "write", content: merged.content };
}

export interface LandResult {
	/** Paths written or deleted. */
	written: string[];
	/** Paths written with conflict markers for the user to resolve. */
	marked: string[];
}

async function land(build: IdeaBuild, markers: boolean): Promise<LandResult> {
	if (build.kind !== "worktree" || !build.repo || !build.base) throw new Error("only a worktree build lands in your checkout");
	if (build.repo === build.checkout) throw new Error(`the build worked in your checkout ${build.checkout} already`);
	const scratch = join(build.folder, "land");
	const writes: Array<{ path: string; content: Buffer | "delete"; marked: boolean }> = [];
	const unmergeable: string[] = [];
	const conflicting: string[] = [];
	for (const path of await changedPaths(build)) {
		const ours = await fileOrUndefined(join(build.repo, path));
		const base = await atCommit(build.repo, build.base, path);
		const theirs = await fileOrUndefined(join(build.checkout, path));
		const result = await landed(scratch, ours, base, theirs);
		if (result.kind === "conflict") unmergeable.push(path);
		else if (result.kind === "markers") {
			conflicting.push(path);
			writes.push({ path, content: result.content, marked: true });
		} else if (result.kind === "write") writes.push({ path, content: result.content, marked: false });
	}
	if (unmergeable.length > 0) throw new LandConflict(`these files were added or deleted in ${build.repo} as well as in the build: ${unmergeable.join(", ")}; nothing was written`, false);
	if (conflicting.length > 0 && !markers) throw new LandConflict(`these files changed in ${build.repo} in ways that conflict with the build: ${conflicting.join(", ")}; nothing was written`, true);
	for (const { path, content } of writes) {
		const live = join(build.repo, path);
		if (content === "delete") await rm(live, { force: true });
		else {
			await mkdir(dirname(live), { recursive: true });
			await writeFile(live, content);
		}
	}
	return { written: writes.filter((w) => !w.marked).map((w) => w.path), marked: writes.filter((w) => w.marked).map((w) => w.path) };
}

/** Landing stopped on a conflict; `markable` says whether landing with conflict markers would get past it. */
export class LandConflict extends Error {
	readonly markable: boolean;

	constructor(message: string, markable: boolean) {
		super(message);
		this.markable = markable;
	}
}

/**
 * Merges a worktree build's change into the user's own checkout as uncommitted edits, each file with
 * a three-way merge against the build's base, so newer commits and uncommitted work stay. Writes
 * nothing when any file conflicts.
 */
export function landWorktree(build: IdeaBuild): Promise<LandResult> {
	return land(build, false);
}

/** Like landWorktree, but a file whose edits conflict is written with conflict markers for the user to resolve. */
export function landWorktreeWithMarkers(build: IdeaBuild): Promise<LandResult> {
	return land(build, true);
}
