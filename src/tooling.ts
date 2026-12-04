/** What `pi.getCommands()` and `pi.getAllTools()` report, reduced to what the inventory needs. */
export interface ToolingSource {
	path: string;
	scope?: string;
	origin?: string;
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

/** A package's resources are not the user's to edit; ideas for them go upstream. */
function owner(info: ToolingSource): string {
	if (info.origin === "package") return "package, upstream";
	return info.scope === "project" ? "project" : "yours";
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
	found: { extensions?: readonly string[]; cwd?: string } = {},
): string {
	const line = (name: string, description: string | undefined, info: ToolingSource) =>
		`- ${name}: ${short(description) || "no description"} (${tilde(info.path, home)}; ${owner(info)})`;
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
	const out = ["# The user's tooling", "", "Who owns each item: yours (the user edits it), project (a repository's own), or package (installed; changes go upstream).", ""];
	out.push("## Skills", "", ...(skills.length > 0 ? skills.map((s) => line(s.name.replace(/^skill:/, ""), s.description, s.sourceInfo)) : ["- none"]), "");
	out.push("## Prompt templates", "", ...(templates.length > 0 ? templates.map((p) => line(`/${p.name}`, p.description, p.sourceInfo)) : ["- none"]), "");
	out.push("## Extensions", "");
	if (extensions.size === 0) out.push("- none");
	for (const [path, { info, items }] of [...extensions].sort(([a], [b]) => a.localeCompare(b))) {
		out.push(`- ${tilde(path, home)} (${owner(info)})`, ...items.map((item) => `  - ${item}`));
	}
	return `${out.join("\n")}\n`;
}
