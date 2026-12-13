import { readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { IdeaBuild } from "../core/idea-file.ts";

/** Where a build's change is: applied or not for a copy; committed, or merged into the user's checkout, for a worktree. */
export function landedWords(build: IdeaBuild): string {
	if (build.kind === "copy") return build.landed ? "applied" : "not applied";
	if (build.applied) return "landed in your checkout";
	return build.landed ? "committed" : "not committed";
}

/** What a built idea's dialog shows: where the change is and the builder's summary. */
export function buildReport(build: IdeaBuild): string {
	const landed = landedWords(build);
	const summary = readFileSafe(join(build.folder, "summary.md"));
	return [
		`Built in a ${build.kind} on ${build.date}, check ${build.check}, ${landed}.`,
		`Checkout: ${build.checkout}`,
		...(build.target ? [`Live files: ${build.target}`] : []),
		...(build.branch ? [`Branch: ${build.branch} from ${build.base ?? "?"}`] : []),
		"",
		summary === undefined ? `No summary in ${build.folder}.` : summary.trimEnd(),
	].join("\n");
}

function readFileSafe(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

function shellQuote(text: string): string {
	return /^[\w@%+=:,./~-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

/** pi-dream runs none of these: the branch may hold work the user wants. A worktree the user made with --in is theirs to keep. */
export function cleanupCommands(build: IdeaBuild): string[] {
	const commands: string[] = [];
	if (build.kind === "worktree" && build.repo && isInsideFolder(build.folder, build.checkout)) {
		commands.push(`git -C ${shellQuote(build.repo)} worktree remove ${shellQuote(build.checkout)}`);
		if (build.branch) commands.push(`git -C ${shellQuote(build.repo)} branch -D ${shellQuote(build.branch)}`);
	}
	commands.push(`rm -rf ${shellQuote(build.folder)}`);
	return commands;
}

export function isInsideFolder(folder: string, path: string): boolean {
	const rel = relative(folder, path);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}
