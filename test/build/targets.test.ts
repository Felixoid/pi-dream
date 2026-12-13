import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Idea } from "../../src/core/idea-file.ts";
import { resolveTarget, type TargetSources } from "../../src/build/targets.ts";
import type { ToolingCommand, ToolingSource, ToolingTool } from "../../src/core/tooling.ts";
import { gitRepo, tempRoot } from "../helpers.ts";

const BODY = "## Problem\nP.\n## Change\nC.\n## Check\nK.\n";
const idea = (target: Idea["target"], name: string, extra: Partial<Idea> = {}): Idea => ({ target, name, change: "revise", upstream: false, body: BODY, ...extra });

function file(path: string, text = "x\n"): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	return path;
}

function track(repo: string, ...paths: string[]): void {
	execFileSync("git", ["-C", repo, "add", "--", ...paths]);
}

const topLevel = (path: string): ToolingSource => ({ path, scope: "user", origin: "top-level" });
const command = (name: string, source: string, sourceInfo: ToolingSource): ToolingCommand => ({ name, source, sourceInfo });
const tool = (name: string, sourceInfo: ToolingSource): ToolingTool => ({ name, sourceInfo });

function setup() {
	const root = realpathSync(tempRoot());
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const sources = (extra: Partial<TargetSources> = {}): TargetSources => ({ agentDir, home: root, commands: [], tools: [], extensions: [], checkouts: new Map(), ...extra });
	return { root, agentDir, sources };
}

test("a rule idea builds the agent dir's AGENTS.md, through a symlink, in the repository that tracks it", async () => {
	const t = setup();
	const repo = gitRepo(join(t.root, "dotfiles"));
	const rules = file(join(repo, "pi", "AGENTS.md"));
	track(repo, "pi/AGENTS.md");
	symlinkSync(rules, join(t.agentDir, "AGENTS.md"));
	assert.deepEqual(await resolveTarget(idea("agents-rule", "Rule 1: the git operations"), t.sources()), {
		ok: true,
		target: { path: `${t.root}/dotfiles/pi/AGENTS.md`, unit: `${t.root}/dotfiles/pi/AGENTS.md`, repo: `${t.root}/dotfiles` },
	});
});

test("a rule idea falls back to CLAUDE.md, outside git a copy, and without either says so", async () => {
	const t = setup();
	assert.deepEqual(await resolveTarget(idea("agents-rule", "Rule 1"), t.sources()), { ok: false, reason: `no AGENTS.md or CLAUDE.md in ${t.root}/agent` });
	file(join(t.agentDir, "CLAUDE.md"));
	assert.deepEqual(await resolveTarget(idea("agents-rule", "Rule 1"), t.sources()), {
		ok: true,
		target: { path: `${t.root}/agent/CLAUDE.md`, unit: `${t.root}/agent/CLAUDE.md` },
	});
});

test("a skill builds its folder, and only in a repository once git tracks it", async () => {
	const t = setup();
	gitRepo(t.agentDir);
	const skill = file(join(t.agentDir, "skills", "work-report", "SKILL.md"));
	const sources = t.sources({ commands: [command("skill:work-report", "skill", topLevel(skill))] });
	assert.deepEqual(await resolveTarget(idea("skill", "work-report"), sources), {
		ok: true,
		target: { path: `${t.root}/agent/skills/work-report/SKILL.md`, unit: `${t.root}/agent/skills/work-report` },
	});
	track(t.agentDir, "skills/work-report/SKILL.md");
	assert.deepEqual(await resolveTarget(idea("skill", "skill:work-report"), sources), {
		ok: true,
		target: { path: `${t.root}/agent/skills/work-report/SKILL.md`, unit: `${t.root}/agent/skills/work-report`, repo: `${t.root}/agent` },
	});
});

test("a skill folder whose files are linked one by one into a repository builds in that repository", async () => {
	const t = setup();
	const dotfiles = gitRepo(join(t.root, "dotfiles"));
	const real = file(join(dotfiles, "tag-pi", "skills", "work-report", "SKILL.md"));
	file(join(dotfiles, "tag-pi", "skills", "work-report", "helper.py"));
	track(dotfiles, "tag-pi");
	const listed = join(t.agentDir, "skills", "work-report");
	mkdirSync(listed, { recursive: true });
	symlinkSync(real, join(listed, "SKILL.md"));
	symlinkSync(join(dotfiles, "tag-pi", "skills", "work-report", "helper.py"), join(listed, "helper.py"));
	const sources = t.sources({ commands: [command("skill:work-report", "skill", topLevel(join(listed, "SKILL.md")))] });
	assert.deepEqual(await resolveTarget(idea("skill", "work-report"), sources), {
		ok: true,
		target: { path: `${t.root}/dotfiles/tag-pi/skills/work-report/SKILL.md`, unit: `${t.root}/dotfiles/tag-pi/skills/work-report`, repo: `${t.root}/dotfiles` },
	});
});

test("a linked file whose repository does not track it, or that sits elsewhere there, still builds a copy of the listed folder", async () => {
	const t = setup();
	const dotfiles = gitRepo(join(t.root, "dotfiles"));
	const untracked = file(join(dotfiles, "skills", "work-report", "SKILL.md"));
	const listed = join(t.agentDir, "skills", "work-report");
	mkdirSync(listed, { recursive: true });
	symlinkSync(untracked, join(listed, "SKILL.md"));
	const sources = t.sources({ commands: [command("skill:work-report", "skill", topLevel(join(listed, "SKILL.md")))] });
	const copy = { ok: true, target: { path: `${t.root}/dotfiles/skills/work-report/SKILL.md`, unit: `${t.root}/agent/skills/work-report` } };
	assert.deepEqual(await resolveTarget(idea("skill", "work-report"), sources), copy);
	const renamed = file(join(dotfiles, "other", "README.md"));
	track(dotfiles, "other");
	const listedTwo = join(t.agentDir, "skills", "renamed");
	mkdirSync(listedTwo, { recursive: true });
	symlinkSync(renamed, join(listedTwo, "SKILL.md"));
	const renamedSources = t.sources({ commands: [command("skill:renamed", "skill", topLevel(join(listedTwo, "SKILL.md")))] });
	assert.deepEqual(await resolveTarget(idea("skill", "renamed"), renamedSources), { ok: true, target: { path: renamed, unit: listedTwo } });
});

test("a prompt template is found with or without its slash", async () => {
	const t = setup();
	const template = file(join(t.agentDir, "prompts", "review.md"));
	const sources = t.sources({ commands: [command("review", "prompt", topLevel(template))] });
	const expected = { ok: true, target: { path: `${t.root}/agent/prompts/review.md`, unit: `${t.root}/agent/prompts/review.md` } };
	assert.deepEqual(await resolveTarget(idea("prompt-template", "/review"), sources), expected);
	assert.deepEqual(await resolveTarget(idea("prompt-template", "review"), sources), expected);
});

test("an extension is found by its listed path, its folder or its package name, with or without the scope", async () => {
	const t = setup();
	const pkg = join(t.root, "src", "pi-thing");
	file(join(pkg, "package.json"), JSON.stringify({ name: "@me/pi-thing", pi: { extensions: ["./index.ts"] } }));
	const entry = file(join(pkg, "index.ts"));
	const sources = t.sources({ tools: [tool("thing_tool", { path: entry, scope: "user", origin: "package", source: "../src/pi-thing", baseDir: pkg })] });
	for (const name of ["~/src/pi-thing/index.ts", `${t.root}/src/pi-thing`, "@me/pi-thing", "pi-thing"]) {
		assert.deepEqual(await resolveTarget(idea("extension", name), sources), { ok: true, target: { path: `${t.root}/src/pi-thing/index.ts`, unit: `${t.root}/src/pi-thing` } }, name);
	}
});

test("a top-level extension builds its file, a folder extension its folder, a hook-only one as discovered", async () => {
	const t = setup();
	const single = file(join(t.agentDir, "extensions", "session-name.ts"));
	const folder = file(join(t.agentDir, "extensions", "multi", "index.ts"));
	const hooks = file(join(t.agentDir, "extensions", "guard.ts"));
	const sources = t.sources({
		commands: [command("session-name", "extension", topLevel(single)), command("multi", "extension", topLevel(folder))],
		extensions: [single, join(t.agentDir, "extensions", "multi"), hooks],
	});
	assert.deepEqual(await resolveTarget(idea("extension", "~/agent/extensions/session-name.ts"), sources), {
		ok: true,
		target: { path: `${t.root}/agent/extensions/session-name.ts`, unit: `${t.root}/agent/extensions/session-name.ts` },
	});
	assert.deepEqual(await resolveTarget(idea("extension", "~/agent/extensions/multi/index.ts"), sources), {
		ok: true,
		target: { path: `${t.root}/agent/extensions/multi/index.ts`, unit: `${t.root}/agent/extensions/multi` },
	});
	assert.deepEqual(await resolveTarget(idea("extension", "~/agent/extensions/guard.ts"), sources), {
		ok: true,
		target: { path: `${t.root}/agent/extensions/guard.ts`, unit: `${t.root}/agent/extensions/guard.ts` },
	});
});

test("an npm package is built from its checkout, never from the installed copy", async () => {
	const t = setup();
	const installed = join(t.root, "npm", "node_modules", "@me", "yank");
	const entry = file(join(installed, "extensions", "yank.ts"));
	const checkout = gitRepo(join(t.root, "src", "pi-yank"));
	file(join(checkout, "package.json"), JSON.stringify({ name: "@me/yank" }));
	file(join(checkout, "extensions", "yank.ts"));
	track(checkout, "extensions/yank.ts");
	const info = { path: entry, scope: "user", origin: "package", source: "npm:@me/yank@1.2.0", baseDir: installed };
	const sources = t.sources({ commands: [command("yank", "extension", info)] });
	assert.deepEqual(await resolveTarget(idea("extension", "@me/yank"), t.sources({ ...sources, checkouts: new Map([["@me/yank", checkout]]) })), {
		ok: true,
		target: { path: `${t.root}/src/pi-yank/extensions/yank.ts`, unit: `${t.root}/src/pi-yank`, repo: `${t.root}/src/pi-yank` },
	});
	assert.deepEqual(await resolveTarget(idea("extension", "~/npm/node_modules/@me/yank/extensions/yank.ts"), sources), {
		ok: false,
		reason: "no extension named ~/npm/node_modules/@me/yank/extensions/yank.ts in the tooling list",
	});
	const skill = command("skill:yank-help", "skill", { ...info, path: file(join(installed, "skills", "yank-help", "SKILL.md")) });
	assert.deepEqual(await resolveTarget(idea("skill", "yank-help"), t.sources({ commands: [skill] })), { ok: false, reason: "the tooling list marks it as package, upstream" });
});

test("upstream, new, unknown, ambiguous and missing targets are refused with the reason", async () => {
	const t = setup();
	const a = join(t.root, "a");
	const b = join(t.root, "b");
	file(join(a, "package.json"), JSON.stringify({ name: "@a/thing" }));
	file(join(b, "package.json"), JSON.stringify({ name: "@b/thing" }));
	const local = (dir: string): ToolingSource => ({ path: join(dir, "index.ts"), scope: "user", origin: "package", source: dir, baseDir: dir });
	const sources = t.sources({
		tools: [tool("a_tool", local(a)), tool("b_tool", local(b))],
		commands: [command("skill:gone", "skill", topLevel(join(t.root, "skills", "gone", "SKILL.md")))],
	});
	const refused = async (i: Idea) => resolveTarget(i, sources);
	assert.deepEqual(await refused(idea("skill", "gone", { upstream: true })), { ok: false, reason: "it targets a package upstream; drafts for its maintainers are not built" });
	assert.deepEqual(await refused(idea("skill", "fresh", { change: "new" })), { ok: false, reason: "a new skill has no file to build from yet" });
	assert.deepEqual(await refused(idea("skill", "unknown")), { ok: false, reason: "no skill named unknown in the tooling list" });
	assert.deepEqual(await refused(idea("extension", "thing")), { ok: false, reason: `thing names more than one extension: ${a}, ${b}` });
	assert.deepEqual(await refused(idea("skill", "gone")), { ok: false, reason: `${t.root}/skills/gone/SKILL.md does not exist` });
});
