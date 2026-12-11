/** What `pi.getCommands()` and `pi.getAllTools()` report, reduced to what the inventory needs. */
export interface ToolingSource {
	path: string;
	scope?: string;
	origin?: string;
	/** The package entry from pi's settings, such as `npm:@scope/name` or a local path. */
	source?: string;
	baseDir?: string;
}

export interface ToolingCommand {
	name: string;
	description?: string;
	source: string;
	sourceInfo: ToolingSource;
}

export interface ToolingTool {
	name: string;
	description?: string;
	sourceInfo: ToolingSource;
}

const MAX_DESCRIPTION = 200;

function short(text: string | undefined): string {
	const line = (text ?? "").replace(/\s+/g, " ").trim();
	return line.length > MAX_DESCRIPTION ? `${line.slice(0, MAX_DESCRIPTION - 1)}…` : line;
}

function tilde(path: string, home: string): string {
	return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** pi's own rule for a package source that names a local path rather than npm, git or a URL. */
export function isLocalSource(source: string): boolean {
	return !/^(npm|git|github|http|https|ssh|builtin):/.test(source.trim());
}

/** `npm:@scope/name@1.2` -> `@scope/name`. */
export function npmName(source: string): string | undefined {
	const spec = /^npm:(.+)$/.exec(source.trim())?.[1];
	return spec?.replace(/(.)@.*$/, "$1");
}

/** Folders of the packages pi loads from a local path: the user's own checkouts. */
export function localPackageRoots(infos: readonly ToolingSource[]): string[] {
	const roots = new Set<string>();
	for (const i of infos) if (i.origin === "package" && i.source && isLocalSource(i.source) && i.baseDir) roots.add(i.baseDir);
	return [...roots];
}

/** A package loaded from a local path, or installed from npm with its checkout at hand, is the user's; other packages go upstream. */
function owner(info: ToolingSource, checkouts: ReadonlyMap<string, string>, home: string): string {
	if (info.origin !== "package") return info.scope === "project" ? "project" : "yours";
	if (info.source && isLocalSource(info.source)) return "yours";
	const name = info.source && npmName(info.source);
	const checkout = name && checkouts.get(name);
	return checkout ? `yours, source at ${tilde(checkout, home)}` : "package, upstream";
}

/** Whether pi built the item in, so there is no file to change. */
function builtIn(info: ToolingSource): boolean {
	return !info.path || !info.path.startsWith("/");
}

/**
 * The user's tooling as a markdown list for the dream worker: skills, prompt templates and
 * extensions with their commands and tools, each with its path and who owns it.
 */
export function toolingInventory(
	commands: readonly ToolingCommand[],
	tools: readonly ToolingTool[],
	home: string,
	found: { extensions?: readonly string[]; cwd?: string; checkouts?: ReadonlyMap<string, string> } = {},
): string {
	const checkouts = found.checkouts ?? new Map<string, string>();
	const ownerOf = (info: ToolingSource) => owner(info, checkouts, home);
	const line = (name: string, description: string | undefined, info: ToolingSource) =>
		`- ${name}: ${short(description) || "no description"} (${tilde(info.path, home)}; ${ownerOf(info)})`;
	const skills = commands.filter((c) => c.source === "skill");
	const templates = commands.filter((c) => c.source === "prompt");
	const extensions = new Map<string, { info: ToolingSource; items: string[] }>();
	const add = (info: ToolingSource, item: string) => {
		if (builtIn(info)) return;
		const entry = extensions.get(info.path) ?? { info, items: [] };
		entry.items.push(item);
		extensions.set(info.path, entry);
	};
	for (const c of commands.filter((c) => c.source === "extension")) add(c.sourceInfo, `/${c.name}: ${short(c.description) || "no description"}`);
	for (const t of tools) add(t.sourceInfo, `tool ${t.name}: ${short(t.description) || "no description"}`);
	// Discovery also finds extensions that only hook events, such as guards; a folder extension counts as listed when one of its files registered something.
	const projectDir = found.cwd ? `${found.cwd}/.pi/` : undefined;
	for (const path of found.extensions ?? []) {
		if ([...extensions.keys()].some((known) => known === path || known.startsWith(`${path}/`))) continue;
		const scope = projectDir && path.startsWith(projectDir) ? "project" : "user";
		extensions.set(path, { info: { path, scope, origin: "top-level" }, items: ["hooks only: registers no command or tool"] });
	}
	const out = [
		"# The user's tooling",
		"",
		"Who owns each item: yours (the user edits it; with source at, edit that checkout, not the installed copy), project (a repository's own), or package, upstream (installed; changes go to its maintainers).",
		"",
	];
	out.push("## Skills", "", ...(skills.length > 0 ? skills.map((s) => line(s.name.replace(/^skill:/, ""), s.description, s.sourceInfo)) : ["- none"]), "");
	out.push("## Prompt templates", "", ...(templates.length > 0 ? templates.map((p) => line(`/${p.name}`, p.description, p.sourceInfo)) : ["- none"]), "");
	out.push("## Extensions", "");
	if (extensions.size === 0) out.push("- none");
	for (const [path, { info, items }] of [...extensions].sort(([a], [b]) => a.localeCompare(b))) {
		out.push(`- ${tilde(path, home)} (${ownerOf(info)})`, ...items.map((item) => `  - ${item}`));
	}
	return `${out.join("\n")}\n`;
}
