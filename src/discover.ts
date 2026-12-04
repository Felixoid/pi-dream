import { existsSync, readFileSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isInside } from "./paths.ts";

/** This package; the worker must never load pi-dream itself. */
const OWN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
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
