import { existsSync, readFileSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isInside } from "./paths.ts";
import { remoteKey, remoteOwner } from "./project.ts";

/** This package; the worker must never load pi-dream itself. */
/** pi-dream's own checkout, three levels up from src/core/discover.ts. */
const OWN_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const EXTENSION_FILE = /\.(ts|js|mjs)$/;

function manifestEntries(dir: string): boolean {
	try {
		const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { pi?: { extensions?: unknown } };
		return Array.isArray(manifest.pi?.extensions);
	} catch {
		return false;
	}
}

/** Extensions in one auto-discovery folder, by pi's rules: files, `<dir>/index.*`, or a dir with a pi manifest. */
async function scanFolder(folder: string): Promise<string[]> {
	const found: string[] = [];
	for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
		const path = join(folder, entry.name);
		if (entry.isFile() && EXTENSION_FILE.test(entry.name)) found.push(path);
		else if (entry.isDirectory() && (["index.ts", "index.js"].some((i) => existsSync(join(path, i))) || manifestEntries(path))) found.push(path);
	}
	return found;
}

export interface DiscoverInput {
	agentDir: string;
	cwd: string;
	/** `extensions` from pi's settings, absolute or relative to the agent dir. */
	settingsExtensions: readonly string[];
	/** Source paths of the extensions that registered commands or tools in this session. */
	sourcePaths: readonly string[];
}

function packageName(dir: string): string | undefined {
	try {
		const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown };
		return typeof manifest.name === "string" ? manifest.name : undefined;
	} catch {
		return undefined;
	}
}

async function ownerOf(dir: string): Promise<string | undefined> {
	const key = await remoteKey(dir);
	return key && remoteOwner(key);
}

/** Remote owners of the local packages, grouped by the folder each package sits in. */
async function ownersByParent(packageRoots: readonly string[]): Promise<Map<string, Set<string>>> {
	const byParent = new Map<string, Set<string>>();
	for (const root of packageRoots) {
		const owner = await ownerOf(root);
		if (!owner) continue;
		const parent = dirname(resolve(root));
		byParent.set(parent, (byParent.get(parent) ?? new Set()).add(owner));
	}
	return byParent;
}

/**
 * Git checkouts next to a local package whose remote has the same owner, by package name: an npm
 * package built from such a checkout is the user's. A clone of someone else's repository has another
 * owner and stays upstream.
 */
export async function siblingCheckouts(packageRoots: readonly string[]): Promise<Map<string, string>> {
	const checkouts = new Map<string, string>();
	for (const [parent, owners] of await ownersByParent(packageRoots)) {
		for (const entry of await readdir(parent, { withFileTypes: true }).catch(() => [])) {
			const dir = join(parent, entry.name);
			if (!entry.isDirectory() || !existsSync(join(dir, ".git"))) continue;
			const name = packageName(dir);
			if (!name || checkouts.has(name)) continue;
			const owner = await ownerOf(dir);
			if (owner && owners.has(owner)) checkouts.set(name, dir);
		}
	}
	return checkouts;
}

/** Extension paths a user may want the worker to load, deduplicated and without pi-dream itself. */
export async function discoverExtensions(input: DiscoverInput): Promise<string[]> {
	const candidates = [
		...(await scanFolder(join(input.agentDir, "extensions"))),
		...(await scanFolder(join(input.cwd, ".pi", "extensions"))),
		...input.settingsExtensions.map((p) => (isAbsolute(p) ? p : resolve(input.agentDir, p))),
		...input.sourcePaths,
	];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const path of candidates) {
		const full = resolve(path);
		if (seen.has(full) || !existsSync(full) || isInside(OWN_ROOT, full)) continue;
		if (!statSync(full).isDirectory() && !EXTENSION_FILE.test(full)) continue;
		seen.add(full);
		out.push(full);
	}
	return out.sort();
}
