// Loaded into the dream worker with `pi -e`; it is the worker's only extension.
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);

function inside(root: string, path: string): boolean {
	const rel = relative(root, path);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Resolves like pi's tools do (`@` prefix, `~`), then through symlinks of the nearest existing ancestor. */
function resolveToolPath(cwd: string, raw: unknown): string {
	let path = typeof raw === "string" && raw.trim() ? raw.trim() : ".";
	if (path.startsWith("@")) path = path.slice(1);
	if (path === "~" || path.startsWith("~/")) path = join(homedir(), path.slice(1));
	let current = resolve(cwd, path);
	const rest: string[] = [];
	while (!existsSync(current) && dirname(current) !== current) {
		rest.unshift(basename(current));
		current = dirname(current);
	}
	return join(realpathSync(current), ...rest);
}

export default function dreamWorkerGuard(pi: ExtensionAPI): void {
	pi.on("tool_call", (event, ctx) => {
		const run = process.env.PI_DREAM_RUN;
		const out = process.env.PI_DREAM_OUT;
		if (!run || !out) return { block: true, reason: "pi-dream guard: PI_DREAM_RUN and PI_DREAM_OUT are not set" };
		const isRead = READ_TOOLS.has(event.toolName);
		if (!isRead && event.toolName !== "write") {
			return { block: true, reason: `pi-dream guard: the dream worker may not use ${event.toolName}` };
		}
		const target = resolveToolPath(ctx.cwd, (event.input as { path?: unknown }).path);
		const root = realpathSync(isRead ? run : out);
		if (!inside(root, target)) {
			return { block: true, reason: `pi-dream guard: ${isRead ? "read" : "write"} outside ${isRead ? run : out} is not allowed` };
		}
		return undefined;
	});
}
