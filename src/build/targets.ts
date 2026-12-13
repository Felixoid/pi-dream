import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { rulesFile } from "../core/config.ts";
import type { Idea } from "../core/idea-file.ts";
import { expandHome, isInside, realPath } from "../core/paths.ts";
import { git } from "../core/git.ts";
import { isLocalSource, npmName, type ToolingCommand, type ToolingSource, type ToolingTool } from "../core/tooling.ts";

/** What pi reports about the loaded tooling: the same data the dream's tooling list is made from. */
export interface TargetSources {
	agentDir: string;
	home: string;
	commands: readonly ToolingCommand[];
	tools: readonly ToolingTool[];
	/** Discovered extension paths, including hook-only ones that register nothing. */
	extensions: readonly string[];
	/** Checkouts of npm packages, by package name. */
	checkouts: ReadonlyMap<string, string>;
}

/** Where a build of an idea works. */
export interface BuildTarget {
	/** The file or folder the tooling list names, through symlinks. */
	path: string;
	/** What a copy build copies: the path itself, or the skill, extension or package folder around it. */
	unit: string;
	/** The git work tree that tracks the unit; without one the build is a copy. */
	repo?: string;
}

export type TargetResult = { ok: true; target: BuildTarget } | { ok: false; reason: string };

type Located = { path: string; unit: string } | string;

/** An installed package's files live in its checkout when there is one; the installed copy is never built. */
function ownedPath(info: ToolingSource, path: string, checkouts: ReadonlyMap<string, string>): { path: string; packageRoot?: string } | string {
	if (info.origin !== "package") return { path };
	if (info.source && isLocalSource(info.source)) return { path, ...(info.baseDir ? { packageRoot: info.baseDir } : {}) };
	const name = info.source && npmName(info.source);
	const checkout = name && checkouts.get(name);
	if (!checkout || !info.baseDir) return "the tooling list marks it as package, upstream";
	return { path: join(checkout, relative(info.baseDir, path)), packageRoot: checkout };
}

function commandTarget(idea: Idea, sources: TargetSources, source: "skill" | "prompt", strip: RegExp): Located {
	const wanted = idea.name.replace(strip, "");
	const command = sources.commands.find((c) => c.source === source && c.name.replace(strip, "") === wanted);
	if (!command) return `no ${idea.target} named ${wanted} in the tooling list`;
	const owned = ownedPath(command.sourceInfo, command.sourceInfo.path, sources.checkouts);
	if (typeof owned === "string") return owned;
	const unit = source === "skill" && basename(owned.path) === "SKILL.md" ? dirname(owned.path) : owned.path;
	return { path: owned.path, unit };
}

function packageNames(dir: string): string[] {
	try {
		const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown };
		if (typeof manifest.name !== "string") return [];
		return [manifest.name, manifest.name.replace(/^@[^/]+\//, "")];
	} catch {
		return [];
	}
}

interface ExtensionItem {
	path: string;
	unit: string;
	/** What an idea may call it: its listed path, its folder, its package name with or without the scope. */
	names: Set<string>;
}

function extensionUnit(path: string, packageRoot: string | undefined): string {
	if (packageRoot) return packageRoot;
	return /^index\.(ts|js|mjs)$/.test(basename(path)) ? dirname(path) : path;
}

function extensionItems(sources: TargetSources): ExtensionItem[] {
	const items = new Map<string, ExtensionItem>();
	const add = (listed: string, owned: { path: string; packageRoot?: string }) => {
		const unit = extensionUnit(owned.path, owned.packageRoot);
		const item = items.get(owned.path) ?? { path: owned.path, unit, names: new Set<string>() };
		for (const name of [listed, owned.path, unit, ...packageNames(unit)]) item.names.add(name);
		items.set(owned.path, item);
	};
	for (const { sourceInfo: info } of [...sources.commands.filter((c) => c.source === "extension"), ...sources.tools]) {
		if (!info.path.startsWith("/")) continue;
		const owned = ownedPath(info, info.path, sources.checkouts);
		if (typeof owned !== "string") add(info.path, owned);
	}
	// Hook-only extensions register nothing, so only discovery knows them.
	for (const path of sources.extensions) if (![...items.values()].some((i) => isInside(i.unit, path))) add(path, { path });
	return [...items.values()];
}

function extensionTarget(idea: Idea, sources: TargetSources): Located {
	const wanted = /^[~/]/.test(idea.name) ? resolve(expandHome(idea.name, sources.home)) : idea.name;
	const matches = extensionItems(sources).filter((i) => i.names.has(wanted));
	const units = [...new Set(matches.map((m) => m.unit))];
	if (units.length > 1) return `${idea.name} names more than one extension: ${units.join(", ")}`;
	const match = matches[0];
	if (!match) return `no extension named ${idea.name} in the tooling list`;
	return { path: match.path, unit: match.unit };
}

function locate(idea: Idea, sources: TargetSources): Located {
	if (idea.upstream) return "it targets a package upstream; drafts for its maintainers are not built";
	if (idea.change === "new") return `a new ${idea.target} has no file to build from yet`;
	switch (idea.target) {
		case "agents-rule": {
			const rules = rulesFile(sources.agentDir);
			return rules ? { path: rules, unit: rules } : `no AGENTS.md or CLAUDE.md in ${sources.agentDir}`;
		}
		case "skill":
			return commandTarget(idea, sources, "skill", /^skill:/);
		case "prompt-template":
			return commandTarget(idea, sources, "prompt", /^\//);
		case "extension":
			return extensionTarget(idea, sources);
	}
}

/** The git work tree that tracks the unit; a file git ignores or never added gets a copy build. */
async function trackingRepo(unit: string): Promise<string | undefined> {
	const dir = statSync(unit).isDirectory() ? unit : dirname(unit);
	const top = await git(dir, "rev-parse", "--show-toplevel");
	if (!top) return undefined;
	const repo = realPath(top);
	const tracked = await git(repo, "ls-files", "--", relative(repo, unit) || ".");
	return tracked ? repo : undefined;
}

/**
 * The unit around the target's real file, when the listed unit is a plain folder whose files are
 * symlinks, as dotfile managers link them one by one: the file must sit at the same place in both.
 */
function linkedUnit(listed: { path: string; unit: string }): string | undefined {
	const rel = relative(listed.unit, listed.path);
	if (!rel || rel.startsWith("..")) return undefined;
	const real = realPath(listed.path);
	let unit = real;
	for (const _ of rel.split(sep)) unit = dirname(unit);
	return relative(unit, real) === rel ? unit : undefined;
}

/** Finds the file an idea changes and how to build it: in a worktree of the repository that tracks it, or in a copy. */
export async function resolveTarget(idea: Idea, sources: TargetSources): Promise<TargetResult> {
	const located = locate(idea, sources);
	if (typeof located === "string") return { ok: false, reason: located };
	if (!existsSync(located.path)) return { ok: false, reason: `${located.path} does not exist` };
	const path = realPath(located.path);
	const unit = realPath(located.unit);
	const repo = await trackingRepo(unit);
	if (repo) return { ok: true, target: { path, unit, repo } };
	const linked = linkedUnit(located);
	const linkedRepo = linked && linked !== unit ? await trackingRepo(linked) : undefined;
	if (linked && linkedRepo) return { ok: true, target: { path, unit: linked, repo: linkedRepo } };
	return { ok: true, target: { path, unit } };
}
