import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createDreamExtension } from "../../src/extension.ts";
import { type Candidate, parseCandidate, serializeCandidate } from "../../src/core/candidate.ts";
import { type Idea, type IdeaBuild, parseIdeaFile, serializeIdeaFile } from "../../src/core/idea-file.ts";
import { prepareCopy } from "../../src/build/copy.ts";
import { markBuilt, markBuildFailed } from "../../src/ideas/store.ts";
import { localPackageRoots, toolingInventory } from "../../src/core/tooling.ts";
import { choose, type Dialog, fakeCtx, fakePi, type Responder, tempRoot } from "../helpers.ts";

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

function worktreeBuild(root: string): IdeaBuild {
	return {
		kind: "worktree",
		folder: `${root}/builds/b-1`,
		checkout: `${root}/builds/b-1/checkout`,
		repo: `${root}/repo`,
		branch: "dream/batch-checkpoints",
		base: "0123abc",
		check: "passed",
		landed: false,
		date: "2026-12-03",
	};
}

test("a built idea round-trips with its build, and a broken build is refused", () => {
	const file = { status: "built" as const, idea: IDEA, seen: [], build: worktreeBuild("/dreams") };
	const text = serializeIdeaFile(file);
	const block = [
		"build:",
		"  kind: worktree",
		"  folder: /dreams/builds/b-1",
		"  checkout: /dreams/builds/b-1/checkout",
		"  repo: /dreams/repo",
		"  branch: dream/batch-checkpoints",
		"  base: 0123abc",
		"  check: passed",
		'  landed: "false"',
		"  date: 2026-12-03",
		"---",
	].join("\n");
	assert.ok(text.includes(block), text);
	assert.deepEqual(parseIdeaFile(text), { ok: true, file });

	const copy = { status: "built" as const, idea: IDEA, seen: [], build: { kind: "copy" as const, folder: "/dreams/builds/b-2", checkout: "/dreams/builds/b-2/checkout", target: "/agent/skills/x", check: "none" as const, landed: true, date: "2026-12-03" } };
	assert.deepEqual(parseIdeaFile(serializeIdeaFile(copy)), { ok: true, file: copy });
	assert.deepEqual(parseIdeaFile(serializeIdeaFile(copy).replace("  target: /agent/skills/x\n", "")), { ok: false, error: "build.target: required for a copy build" });

	assert.deepEqual(parseIdeaFile(serializeIdeaFile({ status: "built", idea: IDEA, seen: [] })), { ok: false, error: "build: required for a built idea" });
	assert.deepEqual(parseIdeaFile(text.replace("  branch: dream/batch-checkpoints\n", "")), { ok: false, error: "build.branch: required for a worktree build" });
	assert.deepEqual(parseIdeaFile(text.replace('landed: "false"', "landed: maybe")), { ok: false, error: "build.landed: expected true or false" });
	assert.deepEqual(parseIdeaFile(text.replace("check: passed", "check: green")), { ok: false, error: "build.check: expected one of passed, failed, none" });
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
	const loaded = () => {
		const pi = fakePi();
		createDreamExtension({ agentDir: join(root, "agent"), home: root, hostname: "mc-fel", env: { PI_DREAM_MEMORY: memoryRoot }, now: () => new Date("2026-12-03T12:00:00Z") }).extension(pi.api);
		return pi;
	};
	const command = async (name: string, args: string, respond: Responder[]) => {
		const session = fakeCtx({ cwd: root, respond });
		await loaded().command(name, args, session.ctx);
		return session;
	};
	const tool = (params: Record<string, unknown>) => loaded().tool("dream_idea_done", params);
	const ideaCandidate = (idea: Idea = IDEA) => write("candidates/mc-fel/2026-12-02-batch-checkpoints.md", serializeCandidate({ action: "idea", evidence: EVIDENCE, rationale: "Recurring pauses.", idea }));
	return { root, memoryRoot, write, read, command, tool, ideaCandidate };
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
	assert.match(messages(s), /wrote ideas\/batch-checkpoints\.md; act on it with \/dream-ideas/);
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
	await t.command("dream-review", "", [choose("Reject"), choose("too niche")]);
	const rejected = t.read("rejected/2026-12-03-batch-checkpoints.md");
	assert.match(rejected, /action: idea\ntarget: skill\nname: other/);
	assert.match(rejected, /reason: too niche/);
	assert.match(rejected, /Proposed idea:\n## Problem/);
});

test("/dream-ideas puts a work prompt in the editor, and marks ideas done or dropped", async () => {
	const t = setup();
	t.write("ideas/upstream.md", serializeIdeaFile({ status: "open", idea: IDEA, seen: [] }));
	t.write("ideas/local.md", serializeIdeaFile({ status: "open", idea: { ...IDEA, name: "my-skill", upstream: false }, seen: [] }));
	t.write("ideas/old.md", serializeIdeaFile({ status: "done", idea: { ...IDEA, name: "finished" }, seen: [] }));
	const work = await t.command("dream-ideas", "", [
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
	await t.command("dream-ideas", "", [choose("revise skill my-skill"), choose("Mark as done"), choose("revise skill pwk-executing-tasks"), choose("Drop it"), (d) => (assert.equal(d.method, "input"), "solved upstream")]);
	const done = parseIdeaFile(t.read("ideas/local.md"));
	const dropped = parseIdeaFile(t.read("ideas/upstream.md"));
	assert.ok(done.ok && dropped.ok);
	assert.equal(done.file.status, "done");
	assert.equal(done.file.updated, "2026-12-03");
	assert.equal(dropped.file.status, "dropped");
	assert.equal(dropped.file.reason, "solved upstream");
	assert.deepEqual(t.read("outcomes/mc-fel.jsonl").trimEnd().split("\n").map((l) => JSON.parse(l) as unknown), [
		{ date: "2026-12-03", source: "ideas", outcome: "done", kind: "idea", action: "idea", subject: "local", by: "user" },
		{ date: "2026-12-03", source: "ideas", outcome: "dropped", kind: "idea", action: "idea", subject: "upstream", reason: "solved upstream", by: "user" },
	]);
	const none = await t.command("dream-ideas", "", []);
	assert.match(messages(none), /no open or built ideas/);
});

const LOCAL_IDEA: Idea = { ...IDEA, upstream: false };
const DISCARD = "Discard the build (the idea goes back to open)";

function writeSummary(build: IdeaBuild, text: string): void {
	mkdirSync(build.folder, { recursive: true });
	writeFileSync(join(build.folder, "summary.md"), text);
}

test("/dream-ideas shows a built idea's build and summary, and Mark as done keeps the build", async () => {
	const t = setup();
	const build = worktreeBuild(t.root);
	writeSummary(build, "Batched the checkpoints.\n\nCommit: Batch checkpoints\n");
	t.write("ideas/built.md", serializeIdeaFile({ status: "built", idea: LOCAL_IDEA, seen: [], build }));
	t.write("ideas/open.md", serializeIdeaFile({ status: "open", idea: { ...LOCAL_IDEA, name: "my-skill" }, seen: [] }));
	await t.command("dream-ideas", "", [
		(d) => {
			assert.deepEqual(d.method === "select" ? d.options : [], ["revise skill pwk-executing-tasks (ideas/built.md, built)", "revise skill my-skill (ideas/open.md)"]);
			return choose("revise skill pwk-executing-tasks")(d);
		},
		(d) => {
			assert.equal(
				selectTitle(d),
				[
					"revise skill pwk-executing-tasks",
					"",
					"Built in a worktree on 2026-12-03, check passed, not committed.",
					`Checkout: ${t.root}/builds/b-1/checkout`,
					"Branch: dream/batch-checkpoints from 0123abc",
					"",
					"Batched the checkpoints.",
					"",
					"Commit: Batch checkpoints",
				].join("\n"),
			);
			assert.deepEqual(d.method === "select" ? d.options : [], [SHOW_DIFF, LAND, ASK, "Mark as done", DISCARD, "Back"]);
			return choose("Mark as done")(d);
		},
		() => undefined,
	]);
	assert.deepEqual(parseIdeaFile(t.read("ideas/built.md")), { ok: true, file: { status: "done", idea: LOCAL_IDEA, seen: [], updated: "2026-12-03", build } });
	assert.deepEqual(JSON.parse(t.read("outcomes/mc-fel.jsonl")), { date: "2026-12-03", source: "ideas", outcome: "done", kind: "idea", action: "idea", subject: "built", by: "user" });
});

test("discarding a build sends the idea back to open with the reason and shows the cleanup commands, running none", async () => {
	const t = setup();
	const build = worktreeBuild(t.root);
	writeSummary(build, "Batched the checkpoints.\n");
	t.write("ideas/built.md", serializeIdeaFile({ status: "built", idea: LOCAL_IDEA, seen: [], build }));
	const s = await t.command("dream-ideas", "", [
		choose("revise skill pwk-executing-tasks"),
		choose(DISCARD),
		(d) => (assert.equal(d.method, "input"), "rewrote the whole skill"),
		(d) => (assert.equal(d.method, "confirm"), false),
		() => undefined,
	]);
	assert.deepEqual(parseIdeaFile(t.read("ideas/built.md")), { ok: true, file: { status: "open", idea: LOCAL_IDEA, seen: [], updated: "2026-12-03", reason: "rewrote the whole skill" } });
	assert.deepEqual(JSON.parse(t.read("outcomes/mc-fel.jsonl")), { date: "2026-12-03", source: "build", outcome: "discarded", kind: "idea", action: "idea", subject: "built", reason: "rewrote the whole skill" });
	assert.ok(
		messages(s).includes(
			[
				"pi-dream: ideas/built.md is open again.",
				"pi-dream: the build is still there until a later /dream-build prunes it; to remove it now:",
				`  git -C ${t.root}/repo worktree remove ${t.root}/builds/b-1/checkout`,
				`  git -C ${t.root}/repo branch -D dream/batch-checkpoints`,
				`  rm -rf ${t.root}/builds/b-1`,
			].join("\n"),
		),
		messages(s),
	);
	assert.ok(existsSync(join(build.folder, "summary.md")));
});

test("a finished build marks its idea built, dropping an old reason; a failed one keeps it open with the reason", async () => {
	const t = setup();
	const store = { memories: { shared: t.memoryRoot }, host: "mc-fel", today: "2026-12-04" };
	const text = t.write("ideas/idea.md", serializeIdeaFile({ status: "open", idea: LOCAL_IDEA, seen: [], reason: "rewrote the whole skill" }));
	const entry = { rel: "ideas/idea.md", text, file: { status: "open" as const, idea: LOCAL_IDEA, seen: [], reason: "rewrote the whole skill" } };
	const build = worktreeBuild(t.root);
	assert.equal(await markBuilt(store, entry, build, "check passed, not committed"), true);
	assert.deepEqual(parseIdeaFile(t.read("ideas/idea.md")), { ok: true, file: { status: "built", idea: LOCAL_IDEA, seen: [], updated: "2026-12-04", build } });
	assert.equal(await markBuildFailed(store, entry, "the builder changed nothing"), false, "the file changed since the entry was read");
	const again = { rel: "ideas/idea.md", text: t.write("ideas/idea.md", text), file: entry.file };
	assert.equal(await markBuildFailed(store, again, "the builder changed nothing"), true);
	assert.deepEqual(parseIdeaFile(t.read("ideas/idea.md")), { ok: true, file: { status: "open", idea: LOCAL_IDEA, seen: [], updated: "2026-12-04", reason: "the builder changed nothing" } });
	const events = t.read("outcomes/mc-fel.jsonl").trim().split("\n").map((line) => JSON.parse(line));
	assert.deepEqual(events, [
		{ date: "2026-12-04", source: "build", outcome: "built", kind: "idea", action: "idea", subject: "idea", reason: "check passed, not committed" },
		{ date: "2026-12-04", source: "build", outcome: "failed", kind: "idea", action: "idea", subject: "idea", reason: "the builder changed nothing" },
	]);
});

test("a copy, or a checkout the user made with --in, only gets the build folder in its cleanup commands", async () => {
	const t = setup();
	const copy: IdeaBuild = { kind: "copy", folder: `${t.root}/builds/b-2`, checkout: `${t.root}/builds/b-2/checkout`, target: `${t.root}/skills/copied`, check: "failed", landed: false, date: "2026-12-03" };
	const own: IdeaBuild = { ...worktreeBuild(t.root), folder: `${t.root}/builds/b-3`, checkout: `${t.root}/my checkout` };
	t.write("ideas/copy.md", serializeIdeaFile({ status: "built", idea: { ...LOCAL_IDEA, name: "copied" }, seen: [], build: copy }));
	t.write("ideas/own.md", serializeIdeaFile({ status: "built", idea: { ...LOCAL_IDEA, name: "own" }, seen: [], build: own }));
	const s = await t.command("dream-ideas", "", [
		choose("revise skill copied"),
		(d) => {
			assert.match(selectTitle(d), /^revise skill copied\n\nBuilt in a copy on 2026-12-03, check failed, not applied\.\nCheckout: \S+\/builds\/b-2\/checkout\nLive files: \S+\/skills\/copied\n\nNo summary in \S+\/builds\/b-2\.$/);
			return choose(DISCARD)(d);
		},
		() => "too big",
		() => false,
		choose("revise skill own"),
		choose(DISCARD),
		() => "wrong branch",
		() => false,
		() => undefined,
	]);
	assert.ok(messages(s).includes(`pi-dream: ideas/copy.md is open again.\npi-dream: the build is still there until a later /dream-build prunes it; to remove it now:\n  rm -rf ${t.root}/builds/b-2\n`), messages(s));
	assert.ok(messages(s).endsWith(`pi-dream: ideas/own.md is open again.\npi-dream: the build is still there until a later /dream-build prunes it; to remove it now:\n  rm -rf ${t.root}/builds/b-3`), messages(s));
});

const APPLY = "Apply the change to the live files";
const RESTORE = "Restore the live files from the backup";
const SHOW_DIFF = "Show the diff";
const LAND = "Land it in my checkout (uncommitted, you commit)";
const ASK = "Ask for changes (another builder round)";

/** A copy build of a live skill whose worker changed SKILL.md from "old" to "new". */
async function copyBuild(t: ReturnType<typeof setup>, name: string): Promise<{ live: string; build: IdeaBuild }> {
	const live = join(t.root, "skills", name);
	mkdirSync(live, { recursive: true });
	writeFileSync(join(live, "SKILL.md"), "old\n");
	const folder = join(t.root, "builds", name);
	const { checkout } = await prepareCopy({ unit: live, folder });
	writeFileSync(join(checkout, "SKILL.md"), "new\n");
	const build: IdeaBuild = { kind: "copy", folder, checkout, target: live, check: "passed", landed: false, date: "2026-12-03" };
	t.write(`ideas/${name}.md`, serializeIdeaFile({ status: "built", idea: { ...LOCAL_IDEA, name }, seen: [], build }));
	return { live, build };
}

const outcomes = (t: ReturnType<typeof setup>) => t.read("outcomes/mc-fel.jsonl").trimEnd().split("\n").map((l) => JSON.parse(l) as unknown);
const event = (outcome: string, reason?: string) => ({ date: "2026-12-03", source: "build", outcome, kind: "idea", action: "idea", subject: "report", ...(reason ? { reason } : {}) });

test("Apply writes a copy build to the live files and records it; discarding an applied copy restores first", async () => {
	const t = setup();
	const { live, build } = await copyBuild(t, "report");
	const s = await t.command("dream-ideas", "", [
		choose("revise skill report"),
		(d) => {
			assert.deepEqual(d.method === "select" ? d.options : [], [SHOW_DIFF, APPLY, ASK, "Mark as done", DISCARD, "Back"]);
			return choose(APPLY)(d);
		},
		(d) => {
			assert.match(selectTitle(d), /check passed, applied\./, "the review stays open with the new state");
			assert.deepEqual(d.method === "select" ? d.options : [], [SHOW_DIFF, RESTORE, ASK, "Mark as done", DISCARD, "Back"]);
			return choose(DISCARD)(d);
		},
		() => "not needed after all",
		() => false,
		() => undefined,
	]);
	assert.equal(readFileSync(join(live, "SKILL.md"), "utf8"), "old\n");
	const said = [`pi-dream: applied 1 file in ${live}: SKILL.md.`, `pi-dream: restored 1 file in ${live}: SKILL.md.`, "pi-dream: ideas/report.md is open again."].join("\n");
	assert.ok(messages(s).includes(said), messages(s));
	assert.deepEqual(parseIdeaFile(t.read("ideas/report.md")), { ok: true, file: { status: "open", idea: { ...LOCAL_IDEA, name: "report" }, seen: [], updated: "2026-12-03", reason: "not needed after all" } });
	assert.deepEqual(outcomes(t), [event("applied"), event("restored"), event("discarded", "not needed after all")]);
	assert.ok(existsSync(join(build.folder, "original", "SKILL.md")));
});

test("Apply after a live edit, or a discard whose restore meets one, changes nothing", async () => {
	const t = setup();
	const { live } = await copyBuild(t, "report");
	writeFileSync(join(live, "SKILL.md"), "edited by hand\n");
	const before = t.read("ideas/report.md");
	const refused = await t.command("dream-ideas", "", [choose("revise skill report"), choose(APPLY), () => undefined, () => undefined]);
	assert.ok(messages(refused).includes(`pi-dream: Apply stopped: these files changed in ${live} since the build: SKILL.md; nothing was written`), messages(refused));
	assert.equal(t.read("ideas/report.md"), before);
	assert.equal(existsSync(join(t.memoryRoot, "outcomes")), false);

	writeFileSync(join(live, "SKILL.md"), "old\n");
	await t.command("dream-ideas", "", [choose("revise skill report"), choose(APPLY), () => undefined, () => undefined]);
	writeFileSync(join(live, "SKILL.md"), "edited after apply\n");
	const discard = await t.command("dream-ideas", "", [choose("revise skill report"), choose(DISCARD), () => "no", () => undefined]);
	assert.match(messages(discard), /pi-dream: Restore stopped: /);
	assert.doesNotMatch(messages(discard), /open again/);
	const parsed = parseIdeaFile(t.read("ideas/report.md"));
	assert.ok(parsed.ok);
	assert.deepEqual({ status: parsed.file.status, landed: parsed.file.build?.landed }, { status: "built", landed: true });
	assert.equal(readFileSync(join(live, "SKILL.md"), "utf8"), "edited after apply\n");
	assert.deepEqual(outcomes(t), [event("applied")]);
});

test("a local idea's work prompt asks for a plan first, then for dream_idea_done with the file", async () => {
	const t = setup();
	t.write("ideas/local.md", serializeIdeaFile({ status: "open", idea: { ...IDEA, upstream: false }, seen: [] }));
	const s = await t.command("dream-ideas", "", [choose("revise skill"), choose("Work on it")]);
	assert.match(s.editorText[0]!, /Plan the change first and wait for my approval before editing files\./);
	assert.ok(s.editorText[0]!.endsWith(`When the change is made, call dream_idea_done with ${join(t.memoryRoot, "ideas", "local.md")} and one line on what changed and where.`));
	assert.ok(existsSync(join(t.memoryRoot, "ideas", "local.md")));
});

test("the work prompt names other open ideas for the same target and name, and only those", async () => {
	const t = setup();
	const rule3 = { ...IDEA, target: "agents-rule" as const, name: "Rule 3", upstream: false };
	t.write("ideas/rule3-a.md", serializeIdeaFile({ status: "open", idea: rule3, seen: [] }));
	t.write("ideas/rule3-b.md", serializeIdeaFile({ status: "open", idea: rule3, seen: [] }));
	t.write("ideas/rule3-old.md", serializeIdeaFile({ status: "done", idea: rule3, seen: [] }));
	t.write("ideas/rule1.md", serializeIdeaFile({ status: "open", idea: { ...rule3, name: "Rule 1" }, seen: [] }));
	const s = await t.command("dream-ideas", "", [choose("revise agents-rule Rule 3 (ideas/rule3-a.md)"), choose("Work on it")]);
	const line = `Other open ideas for the same agents-rule, to read before planning and close too if this change settles them: ${join(t.memoryRoot, "ideas", "rule3-b.md")}.`;
	assert.ok(s.editorText[0]!.includes(`\n${line}\nPlan the change first`), s.editorText[0]);
	const alone = await t.command("dream-ideas", "", [choose("revise agents-rule Rule 1"), choose("Work on it")]);
	assert.doesNotMatch(alone.editorText[0]!, /Other open ideas/);
});

test("an upstream idea's work prompt asks for dream_idea_done only after the user posts the draft", async () => {
	const t = setup();
	t.write("ideas/upstream.md", serializeIdeaFile({ status: "open", idea: IDEA, seen: [] }));
	const s = await t.command("dream-ideas", "", [choose("revise skill"), choose("Work on it")]);
	assert.ok(s.editorText[0]!.endsWith(`Once I have posted it, call dream_idea_done with ${join(t.memoryRoot, "ideas", "upstream.md")} and one line on where it went.`));
});

test("dream_idea_done marks an open idea done with the summary and logs it, by path, ideas/ path or slug", async () => {
	const t = setup();
	for (const name of ["a", "b", "c"]) t.write(`ideas/rule-${name}.md`, serializeIdeaFile({ status: "open", idea: { ...IDEA, target: "agents-rule", name: `Rule ${name}`, upstream: false }, seen: [] }));
	const result = await t.tool({ idea: join(t.memoryRoot, "ideas", "rule-a.md"), summary: "Rule a reworded in AGENTS.md" });
	assert.deepEqual(result.content, [{ type: "text", text: "pi-dream: ideas/rule-a.md marked done." }]);
	await t.tool({ idea: "ideas/rule-b.md", summary: "covered by the Rule a change\nmore detail" });
	await t.tool({ idea: "rule-c", summary: "Rule c reworded" });
	const a = parseIdeaFile(t.read("ideas/rule-a.md"));
	assert.ok(a.ok);
	assert.deepEqual({ status: a.file.status, updated: a.file.updated, reason: a.file.reason }, { status: "done", updated: "2026-12-03", reason: "Rule a reworded in AGENTS.md" });
	assert.deepEqual(t.read("outcomes/mc-fel.jsonl").trimEnd().split("\n").map((l) => JSON.parse(l) as unknown), [
		{ date: "2026-12-03", source: "ideas", outcome: "done", kind: "idea", action: "idea", subject: "rule-a", reason: "Rule a reworded in AGENTS.md", by: "agent" },
		{ date: "2026-12-03", source: "ideas", outcome: "done", kind: "idea", action: "idea", subject: "rule-b", reason: "covered by the Rule a change", by: "agent" },
		{ date: "2026-12-03", source: "ideas", outcome: "done", kind: "idea", action: "idea", subject: "rule-c", reason: "Rule c reworded", by: "agent" },
	]);
});

test("dream_idea_done also closes a built idea, keeping its build", async () => {
	const t = setup();
	const build = worktreeBuild(t.root);
	t.write("ideas/built.md", serializeIdeaFile({ status: "built", idea: LOCAL_IDEA, seen: [], build }));
	await t.tool({ idea: "built", summary: "merged the dream branch" });
	assert.deepEqual(parseIdeaFile(t.read("ideas/built.md")), { ok: true, file: { status: "done", idea: LOCAL_IDEA, seen: [], updated: "2026-12-03", reason: "merged the dream branch", build } });
});

test("dream_idea_done refuses a closed, missing, outside or invalid idea and an empty summary, writing nothing", async () => {
	const t = setup();
	const done = t.write("ideas/old.md", serializeIdeaFile({ status: "done", idea: IDEA, seen: [] }));
	const open = t.write("ideas/open.md", serializeIdeaFile({ status: "open", idea: IDEA, seen: [] }));
	t.write("ideas/broken.md", "---\nstatus: open\n---\n");
	t.write("notes/core/x.md", "---\nkind: core\n---\nX.\n");
	await assert.rejects(t.tool({ idea: "ideas/old.md", summary: "again" }), /ideas\/old\.md is already done/);
	await assert.rejects(t.tool({ idea: "ideas/gone.md", summary: "x" }), /ideas\/gone\.md does not exist/);
	await assert.rejects(t.tool({ idea: "../notes/core/x.md", summary: "x" }), /is not an idea file/);
	await assert.rejects(t.tool({ idea: join(t.memoryRoot, "notes", "core", "x.md"), summary: "x" }), /is not an idea file/);
	await assert.rejects(t.tool({ idea: "broken", summary: "x" }), /ideas\/broken\.md is not a valid idea/);
	await assert.rejects(t.tool({ idea: "open", summary: "  \n" }), /say in one line what changed/);
	assert.equal(t.read("ideas/old.md"), done);
	assert.equal(t.read("ideas/open.md"), open);
	assert.ok(!existsSync(join(t.memoryRoot, "outcomes")));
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
