import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { copyFile, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Not the user's change, and never written back to the live files. */
const SKIPPED = new Set([".git", "node_modules"]);

/**
 * Copies the live unit into `<folder>/original` (the backup) and `<folder>/checkout` (where the
 * worker edits), following symlinks. A folder's contents become the checkout root; a single file
 * sits in it under its own name.
 */
export async function prepareCopy(request: { unit: string; folder: string }): Promise<{ checkout: string }> {
	const isFolder = statSync(request.unit).isDirectory();
	for (const side of ["original", "checkout"]) {
		const dest = join(request.folder, side);
		await mkdir(dest, { recursive: true, mode: 0o700 });
		if (isFolder) await cp(request.unit, dest, { recursive: true, dereference: true, filter: (src) => src === request.unit || !SKIPPED.has(basename(src)) });
		else await copyFile(request.unit, join(dest, basename(request.unit)));
	}
	return { checkout: join(request.folder, "checkout") };
}

/** Every file under the root by its relative path, skipping SKIPPED; a file root is one entry under its own name. */
async function readTree(root: string): Promise<Map<string, Buffer>> {
	const files = new Map<string, Buffer>();
	if (!existsSync(root)) return files;
	if (!statSync(root).isDirectory()) {
		files.set(basename(root), await readFile(root));
		return files;
	}
	const walk = async (rel: string) => {
		for (const entry of await readdir(join(root, rel), { withFileTypes: true })) {
			if (SKIPPED.has(entry.name)) continue;
			const path = rel ? `${rel}/${entry.name}` : entry.name;
			const full = join(root, path);
			if (statSync(full).isDirectory()) await walk(path);
			else files.set(path, await readFile(full));
		}
	};
	await walk("");
	return files;
}

function sameFile(a: Buffer | undefined, b: Buffer | undefined): boolean {
	return a === undefined || b === undefined ? a === b : a.equals(b);
}

/** Relative paths that differ between two trees: changed, added or deleted. */
function changedPaths(a: ReadonlyMap<string, Buffer>, b: ReadonlyMap<string, Buffer>): string[] {
	const paths = new Set([...a.keys(), ...b.keys()]);
	// The default sort compares code units, as git sorts paths; localeCompare would ignore case.
	return [...paths].filter((p) => !sameFile(a.get(p), b.get(p))).sort();
}

/** Where a relative path of the tree lives in the live unit. */
function livePath(unit: string, rel: string): string {
	return statSync(unit).isDirectory() ? join(unit, rel) : unit;
}

/**
 * Moves the live unit from one tree's state to another's, for each file that differs between them.
 * Refuses, writing nothing, when a live file no longer matches the state it should be in.
 */
async function land(unit: string, from: ReadonlyMap<string, Buffer>, to: ReadonlyMap<string, Buffer>): Promise<string[]> {
	const live = await readTree(unit);
	const paths = changedPaths(from, to);
	const moved = paths.filter((p) => !sameFile(live.get(p), from.get(p)));
	if (moved.length > 0) throw new Error(`these files changed in ${unit} since the build: ${moved.join(", ")}; nothing was written`);
	for (const rel of paths) {
		const content = to.get(rel);
		const path = livePath(unit, rel);
		if (content === undefined) {
			await rm(path, { force: true });
		} else {
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, content);
		}
	}
	return paths;
}

async function sides(folder: string): Promise<{ original: Map<string, Buffer>; checkout: Map<string, Buffer> }> {
	if (!existsSync(join(folder, "original"))) throw new Error(`${folder} has no original/; the backup is gone`);
	return { original: await readTree(join(folder, "original")), checkout: await readTree(join(folder, "checkout")) };
}

/** Writes the build's change to the live files; returns the relative paths it wrote or deleted. */
export async function applyCopy(unit: string, folder: string): Promise<string[]> {
	const { original, checkout } = await sides(folder);
	return land(unit, original, checkout);
}

/** Puts the backup back over an applied change; returns the relative paths it restored or deleted. */
export async function restoreCopy(unit: string, folder: string): Promise<string[]> {
	const { original, checkout } = await sides(folder);
	return land(unit, checkout, original);
}

async function diffFiles(cwd: string, a: string, b: string): Promise<string> {
	try {
		await execFileAsync("git", ["diff", "--no-index", "--no-color", "--", a, b], { cwd });
		return "";
	} catch (error) {
		// Exit code 1 means the files differ, and the diff is on stdout.
		const failure = error as { code?: number; stdout?: string; stderr?: string };
		if (failure.code === 1 && failure.stdout !== undefined) return failure.stdout;
		throw new Error(`git diff failed: ${failure.stderr?.trim() || (error as Error).message}`);
	}
}

/** `<folder>/change.diff`: one diff per file Apply would write, so it shows exactly what Apply does. */
export async function writeChangeDiff(folder: string): Promise<string[]> {
	const { original, checkout } = await sides(folder);
	const paths = changedPaths(original, checkout);
	const parts: string[] = [];
	for (const rel of paths) {
		const a = original.has(rel) ? `original/${rel}` : "/dev/null";
		const b = checkout.has(rel) ? `checkout/${rel}` : "/dev/null";
		parts.push(await diffFiles(folder, a, b));
	}
	await writeFile(join(folder, "change.diff"), parts.join(""));
	return paths;
}
