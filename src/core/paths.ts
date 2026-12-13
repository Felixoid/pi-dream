// No imports beyond node: the worker guards load this file on their own.
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/** `~` and `~/…` under `home`; any other path resolved from the working directory. */
export function expandHome(path: string, home: string): string {
	if (path === "~") return home;
	if (path.startsWith("~/")) return join(home, path.slice(2));
	return resolve(path);
}

export function isInside(root: string, path: string): boolean {
	const rel = relative(resolve(root), resolve(path));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Resolves symlinks through the nearest existing ancestor, so not-yet-created paths compare correctly. */
export function realPath(path: string): string {
	let current = resolve(path);
	const rest: string[] = [];
	while (!existsSync(current) && dirname(current) !== current) {
		rest.unshift(basename(current));
		current = dirname(current);
	}
	return join(realpathSync(current), ...rest);
}

/** Resolves a tool's path argument like pi's tools do (`@` prefix, `~`), then through symlinks. */
export function resolveToolPath(cwd: string, raw: unknown): string {
	let path = typeof raw === "string" && raw.trim() ? raw.trim() : ".";
	if (path.startsWith("@")) path = path.slice(1);
	if (path === "~" || path.startsWith("~/")) path = join(homedir(), path.slice(1));
	return realPath(resolve(cwd, path));
}
