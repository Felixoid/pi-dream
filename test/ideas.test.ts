import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createDreamExtension } from "../src/extension.ts";
import { type Candidate, type Idea, parseCandidate, parseIdeaFile, serializeCandidate, serializeIdeaFile } from "../src/format.ts";
import { localPackageRoots, toolingInventory } from "../src/tooling.ts";
import { choose, type Dialog, fakeCtx, fakePi, type Responder, tempRoot } from "./helpers.ts";

const IDEA: Idea = {
	target: "skill",
	name: "pwk-executing-tasks",
	change: "revise",
	upstream: true,
	body: "## Problem\nCheckpoints pause too often.\n## Change\nBatch them.\n## Check\nFewer pauses.\n",
};
const EVIDENCE = [{ host: "mc-fel", date: "2026-12-01", session: "s-1", entry: "e-1", paraphrase: "the user waited on a checkpoint again" }];

test("an idea candidate round-trips, and a bad target or empty body is refused", () => {
	const candidate: Candidate = { action: "idea", evidence: EVIDENCE, rationale: "Recurring pauses.", idea: { ...IDEA, projects: ["github.com/o/r"] } };
	const text = serializeCandidate(candidate);
	assert.match(text, /^---\naction: idea\ntarget: skill\nname: pwk-executing-tasks\nchange: revise\nupstream: "true"\nproject: github.com\/o\/r\n/);
	const parsed = parseCandidate(text);
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	assert.deepEqual(parsed.candidate.idea, { ...IDEA, projects: ["github.com/o/r"] });
	assert.equal(parsed.candidate.target, undefined);
	const bad = parseCandidate(text.replace("target: skill", "target: notes/core/x.md"));
	assert.ok(!bad.ok && /an idea targets one of agents-rule, skill, prompt-template, extension/.test(bad.error));
	const empty = parseCandidate(`${text.slice(0, text.indexOf("---\n", 4) + 4)}\n`);
	assert.ok(!empty.ok && /the body must say the problem/.test(empty.error));
});

test("an idea file round-trips with its status, seen lines and drop reason", () => {
	const file = { status: "dropped" as const, idea: IDEA, seen: ["mc-fel 2026-12-01 s-1"], created: "2026-12-02", updated: "2026-12-03", reason: "not worth it" };
	const parsed = parseIdeaFile(serializeIdeaFile(file));
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	assert.deepEqual(parsed.file, file);
	assert.ok(!parseIdeaFile(serializeIdeaFile(file).replace("status: dropped", "status: maybe")).ok);
});

test("the tooling inventory lists skills, templates and extensions with their owners, skipping built-ins", () => {
	const home = "/Users/u";
	const text = toolingInventory(
		[
			{ name: "skill:writing-tests", description: "Use when\nwriting tests", source: "skill", sourceInfo: { path: "/Users/u/.pi/agent/skills/writing-tests/SKILL.md", scope: "user", origin: "top-level" } },
			{ name: "pwk-status", description: "Show status", source: "skill", sourceInfo: { path: "/Users/u/.npm/pwk/skills/pwk-status/SKILL.md", scope: "user", origin: "package" } },
			{ name: "review", description: "Review a PR", source: "prompt", sourceInfo: { path: "/repo/.pi/prompts/review.md", scope: "project", origin: "top-level" } },
			{ name: "dream", description: "Dream", source: "extension", sourceInfo: { path: "/Users/u/pi-dream/src/extension.ts", scope: "user", origin: "top-level" } },
		],
		[
			{ name: "read", description: "Read a file", sourceInfo: { path: "<builtin:read>" } },
			{ name: "lens_diagnostics", description: "x".repeat(300), sourceInfo: { path: "/Users/u/.npm/pi-lens/index.ts", scope: "user", origin: "package" } },
		],
		home,
	);
	assert.match(text, /## Skills\n\n- writing-tests: Use when writing tests \(~\/\.pi\/agent\/skills\/writing-tests\/SKILL\.md; yours\)\n- pwk-status: Show status \(~\/\.npm\/pwk\/skills\/pwk-status\/SKILL\.md; package, upstream\)/);
	assert.match(text, /## Prompt templates\n\n- \/review: Review a PR \(\/repo\/\.pi\/prompts\/review\.md; project\)/);
	assert.match(text, /- ~\/pi-dream\/src\/extension\.ts \(yours\)\n {2}- \/dream: Dream/);
	assert.match(text, /- ~\/\.npm\/pi-lens\/index\.ts \(package, upstream\)\n {2}- tool lens_diagnostics: x{199}…/);
	assert.doesNotMatch(text, /tool read/);
});

function setup() {
	const root = tempRoot();
	const memoryRoot = join(root, "memory");
	const write = (path: string, text: string) => {
		mkdirSync(dirname(join(memoryRoot, path)), { recursive: true });
		writeFileSync(join(memoryRoot, path), text);
		return text;
	};
	const read = (path: string) => readFileSync(join(memoryRoot, path), "utf8");
	const command = async (name: string, args: string, respond: Responder[]) => {
		const pi = fakePi();
		createDreamExtension({ agentDir: join(root, "agent"), home: root, hostname: "mc-fel", env: { PI_DREAM_MEMORY: memoryRoot }, now: () => new Date("2026-12-03T12:00:00Z") }).extension(pi.api);
		const session = fakeCtx({ cwd: root, respond });
		await pi.command(name, args, session.ctx);
		return session;
	};
	const ideaCandidate = (idea: Idea = IDEA) => write("candidates/mc-fel/2026-12-02-batch-checkpoints.md", serializeCandidate({ action: "idea", evidence: EVIDENCE, rationale: "Recurring pauses.", idea }));
	return { root, memoryRoot, write, read, command, ideaCandidate };
}

const messages = (s: { notifications: Array<{ message: string }> }) => s.notifications.map((n) => n.message).join("\n");
const selectTitle = (d: Dialog) => (d.method === "select" ? d.title : "");

test("review shows an idea, and approving files it in ideas/ as open with its seen lines", async () => {
	const t = setup();
	t.ideaCandidate();
	const s = await t.command("dream-review", "", [
		(d) => {
			assert.match(selectTitle(d), /Idea: revise skill pwk-executing-tasks \(upstream\)/);
			assert.match(selectTitle(d), /## Problem\nCheckpoints pause too often\./);
			return choose("Approve")(d);
		},
	]);
	assert.deepEqual(readdirSync(join(t.memoryRoot, "candidates", "mc-fel")), []);
	const parsed = parseIdeaFile(t.read("ideas/batch-checkpoints.md"));
	assert.ok(parsed.ok);
	assert.deepEqual(parsed.file, { status: "open", idea: IDEA, seen: ["mc-fel 2026-12-01 s-1"], created: "2026-12-03", updated: "2026-12-03" });
	assert.match(messages(s), /wrote ideas\/batch-checkpoints\.md; act on it with \/dream ideas/);
});

test("an idea can be edited before approval, and rejecting one keeps its body in rejected/", async () => {
	const t = setup();
	t.ideaCandidate();
	await t.command("dream-review", "", [
		choose("Edit"),
		(d) => {
			assert.equal(d.method, "editor");
			return (d.method === "editor" ? d.prefill : "").replace("Batch them.", "Batch them per feature.");
		},
	]);
	assert.match(t.read("ideas/batch-checkpoints.md"), /Batch them per feature\./);
	t.ideaCandidate({ ...IDEA, name: "other" });
	await t.command("dream-review", "", [choose("Reject"), (d) => (assert.equal(d.method, "input"), "too niche")]);
	const rejected = t.read("rejected/2026-12-03-batch-checkpoints.md");
	assert.match(rejected, /action: idea\ntarget: skill\nname: other/);
	assert.match(rejected, /reason: too niche/);
	assert.match(rejected, /Proposed idea:\n## Problem/);
});

test("/dream ideas puts a work prompt in the editor, and marks ideas done or dropped", async () => {
	const t = setup();
	t.write("ideas/upstream.md", serializeIdeaFile({ status: "open", idea: IDEA, seen: [] }));
	t.write("ideas/local.md", serializeIdeaFile({ status: "open", idea: { ...IDEA, name: "my-skill", upstream: false }, seen: [] }));
	t.write("ideas/old.md", serializeIdeaFile({ status: "done", idea: { ...IDEA, name: "finished" }, seen: [] }));
	const work = await t.command("dream", "ideas", [
		(d) => {
			assert.deepEqual(d.method === "select" ? d.options : [], [
				"revise skill my-skill (ideas/local.md)",
				"revise skill pwk-executing-tasks (upstream) (ideas/upstream.md)",
			]);
			return choose("revise skill pwk-executing-tasks")(d);
		},
		choose("Work on it"),
	]);
	assert.equal(work.editorText.length, 1);
	assert.match(work.editorText[0]!, /^Work on this pi-dream tooling idea from \S+ideas\/upstream\.md: revise skill pwk-executing-tasks \(upstream\)\./);
	assert.match(work.editorText[0]!, /## Change\nBatch them\./);
	assert.match(work.editorText[0]!, /do not edit the installed files\. Draft an issue or a PR description[\s\S]*post nothing/);
	await t.command("dream", "ideas", [choose("revise skill my-skill"), choose("Mark as done"), choose("revise skill pwk-executing-tasks"), choose("Drop it"), (d) => (assert.equal(d.method, "input"), "solved upstream")]);
	const done = parseIdeaFile(t.read("ideas/local.md"));
	const dropped = parseIdeaFile(t.read("ideas/upstream.md"));
	assert.ok(done.ok && dropped.ok);
	assert.equal(done.file.status, "done");
	assert.equal(done.file.updated, "2026-12-03");
	assert.equal(dropped.file.status, "dropped");
	assert.equal(dropped.file.reason, "solved upstream");
	const none = await t.command("dream", "ideas", []);
	assert.match(messages(none), /no open ideas/);
});

test("a local idea's work prompt asks for a plan first", async () => {
	const t = setup();
	t.write("ideas/local.md", serializeIdeaFile({ status: "open", idea: { ...IDEA, upstream: false }, seen: [] }));
	const s = await t.command("dream", "ideas", [choose("revise skill"), choose("Work on it")]);
	assert.match(s.editorText[0]!, /Plan the change first and wait for my approval before editing files\./);
	assert.ok(existsSync(join(t.memoryRoot, "ideas", "local.md")));
});

test("a package loaded from a local path, or from npm with its checkout at hand, is the user's", () => {
	const sources = [
		{ path: "/Users/u/src/pi-dream/index.ts", scope: "user", origin: "package", source: "../../src/pi-dream", baseDir: "/Users/u/src/pi-dream" },
		{ path: "/Users/u/.pi/agent/npm/node_modules/@u/yank/yank.ts", scope: "user", origin: "package", source: "npm:@u/yank@0.4.3", baseDir: "/Users/u/.pi/agent/npm/node_modules/@u/yank" },
		{ path: "/Users/u/.pi/agent/npm/node_modules/pi-lens/index.ts", scope: "user", origin: "package", source: "npm:pi-lens", baseDir: "/Users/u/.pi/agent/npm/node_modules/pi-lens" },
		{ path: "/Users/u/.pi/agent/git/github.com/o/kit/index.ts", scope: "user", origin: "package", source: "git:github.com/o/kit", baseDir: "/Users/u/.pi/agent/git/github.com/o/kit" },
	];
	assert.deepEqual(localPackageRoots(sources), ["/Users/u/src/pi-dream"]);
	const text = toolingInventory(
		[
			{ name: "dream", description: "Dream", source: "extension", sourceInfo: sources[0]! },
			{ name: "y", description: "Yank", source: "extension", sourceInfo: sources[1]! },
			{ name: "lens", description: "Lens", source: "extension", sourceInfo: sources[2]! },
			{ name: "kit", description: "Kit", source: "extension", sourceInfo: sources[3]! },
		],
		[],
		"/Users/u",
		{ checkouts: new Map([["@u/yank", "/Users/u/src/pi-yank"]]) },
	);
	assert.match(text, /- ~\/src\/pi-dream\/index\.ts \(yours\)\n/);
	assert.match(text, /- ~\/\.pi\/agent\/npm\/node_modules\/@u\/yank\/yank\.ts \(yours, source at ~\/src\/pi-yank\)\n/);
	assert.match(text, /- ~\/\.pi\/agent\/npm\/node_modules\/pi-lens\/index\.ts \(package, upstream\)\n/);
	assert.match(text, /- ~\/\.pi\/agent\/git\/github\.com\/o\/kit\/index\.ts \(package, upstream\)\n/);
});

test("the inventory adds discovered hook-only extensions, without repeating ones that registered something", () => {
	const text = toolingInventory(
		[{ name: "dream", description: "Dream", source: "extension", sourceInfo: { path: "/Users/u/pi-dream/src/extension.ts", scope: "user", origin: "top-level" } }],
		[],
		"/Users/u",
		{ extensions: ["/Users/u/.pi/agent/extensions/git-root-protection.ts", "/Users/u/pi-dream", "/repo/.pi/extensions/local.ts"], cwd: "/repo" },
	);
	assert.match(text, /- ~\/\.pi\/agent\/extensions\/git-root-protection\.ts \(yours\)\n {2}- hooks only: registers no command or tool/);
	assert.match(text, /- \/repo\/\.pi\/extensions\/local\.ts \(project\)/);
	assert.doesNotMatch(text, /- ~\/pi-dream \(/);
});
