// Loaded into the dream worker with `pi -e`; it is the worker's only extension.
import { appendFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isInside, realPath } from "./paths.ts";

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);

/** Resolves like pi's tools do (`@` prefix, `~`), then through symlinks. */
function resolveToolPath(cwd: string, raw: unknown): string {
	let path = typeof raw === "string" && raw.trim() ? raw.trim() : ".";
	if (path.startsWith("@")) path = path.slice(1);
	if (path === "~" || path.startsWith("~/")) path = join(homedir(), path.slice(1));
	return realPath(resolve(cwd, path));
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
		if (!isInside(root, target)) {
			return { block: true, reason: `pi-dream guard: ${isRead ? "read" : "write"} outside ${isRead ? run : out} is not allowed` };
		}
		return undefined;
	});

	// Records which lines of which files the worker actually read, so a dream can report its coverage.
	pi.on("tool_result", (event, ctx) => {
		const log = process.env.PI_DREAM_COVERAGE;
		if (!log || event.toolName !== "read" || event.isError) return undefined;
		const input = event.input as { path?: unknown; offset?: unknown };
		const text = event.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		const truncation = (event.details as { truncation?: { truncated?: boolean; outputLines?: number } } | undefined)?.truncation;
		const lines = truncation?.truncated ? (truncation.outputLines ?? 0) : text.split("\n").length;
		const start = typeof input.offset === "number" && input.offset > 0 ? Math.floor(input.offset) : 1;
		appendFileSync(log, `${JSON.stringify({ path: resolveToolPath(ctx.cwd, input.path), start, lines })}\n`);
		return undefined;
	});
}
