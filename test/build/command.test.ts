import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildPreview, changeLine, parseBuildArgs } from "../../src/build/command.ts";
import { buildCompletions } from "../../src/ui/completions.ts";
import { BUILDER_DEFAULTS, type BuilderConfig } from "../../src/core/settings-schema.ts";
import { createDreamExtension } from "../../src/extension.ts";
import { type Idea, parseIdeaFile, serializeIdeaFile } from "../../src/core/idea-file.ts";
import { choose, type Dialog, fakeCtx, fakePi, GIT_ENV, gitRepo, type Responder, type Round, tempRoot, writeFakeBuilder } from "../helpers.ts";

const BODY = "## Problem\nClaims go unchecked.\n## Change\nVerify sources.\n## Check\nFewer wrong claims.\n";
const OWN: Idea = { target: "skill", name: "work-report", change: "revise", upstream: false, body: BODY };
const UPSTREAM: Idea = { target: "skill", name: "pwk-executing-tasks", change: "revise", upstream: true, body: BODY };

test("build arguments: a slug and flags, subcommands alone, and refusals for anything else", () => {
	assert.deepEqual(parseBuildArgs(""), {});
	assert.deepEqual(parseBuildArgs("verify-sources --base main --model a/b --thinking high"), { slug: "verify-sources", base: "main", model: "a/b", thinking: "high" });
	assert.deepEqual(parseBuildArgs("--in ~/src/repo verify-sources"), { in: "~/src/repo", slug: "verify-sources" });
	assert.deepEqual(parseBuildArgs("cancel"), { subcommand: "cancel" });
	assert.deepEqual(parseBuildArgs("update"), { subcommand: "update" });
	assert.deepEqual(parseBuildArgs("cancel now"), { error: '/dream-build cancel takes nothing after it, not "now"' });
	assert.match(parseBuildArgs("a b").error ?? "", /does not understand "b"/);
	assert.match(parseBuildArgs("--modle a/b").error ?? "", /does not understand "--modle"/);
	assert.match(parseBuildArgs("--model").error ?? "", /does not understand "--model"/);
	assert.deepEqual(parseBuildArgs("x --in /r --base main"), { error: "--in builds on the HEAD of your checkout; it does not take --base" });
	assert.deepEqual(parseBuildArgs("x --thinking loud"), { error: "--thinking loud is not a thinking level" });
});

test("build completions: subcommands and slugs first, then flags; models after --model, nothing after --in or --base", () => {
	const values = (text: string) => buildCompletions(text, ["verify-sources", "work-report-date"], [{ provider: "a", id: "b" }])?.map((c) => c.value) ?? null;
	assert.deepEqual(values(""), ["cancel", "update", "verify-sources ", "work-report-date ", "--in ", "--base ", "--model ", "--thinking "]);
	assert.deepEqual(values("wo"), ["work-report-date "]);
	assert.deepEqual(values("verify-sources "), ["verify-sources --in ", "verify-sources --base ", "verify-sources --model ", "verify-sources --thinking "]);
	assert.deepEqual(values("verify-sources --model "), ["verify-sources --model a/b "]);
	assert.deepEqual(values("verify-sources --thinking h"), ["verify-sources --thinking high "]);
	assert.equal(values("x --in "), null);
	assert.equal(values("x --base ma"), null);
	assert.equal(values("cancel "), null);
});

test("the dialog says what the build does: checkout, check, finish, limits, extensions, model, related ideas, updates", () => {
	const builder: BuilderConfig = { ...BUILDER_DEFAULTS, extensions: [], contextFiles: [], checks: {} };
	const text = buildPreview({
		buildable: { entry: { rel: "ideas/verify-sources.md", text: "", file: { status: "open", idea: OWN, seen: [] } }, target: { path: "/r/skills/work-report/SKILL.md", unit: "/r/skills/work-report", repo: "/r" } },
		checkout: "a new worktree of /r on branch dream/verify-sources from HEAD (abc1234)",
		check: "npm test",
		builder,
		extensions: ["/x/provider.ts", "npm:pi-lens"],
		model: { value: "a/b", source: "flag" },
		thinking: { source: "default" },
		related: 2,
		updates: ["pi-lens"],
	});
	assert.equal(
		text,
		[
			"revise skill work-report (ideas/verify-sources.md)",
			"Change: Verify sources.",
			"",
			"Target: /r/skills/work-report/SKILL.md",
			"Checkout: a new worktree of /r on branch dream/verify-sources from HEAD (abc1234)",
			"Check: npm test",
			"Finish: leave the change for your review",
			"Builder: bash on, git read, gh off",
			"Extensions: /x/provider.ts, npm:pi-lens",
			"Model: a/b (flag)",
			"Thinking: pi's default (default)",
			"Related open ideas: 2; the builder sees them too",
			"Builder extension updates available: pi-lens; /dream-build update installs them",
		].join("\n"),
	);
});

function setup(settings: Record<string, unknown> = {}) {
	const root = realpathSync(tempRoot());
	const agentDir = join(root, "agent");
	const dreamDir = join(root, "dreams");
	const memoryRoot = join(root, "memory");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(dreamDir, { recursive: true });
	writeFileSync(join(dreamDir, "settings.json"), JSON.stringify(settings));
	const repo = gitRepo(join(root, "repo"));
	const skill = join(repo, "skills", "work-report", "SKILL.md");
	mkdirSync(join(repo, "skills", "work-report"), { recursive: true });
	writeFileSync(skill, "old\n");
	execFileSync("git", ["-C", repo, "add", "-A"], { env: { ...process.env, ...GIT_ENV } });
	execFileSync("git", ["-C", repo, "commit", "-qm", "root"], { env: { ...process.env, ...GIT_ENV } });
	const base = execFileSync("git", ["-C", repo, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
	const writeIdea = (slug: string, idea: Idea) => {
		mkdirSync(join(memoryRoot, "ideas"), { recursive: true });
		writeFileSync(join(memoryRoot, "ideas", `${slug}.md`), serializeIdeaFile({ status: "open", idea, seen: [] }));
	};
	const planFile = join(root, "plan.json");
	const env = {
		...GIT_ENV,
		PI_DREAM_DIR: dreamDir,
		PI_DREAM_MEMORY: memoryRoot,
		PI_DREAM_WORKER_COMMAND: `${process.execPath} ${writeFakeBuilder(root)}`,
		FAKE_PLAN: planFile,
		FAKE_LOG: join(root, "fake-builder.jsonl"),
	};
	const dream = createDreamExtension({ agentDir, home: root, hostname: "mc-fel", env, now: () => new Date("2026-12-04T12:00:00") });
	const pi = fakePi({ piCommands: [{ name: "skill:work-report", source: "skill", sourceInfo: { path: skill, scope: "user", origin: "top-level" } }] });
	dream.extension(pi.api);
	/** `idle` makes the session idle, so a finished build opens its review; `widgets` collects what the widget shows. */
	const run = async (args: string, respond: Responder[], rounds: Round[] = [], session = { idle: false, widgets: [] as Array<string[] | undefined> }) => {
		writeFileSync(planFile, JSON.stringify({ rounds }));
		const fake = fakeCtx({ cwd: root, respond });
		fake.ctx.isIdle = () => session.idle;
		fake.ctx.ui.setWidget = (_key: string, lines: string[] | undefined) => session.widgets.push(lines);
		await pi.command("dream-build", args, fake.ctx);
		return fake;
	};
	const ideasCommand = async (respond: Responder[]) => {
		const fake = fakeCtx({ cwd: root, respond });
		await pi.command("dream-ideas", "", fake.ctx);
		return fake;
	};
	const idea = (slug: string) => parseIdeaFile(readFileSync(join(memoryRoot, "ideas", `${slug}.md`), "utf8"));
	const messages = (s: { notifications: Array<{ message: string }> }) => s.notifications.map((n) => n.message).join("\n");
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...process.env, ...GIT_ENV } }).trim();
	return { root, agentDir, dreamDir, memoryRoot, repo, skill, base, writeIdea, run, ideasCommand, idea, messages, dream, git };
}

const BUILD_IT = "Build it";

/** Answers the dialog before a build with Build it, after checking its text. */
const confirmed =
	(check: (message: string) => void): Responder =>
	(d: Dialog) => {
		assert.deepEqual(d.method === "select" ? d.options : [], [BUILD_IT, "Show the idea", "Cancel"]);
		check(d.method === "select" ? d.title : "");
		return BUILD_IT;
	};

test("/dream-build <slug> shows the dialog, prunes old builds and builds in the background", async () => {
	const t = setup({ builder: { keepBuilds: 1 } });
	t.writeIdea("verify-sources", OWN);
	mkdirSync(join(t.dreamDir, "builds", "20000101-000000-old"), { recursive: true });
	const s = await t.run(
		"verify-sources",
		[
			confirmed((message) => {
				assert.match(message, new RegExp(`Checkout: a new worktree of ${t.repo} on branch dream/verify-sources from HEAD \\(${t.base}\\)`));
				assert.match(message, /Model: test\/model \(session\)/);
				assert.match(message, /Check: none/);
			}),
		],
		[{ files: { "skills/work-report/SKILL.md": "new\n" } }],
	);
	await t.dream.settled();
	const file = t.idea("verify-sources");
	assert.ok(file.ok && file.file.status === "built", JSON.stringify(file));
	assert.equal(file.ok && file.file.build?.branch, "dream/verify-sources");
	assert.match(t.messages(s), /pi-dream: built ideas\/verify-sources\.md: check none after 1 round, not committed\. \/dream-build verify-sources reviews it\./);
	assert.deepEqual(readdirSync(join(t.dreamDir, "builds")).length, 1, "the old build was pruned");
	assert.deepEqual(s.dialogs.map((d) => d.method), ["select"], "a busy session gets no review dialog");
	assert.ok(!existsSync(join(t.dreamDir, "build.lock")), "the lock is released");
});

test("the list shows what to do with every open idea: build it, draft upstream, or why it cannot be built; declining starts nothing", async () => {
	const t = setup();
	t.writeIdea("verify-sources", OWN);
	t.writeIdea("checkpoints", UPSTREAM);
	t.writeIdea("ghost", { ...OWN, name: "ghost" });
	const s = await t.run("", [
		(d) => {
			assert.equal(d.method, "select");
			assert.deepEqual(d.method === "select" ? d.options : [], [
				`○ build: revise skill work-report (ideas/verify-sources.md) → worktree of ${t.repo}`,
				"◌ upstream: revise skill pwk-executing-tasks (upstream) (ideas/checkpoints.md): draft an issue or PR",
				"◌ cannot build: revise skill ghost (ideas/ghost.md): no skill named ghost in the tooling list",
			]);
			assert.equal(d.method === "select" ? d.title : "", "pi-dream builds: 1 to build, 1 upstream, 1 cannot be built");
			return choose("○ build: revise skill work-report")(d);
		},
		() => "Cancel",
		(d) => (assert.equal(d.method, "select", "declining goes back to the list"), undefined),
	]);
	assert.match(t.messages(s), /pi-dream: build not started\./);
	assert.ok(!existsSync(join(t.dreamDir, "builds")));
	assert.ok(!existsSync(join(t.dreamDir, "build.lock")));
	assert.deepEqual(t.idea("verify-sources"), { ok: true, file: { status: "open", idea: OWN, seen: [] } });
});

test("an upstream idea from the list puts its work prompt in the editor and closes the list", async () => {
	const t = setup();
	t.writeIdea("checkpoints", UPSTREAM);
	const s = await t.run("", [
		(d) => (assert.equal(d.method === "select" ? d.title : "", "pi-dream builds: 1 upstream"), options(d)[0]),
		(d) => {
			assert.match(d.method === "select" ? d.title : "", /^revise skill pwk-executing-tasks \(upstream\)\n\n## Problem\nClaims go unchecked\./);
			return choose("Work on it")(d);
		},
	]);
	assert.equal(s.editorText.length, 1);
	assert.match(s.editorText[0] ?? "", /Draft an issue or a PR description for its maintainers and show it to me; post nothing\./);
});

test("an idea that cannot be built can be dropped from the list, which then shows the rest", async () => {
	const t = setup();
	t.writeIdea("ghost", { ...OWN, name: "ghost" });
	t.writeIdea("checkpoints", UPSTREAM);
	await t.run("", [
		() => "◌ cannot build: revise skill ghost (ideas/ghost.md): no skill named ghost in the tooling list",
		choose("Drop it"),
		(d) => (assert.equal(d.method, "input"), "the skill is gone"),
		(d) => {
			assert.deepEqual(options(d), ["◌ upstream: revise skill pwk-executing-tasks (upstream) (ideas/checkpoints.md): draft an issue or PR"]);
			return undefined;
		},
	]);
	const file = t.idea("ghost");
	assert.ok(file.ok && file.file.status === "dropped" && file.file.reason === "the skill is gone", JSON.stringify(file));
});

test("a slug that cannot be built says why; with no ideas at all the user hears where they come from", async () => {
	const t = setup();
	const empty = await t.run("", []);
	assert.match(t.messages(empty), /pi-dream: no ideas to build or review; approved tooling ideas from \/dream-review land here\./);
	t.writeIdea("checkpoints", UPSTREAM);
	const named = await t.run("checkpoints", []);
	assert.match(t.messages(named), /pi-dream: cannot build checkpoints: it targets a package upstream/);
	const missing = await t.run("nope", []);
	assert.match(t.messages(missing), /pi-dream: cannot build nope: there is no open idea by that name\./);
});

test("a bad base stops the build before the dialog", async () => {
	const t = setup();
	t.writeIdea("verify-sources", OWN);
	const s = await t.run("verify-sources --base nope", []);
	assert.match(t.messages(s), new RegExp(`pi-dream: the build cannot start: nope is not a commit in ${t.repo}\\.`));
});

test("a build held by another live process is refused; /dream-build cancel stops a running build", async () => {
	const t = setup();
	t.writeIdea("verify-sources", OWN);
	writeFileSync(join(t.dreamDir, "build.lock"), `${process.ppid}\n`);
	const held = await t.run("verify-sources", []);
	assert.match(t.messages(held), new RegExp(`another pi process \\(pid ${process.ppid}\\) is building on this host`));
	writeFileSync(join(t.dreamDir, "build.lock"), "999999999\n");

	await t.run("verify-sources", [() => BUILD_IT], [{ sleepMs: 10_000 }]);
	const log = join(t.root, "fake-builder.jsonl");
	while (!existsSync(log)) await new Promise((r) => setTimeout(r, 20));
	const again = await t.run("verify-sources", []);
	assert.match(t.messages(again), /a build is already running; \/dream-build cancel stops it/);
	const cancel = await t.run("cancel", []);
	assert.match(t.messages(cancel), /cancelling the build/);
	await t.dream.settled();
	const file = t.idea("verify-sources");
	assert.ok(file.ok && file.file.status === "open" && file.file.reason === "the build was cancelled", JSON.stringify(file));
	const none = await t.run("cancel", []);
	assert.match(t.messages(none), /no build is running/);
});

test("/dream-build update runs pi update --extensions for the cache and says where the log is", async () => {
	const t = setup();
	const s = await t.run("update", []);
	const log = join(t.dreamDir, "extensions", "update.log");
	assert.match(t.messages(s), new RegExp(`pi-dream: updated the builder's cached extensions\\. Log: ${log}`));
	assert.equal(readFileSync(log, "utf8"), `fake update --extensions in ${join(t.dreamDir, "extensions")}\n`);
});

const SHOW_DIFF = "Show the diff";
const LAND = "Land it in my checkout (uncommitted, you commit)";
const ASK = "Ask for changes (another builder round)";
const CLEAN = "Clean up now (remove the checkout, its branch and the build folder)";
const SKILL_REL = "skills/work-report/SKILL.md";
const options = (d: Dialog) => (d.method === "select" ? d.options : []);

test("when the session is idle a finished build opens its review: the diff, landing in your checkout, done", async () => {
	const t = setup();
	t.writeIdea("verify-sources", OWN);
	const session = { idle: true, widgets: [] as Array<string[] | undefined> };
	const s = await t.run(
		"verify-sources",
		[
			() => BUILD_IT,
			(d) => {
				assert.deepEqual(options(d), [SHOW_DIFF, LAND, ASK, "Mark as done", "Discard the build (the idea goes back to open)", "Back"]);
				assert.match(d.method === "select" ? d.title : "", /Built in a worktree on 2026-12-04, check none, not committed\./);
				return SHOW_DIFF;
			},
			(d) => {
				assert.equal(d.method === "editor" ? d.title : "", "Diff of revise skill work-report (read only)");
				assert.match(d.method === "editor" ? d.prefill : "", /-old\n\+new\n/);
				return undefined;
			},
			() => LAND,
			(d) => {
				assert.match(d.method === "select" ? d.title : "", /landed in your checkout\./);
				assert.ok(!options(d).includes(LAND), "a landed build cannot land again");
				return "Mark as done";
			},
		],
		[{ files: { [SKILL_REL]: "new\n" } }],
		session,
	);
	await t.dream.settled();
	assert.equal(readFileSync(t.skill, "utf8"), "new\n");
	assert.equal(t.git("status", "--porcelain"), `M ${SKILL_REL}`, "landed uncommitted");
	const file = t.idea("verify-sources");
	assert.ok(file.ok && file.file.status === "done" && file.file.build?.applied === true, JSON.stringify(file));
	assert.match(t.messages(s), new RegExp(`pi-dream: landed the build in ${t.repo}, uncommitted; review it with git diff and commit it yourself\\.\\nChanged: ${SKILL_REL}`));
	assert.match(session.widgets[0]?.[0] ?? "", /^pi-dream build verify-sources: preparing the checkout \(\d+s\)$/);
	assert.ok(session.widgets.some((w) => w?.includes(`  write ${SKILL_REL}`)), JSON.stringify(session.widgets));
	assert.equal(session.widgets.at(-1), undefined, "the widget is gone once the build ends");
});

test("Ask for changes runs another builder round with your note and keeps the idea built", async () => {
	const t = setup();
	t.writeIdea("verify-sources", OWN);
	const rounds: Round[] = [{ files: { [SKILL_REL]: "new\n" } }, { files: { [SKILL_REL]: "newer\n" } }];
	await t.run("verify-sources", [() => BUILD_IT], rounds);
	await t.dream.settled();
	const s = await t.run(
		"",
		[
			(d) => {
				assert.deepEqual(options(d), ["● built: revise skill work-report (ideas/verify-sources.md), check none"]);
				return options(d)[0];
			},
			() => ASK,
			(d) => (assert.equal(d.method, "editor"), "Say newer."),
			(d) => {
				assert.match(options(d)[0] ?? "", /^▶ building verify-sources: /, "the list shows the running round");
				return undefined;
			},
		],
		rounds,
	);
	await t.dream.settled();
	const file = t.idea("verify-sources");
	assert.ok(file.ok && file.file.status === "built", JSON.stringify(file));
	assert.equal(readFileSync(join(file.ok ? (file.file.build?.checkout ?? "") : "", SKILL_REL), "utf8"), "newer\n");
	assert.match(t.messages(s), /pi-dream: revised ideas\/verify-sources\.md: check none after 1 round, not committed\. \/dream-build verify-sources reviews it\./);
});

test("Show the idea opens the whole idea and its related ideas read-only, then the dialog comes back", async () => {
	const t = setup();
	t.writeIdea("verify-sources", OWN);
	t.writeIdea("verify-dates", OWN);
	const s = await t.run("verify-sources", [
		() => "Show the idea",
		(d) => {
			assert.equal(d.method === "editor" ? d.title : "", "Idea: revise skill work-report (read only)");
			assert.equal(d.method === "editor" ? d.prefill : "", `${BODY.trimEnd()}\n\nRelated open ideas, which the builder sees too:\n- revise skill work-report (ideas/verify-dates.md)`);
			return "typed text is ignored";
		},
		(d) => (assert.match(d.method === "select" ? d.title : "", /^Build this idea\?\n\nrevise skill work-report \(ideas\/verify-sources\.md\)\nChange: Verify sources\./), "Cancel"),
	]);
	assert.match(t.messages(s), /pi-dream: build not started\./);
	assert.ok(!existsSync(join(t.dreamDir, "builds")));
});

test("the dialog's Change line is the first line under the Change heading, cut to 200 characters", () => {
	assert.equal(changeLine("## Problem\nP.\n## Change\n\nVerify sources.\nMore.\n"), "Verify sources.");
	assert.equal(changeLine("## Problem\nP.\n"), undefined);
	assert.equal(changeLine("## Change\n## Check\nK.\n"), undefined);
	assert.equal(changeLine(`## Change\n${"x".repeat(300)}\n`), `${"x".repeat(199)}…`);
});

test("the dialog notes uncommitted edits to the target in your checkout", async () => {
	const t = setup();
	t.writeIdea("verify-sources", OWN);
	writeFileSync(t.skill, "mine\n");
	await t.run("verify-sources", [
		(d) => {
			assert.match(d.method === "select" ? d.title : "", /Note: Your checkout has uncommitted changes there; the build starts from HEAD without them, and landing merges the two later\./);
			return "Cancel";
		},
	]);
});

test("a done build stays in the list while its folder lasts; Clean up now removes the worktree, branch and folder", async () => {
	const t = setup();
	t.writeIdea("verify-sources", OWN);
	await t.run("verify-sources", [() => BUILD_IT], [{ files: { [SKILL_REL]: "new\n" } }]);
	await t.dream.settled();
	const built = t.idea("verify-sources");
	const folder = built.ok ? (built.file.build?.folder ?? "") : "";
	await t.run("", [
		() => "● built: revise skill work-report (ideas/verify-sources.md), check none",
		() => "Mark as done",
		(d) => {
			assert.deepEqual(options(d), ["✓ done: revise skill work-report (ideas/verify-sources.md)"]);
			return options(d)[0];
		},
		(d) => {
			assert.deepEqual(options(d), [SHOW_DIFF, CLEAN, "Back"]);
			return CLEAN;
		},
		(d) => (assert.equal(d.method, "confirm"), true),
	]);
	assert.ok(!existsSync(folder));
	assert.equal(t.git("branch", "--list", "dream/verify-sources"), "");
	assert.equal(t.git("worktree", "list").split("\n").length, 1);
});

test("/dream-ideas opens the same review for a built idea", async () => {
	const t = setup();
	t.writeIdea("verify-sources", OWN);
	await t.run("verify-sources", [() => BUILD_IT], [{ files: { [SKILL_REL]: "new\n" } }]);
	await t.dream.settled();
	await t.ideasCommand([
		() => "revise skill work-report (ideas/verify-sources.md, built)",
		(d) => {
			assert.deepEqual(options(d).slice(0, 3), [SHOW_DIFF, LAND, ASK]);
			return "Back";
		},
		() => undefined,
	]);
});
