import type { DreamConfig } from "./config.ts";
import { isInside, realPath } from "./paths.ts";

export type Privacy = "private" | "shared";

/** The depth of the deepest listed folder that holds the path, or -1 when none does. */
function deepestMatch(path: string, folders: readonly string[]): number {
	let depth = -1;
	for (const folder of folders) {
		const real = realPath(folder);
		if (isInside(real, path)) depth = Math.max(depth, real.split("/").length);
	}
	return depth;
}

/**
 * Whether a session started in `cwd` is private: inside a private path, unless a public path at
 * least as specific holds it too. A session outside both lists, or without a cwd, is shared.
 */
export function sessionPrivacy(cwd: string | undefined, config: Pick<DreamConfig, "privatePaths" | "publicPaths">): Privacy {
	if (!cwd || config.privatePaths.length === 0) return "shared";
	const path = realPath(cwd);
	const privateDepth = deepestMatch(path, config.privatePaths);
	return privateDepth > deepestMatch(path, config.publicPaths) ? "private" : "shared";
}
