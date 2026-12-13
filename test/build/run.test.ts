import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCheck, runCheck } from "../../src/build/check.ts";
import { type BuildProgress, type BuildRequest, type BuildResult, commitMessage, reviseBuild, startBuild } from "../../src/build/run.ts";
import type { Installers } from "../../src/build/extensions.ts";
import { loadConfig } from "../../src/core/config.ts";
import type { BuilderConfig } from "../../src/core/settings-schema.ts";
import { type Idea, parseIdeaFile, serializeIdeaFile } from "../../src/core/idea-file.ts";
import { listIdeas } from "../../src/ideas/store.ts";
import type { BuildTarget } from "../../src/build/targets.ts";
import { GIT_ENV, gitRepo, type Round, tempRoot, writeFakeBuilder } from "../helpers.ts";

const GUARD = fileURLToPath(new URL("../../src/build/guard.ts", import.meta.url));
const IDEA: Idea = {
	target: "skill",
	name: "work-report",
	change: "revise",
	upstream: false,
	body: "## Problem\nClaims go unchecked.\n## Change\nVerify sources.\n## Check\nFewer wrong claims.\n",
};
const REPLY = "Rewrote the skill.\n\n## Commit message\nVerify sources in work-report\n\nChecks each claim.";
const NO_INSTALLS: Installers = {
	user: { getInstalledPath: () => undefined, install: async () => {} },
	cache: { getInstalledPath: () => undefined, install: async () => {} },
};

interface Invocation {
	argv: string[];
	cwd: string;
	prompt: string;
	env: Record<string, string | undefined>;
}

function setup(builder: Partial<BuilderConfig> = {}) {
	const root = realpathSync(tempRoot());
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "AGENTS.md"), "Never edit without a plan.\n");
	const memoryRoot = join(root, "memory");
	const dreamDir = join(root, "dreams");
	const { config } = loadConfig({ agentDir, home: root, hostname: "mc-fel", env: { PI_DREAM_DIR: dreamDir, PI_DREAM_MEMORY: memoryRoot } });
	config.builder = { ...config.builder, ...builder };
	const provider = join(root, "provider.ts");
	const fence = join(root, "fence.ts");
	writeFileSync(provider, "export default () => {};\n");
	writeFileSync(fence, "export default () => {};\n");
	config.workerExtensions = [provider];

	const repo = gitRepo(join(root, "repo"));
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...process.env, ...GIT_ENV } }).trim();
	writeFileSync(join(repo, "AGENTS.md"), "Run the check before you finish.\n");
	mkdirSync(join(repo, "skills", "work-report"), { recursive: true });
	writeFileSync(join(repo, "skills", "work-report", "SKILL.md"), "old\n");
	git("add", "-A");
	git("commit", "-qm", "root");
	const base = git("rev-parse", "HEAD");
	const inRepo: BuildTarget = { path: join(repo, "skills", "work-report", "SKILL.md"), unit: join(repo, "skills", "work-report"), repo };

	const skill = join(root, "skills", "my-skill");
	mkdirSync(skill, { recursive: true });
	writeFileSync(join(skill, "SKILL.md"), "old\n");
	const copied: BuildTarget = { path: join(skill, "SKILL.md"), unit: skill };

	mkdirSync(join(memoryRoot, "ideas"), { recursive: true });
	writeFileSync(join(memoryRoot, "ideas", "verify-sources.md"), serializeIdeaFile({ status: "open", idea: IDEA, seen: [] }));
	const fakeLog = join(root, "fake-builder.jsonl");
	const planFile = join(root, "plan.json");
	const env = { ...GIT_ENV, PI_DREAM_WORKER_COMMAND: `${process.execPath} ${writeFakeBuilder(root)}`, FAKE_PLAN: planFile, FAKE_LOG: fakeLog };

	const entry = async () => (await listIdeas({ shared: memoryRoot })).ideas[0]!;
	const request = async (target: BuildTarget, rounds: Round[], extra: Partial<BuildRequest> = {}): Promise<BuildRequest> => {
		writeFileSync(planFile, JSON.stringify({ rounds }));
		return { entry: await entry(), target, related: [], config, now: new Date("2026-12-04T12:00:00"), installers: () => NO_INSTALLS, env, ...extra };
	};
	const build = async (target: BuildTarget, rounds: Round[], extra: Partial<BuildRequest> = {}): Promise<BuildResult> => startBuild(await request(target, rounds, extra)).done;
	const invocations = (): Invocation[] => (existsSync(fakeLog) ? readFileSync(fakeLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Invocation) : []);
	const idea = () => parseIdeaFile(readFileSync(join(memoryRoot, "ideas", "verify-sources.md"), "utf8"));
	const outcomes = () => readFileSync(join(memoryRoot, "outcomes", "mc-fel.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	return { root, agentDir, config, env, repo, base, git, inRepo, skill, copied, provider, fence, memoryRoot, dreamDir, request, build, invocations, idea, outcomes };
}

function built(result: BuildResult) {
	if (result.status !== "built") throw new Error(`expected a built result, got ${JSON.stringify(result)}`);
	return result;
}

const SKILL = "skills/work-report/SKILL.md";
/** Fails until the skill says "fixed", with a line the retry task must carry. */
const FIXED_CHECK = `grep -q fixed ${SKILL} || (echo "not fixed yet"; exit 1)`;

test("a worktree build with a passing check leaves the change uncommitted and marks the idea built", async () => {
	const t = setup();
	t.config.builder.extensions = [t.provider, t.fence];
	t.config.builder.checks = { [t.repo]: `grep -q new ${SKILL}` };
	const result = built(await t.build(t.inRepo, [{ files: { [SKILL]: "new\n" }, reply: REPLY }]));
	const checkout = join(result.folder, "checkout");
	assert.deepEqual(result.build, {
		kind: "worktree",
		folder: result.folder,
		checkout,
		repo: t.repo,
		branch: "dream/verify-sources",
		base: t.base,
		check: "passed",
		landed: false,
		date: "2026-12-04",
	});
	assert.equal(result.summary, "check passed after 1 round, not committed");
	assert.equal(result.recorded, true);
	assert.deepEqual(t.idea(), { ok: true, file: { status: "built", idea: IDEA, seen: [], updated: "2026-12-04", build: result.build } });
	assert.deepEqual(t.outcomes(), [{ date: "2026-12-04", source: "build", outcome: "built", kind: "idea", action: "idea", subject: "verify-sources", reason: "check passed after 1 round, not committed" }]);
	assert.equal(readFileSync(join(result.folder, "summary.md"), "utf8"), `${REPLY}\n`);
	assert.equal(execFileSync("git", ["-C", checkout, "status", "--porcelain"], { encoding: "utf8" }), ` M ${SKILL}\n`);
	assert.equal(execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), t.base);

	const [run] = t.invocations();
	assert.equal(run!.cwd, checkout);
	assert.deepEqual(run!.env, { PI_DREAM_BUILD_CHECKOUT: checkout, PI_DREAM_BUILD_BASH: "1", PI_DREAM_BUILD_GIT: "read", PI_DREAM_BUILD_GH: "0" });
	assert.equal(run!.argv[run!.argv.indexOf("--tools") + 1], "*");
	assert.ok(!run!.argv.includes("--exclude-tools"));
	assert.deepEqual(run!.argv.flatMap((arg, i) => (arg === "-e" ? [run!.argv[i + 1]] : [])), [t.provider, t.fence, GUARD], "worker extensions first, no duplicates, the guard last");
	assert.match(run!.prompt, /The file the idea changes is skills\/work-report\/SKILL\.md\./);
	assert.match(run!.prompt, /## The repository's rules \(AGENTS\.md\)\n\nRun the check before you finish\./);
	assert.doesNotMatch(run!.prompt, /Never edit without a plan/, "the user's AGENTS.md stays out");
	assert.equal(run!.argv.at(-1), "Build the idea now: follow your pi-dream builder instructions, then reply as they say.");
	const manifest = JSON.parse(readFileSync(join(result.folder, "run.json"), "utf8"));
	assert.equal(manifest.status, "built");
	assert.equal(manifest.check, `grep -q new ${SKILL}`);
	assert.deepEqual(manifest.rounds, [{ worker: { code: 0, signal: null, log: join(result.folder, "worker-1.jsonl") }, check: { result: "passed", log: join(result.folder, "check-1.log") } }]);
});

test("a failing check gets one more round with its output; with finish commit pi-dream commits with the reply's message", async () => {
	const t = setup({ finish: "commit" });
	t.config.builder.checks = { [t.repo]: FIXED_CHECK };
	const result = built(await t.build(t.inRepo, [{ files: { [SKILL]: "broken\n" } }, { files: { [SKILL]: "fixed\n" }, reply: REPLY }]));
	assert.equal(result.rounds, 2);
	assert.equal(result.summary, "check passed after 2 rounds, committed");
	assert.equal(result.build.landed, true);
	const second = t.invocations()[1]!.argv.at(-1)!;
	assert.ok(second.startsWith(`Your first round's changes are in the checkout, but the check \`${FIXED_CHECK}\` failed.`), second);
	assert.match(second, /```\nnot fixed yet\n```/);
	assert.ok(second.includes(`The full output is in ${join(result.folder, "check-1.log")}.`), second);
	const checkout = result.build.checkout;
	assert.equal(execFileSync("git", ["-C", checkout, "log", "-1", "--format=%B"], { encoding: "utf8" }).trim(), "Verify sources in work-report\n\nChecks each claim.");
	assert.equal(execFileSync("git", ["-C", checkout, "status", "--porcelain"], { encoding: "utf8" }), "");
});

test("a check that fails twice still marks the idea built, with check failed and nothing committed", async () => {
	const t = setup({ finish: "commit" });
	t.config.builder.checks = { [t.repo]: FIXED_CHECK };
	const result = built(await t.build(t.inRepo, [{ files: { [SKILL]: "broken\n" } }, { files: { [SKILL]: "still broken\n" } }]));
	assert.equal(result.summary, "check failed after 2 rounds, not committed");
	assert.equal(result.build.check, "failed");
	assert.equal(t.invocations().length, 2, "two rounds at most");
	assert.equal(execFileSync("git", ["-C", result.build.checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), t.base);
});

test("with git full the worker may commit itself, and the build counts as committed without a check", async () => {
	const t = setup({ git: "full" });
	const result = built(await t.build(t.inRepo, [{ files: { [SKILL]: "new\n" }, commit: "worker commit" }]));
	assert.equal(result.summary, "check none after 1 round, committed");
	assert.equal(t.invocations()[0]!.env.PI_DREAM_BUILD_GIT, "full");
	assert.equal(execFileSync("git", ["-C", result.build.checkout, "log", "-1", "--format=%s"], { encoding: "utf8" }).trim(), "worker commit");
});

test("bash off drops the tool and tells the guard; gh on tells it too", async () => {
	const t = setup({ bash: false, gh: true });
	built(await t.build(t.inRepo, [{ files: { [SKILL]: "new\n" } }]));
	const [run] = t.invocations();
	assert.equal(run!.argv[run!.argv.indexOf("--exclude-tools") + 1], "bash");
	assert.equal(run!.env.PI_DREAM_BUILD_BASH, "0");
	assert.equal(run!.env.PI_DREAM_BUILD_GH, "1");
});

test("a copy build with finish commit applies a passing change to the live files and keeps change.diff", async () => {
	const t = setup({ finish: "commit" });
	t.config.builder.checks = { [t.skill]: "grep -q new SKILL.md" };
	const result = built(await t.build(t.copied, [{ files: { "SKILL.md": "new\n" } }]));
	assert.deepEqual(result.build, { kind: "copy", folder: result.folder, checkout: join(result.folder, "checkout"), target: t.skill, check: "passed", landed: true, date: "2026-12-04" });
	assert.equal(result.summary, "check passed after 1 round, applied");
	assert.equal(readFileSync(join(t.skill, "SKILL.md"), "utf8"), "new\n");
	assert.match(readFileSync(join(result.folder, "change.diff"), "utf8"), /-old\n\+new\n/);
	const [run] = t.invocations();
	assert.match(run!.prompt, /The file the idea changes is SKILL\.md\./);
	assert.doesNotMatch(run!.prompt, /The repository's rules/);
});

test("a copy build with finish leave keeps the live files as they were", async () => {
	const t = setup();
	const result = built(await t.build(t.copied, [{ files: { "SKILL.md": "new\n" } }]));
	assert.equal(result.summary, "check none after 1 round, not applied");
	assert.equal(readFileSync(join(t.skill, "SKILL.md"), "utf8"), "old\n");
});

test("a copy of the user's AGENTS.md is not given to the builder as the repository's rules", async () => {
	const t = setup();
	const rules = join(t.agentDir, "AGENTS.md");
	built(await t.build({ path: rules, unit: rules }, [{ files: { "AGENTS.md": "Plan first.\n" } }]));
	const [run] = t.invocations();
	assert.match(run!.prompt, /The file the idea changes is AGENTS\.md\./);
	assert.doesNotMatch(run!.prompt, /The repository's rules|Never edit without a plan/);
});

test("a builder that fails, changes nothing or is cancelled leaves the idea open with the reason", async () => {
	const t = setup();
	const crashed = await t.build(t.inRepo, [{ exitCode: 2 }]);
	assert.equal(crashed.status, "failed");
	const folder = crashed.status === "failed" ? crashed.folder : "";
	assert.deepEqual(crashed, { status: "failed", folder, reason: `the builder exited with code 2; log ${join(folder, "worker-1.jsonl")}`, recorded: true });
	assert.deepEqual(t.idea(), { ok: true, file: { status: "open", idea: IDEA, seen: [], updated: "2026-12-04", reason: crashed.status === "failed" ? crashed.reason : "" } });

	const idle = await t.build(t.inRepo, [{}], { now: new Date("2026-12-04T12:00:01") });
	assert.equal(idle.status === "failed" && idle.reason, "the builder changed nothing");

	const run = startBuild(await t.request(t.inRepo, [{ sleepMs: 10_000 }], { now: new Date("2026-12-04T12:00:02") }));
	const fakeLog = join(t.root, "fake-builder.jsonl");
	const before = t.invocations().length;
	while (t.invocations().length === before || !existsSync(fakeLog)) await new Promise((r) => setTimeout(r, 20));
	run.cancel();
	const cancelled = await run.done;
	assert.equal(cancelled.status === "failed" && cancelled.reason, "the build was cancelled");
	assert.deepEqual(
		t.outcomes().map((e) => [e.outcome, e.reason]),
		[
			["failed", crashed.status === "failed" ? crashed.reason : ""],
			["failed", "the builder changed nothing"],
			["failed", "the build was cancelled"],
		],
	);
});

test("a build that cannot start leaves the idea untouched and no empty build folder", async () => {
	const t = setup();
	assert.deepEqual(await t.build(t.inRepo, [], { base: "nope" }), { status: "not-started", error: `nope is not a commit in ${t.repo}` });
	t.config.builder.contextFiles = [join(t.root, "missing.md")];
	assert.deepEqual(await t.build(t.inRepo, []), { status: "not-started", error: `builder context file ${t.root}/missing.md cannot be read` });
	t.config.builder.contextFiles = [];
	assert.deepEqual(await t.build(t.copied, [], { base: "HEAD" }), { status: "not-started", error: `--base needs a target in a git repository; ${t.skill} is not in one` });
	assert.deepEqual(t.idea(), { ok: true, file: { status: "open", idea: IDEA, seen: [] } });
	assert.deepEqual(existsSync(join(t.dreamDir, "builds")) ? readdirSync(join(t.dreamDir, "builds")) : [], []);
	assert.equal(t.invocations().length, 0);
});

test("an idea edited during the build keeps the edit, and the result says it was not recorded", async () => {
	const t = setup();
	const request = await t.request(t.inRepo, [{ files: { [SKILL]: "new\n" } }]);
	const edited = serializeIdeaFile({ status: "open", idea: { ...IDEA, body: `${IDEA.body}Edited.\n` }, seen: [] });
	writeFileSync(join(t.memoryRoot, "ideas", "verify-sources.md"), edited);
	const result = built(await startBuild(request).done);
	assert.equal(result.recorded, false);
	assert.equal(readFileSync(join(t.memoryRoot, "ideas", "verify-sources.md"), "utf8"), edited);
});

test("the check is the target folder's entry, then the repository's, then the npm check or test script", () => {
	const root = realpathSync(tempRoot());
	const unit = join(root, "repo", "skills", "x");
	mkdirSync(unit, { recursive: true });
	const target: BuildTarget = { path: join(unit, "SKILL.md"), unit, repo: join(root, "repo") };
	const checkout = join(root, "checkout");
	mkdirSync(checkout);
	assert.equal(resolveCheck({ [join(root, "repo")]: "make test", [unit]: "make skill" }, target, checkout), "make skill");
	assert.equal(resolveCheck({ [join(root, "repo")]: "make test" }, target, checkout), "make test");
	assert.equal(resolveCheck({}, target, checkout), undefined);
	writeFileSync(join(checkout, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
	assert.equal(resolveCheck({}, target, checkout), "npm test");
	writeFileSync(join(checkout, "package.json"), JSON.stringify({ scripts: { test: "node --test", check: "tsc && node --test" } }));
	assert.equal(resolveCheck({}, target, checkout), "npm run check");
});

test("a check past its time limit is stopped with everything it started, and fails", async () => {
	const root = tempRoot();
	const log = join(root, "check.log");
	const started = Date.now();
	const result = await runCheck({ command: "sleep 30 & wait", cwd: root, log, env: {}, timeoutMs: 200 }).done;
	assert.deepEqual(result, { passed: false, cancelled: false });
	assert.ok(Date.now() - started < 10_000);
	assert.match(readFileSync(log, "utf8"), /pi-dream: the check ran longer than 0 minutes and was stopped/);
});

test("the commit message is the text after the reply's last Commit message heading, without fences", () => {
	assert.equal(commitMessage(REPLY), "Verify sources in work-report\n\nChecks each claim.");
	assert.equal(commitMessage("Done.\n\n### Commit message\n\n```\nFix it\n```\n"), "Fix it");
	assert.equal(commitMessage("Done, nothing else."), undefined);
	assert.equal(commitMessage("## Commit message\n\n"), undefined);
});

test("a build reports its phases and the builder's tool calls as they happen", async () => {
	const t = setup();
	t.config.builder.checks = { [t.repo]: `grep -q new ${SKILL}` };
	const progress: BuildProgress[] = [];
	built(await t.build(t.inRepo, [{ files: { [SKILL]: "new\n" } }], { onProgress: (p) => progress.push(p) }));
	assert.deepEqual(progress, [
		{ phase: "preparing" },
		{ phase: "building", round: 1 },
		{ phase: "building", round: 1, tool: `write ${SKILL}` },
		{ phase: "checking", round: 1 },
		{ phase: "landing" },
	]);
});

test("another round on a built idea gets the user's note, runs the check again and keeps the idea built", async () => {
	const t = setup();
	t.config.builder.checks = { [t.repo]: FIXED_CHECK };
	const first = built(await t.build(t.inRepo, [{ files: { [SKILL]: "broken\n" } }, { files: { [SKILL]: "still broken\n" } }, { files: { [SKILL]: "fixed\n" }, reply: REPLY }]));
	assert.equal(first.build.check, "failed");
	const entry = (await listIdeas({ shared: t.memoryRoot })).ideas[0]!;
	const revised = built(await reviseBuild({ entry, note: "Write fixed into the skill.", config: t.config, now: new Date("2026-12-05T12:00:00"), env: t.env }).done);
	assert.equal(revised.summary, "check passed after 1 round, not committed");
	assert.equal(revised.folder, first.folder);
	const third = t.invocations()[2]!;
	assert.equal(third.argv.at(-1), "Your earlier changes are in the checkout. The user reviewed them and asks for this:\n\nWrite fixed into the skill.\n\nChange the checkout accordingly, then reply as your pi-dream builder instructions say.");
	assert.equal(third.cwd, first.build.checkout);
	assert.deepEqual(t.idea(), { ok: true, file: { status: "built", idea: IDEA, seen: [], updated: "2026-12-05", build: { ...first.build, check: "passed", date: "2026-12-05" } } });
	assert.deepEqual(t.outcomes().at(-1), { date: "2026-12-05", source: "build", outcome: "revised", kind: "idea", action: "idea", subject: "verify-sources", reason: "Write fixed into the skill." });
	assert.equal(readFileSync(join(first.folder, "summary.md"), "utf8"), `${REPLY}\n`);
	const manifest = JSON.parse(readFileSync(join(first.folder, "run.json"), "utf8"));
	assert.equal(manifest.rounds.length, 3);
});

test("a failed extra round leaves the built idea as it was; an open idea cannot be revised", async () => {
	const t = setup();
	const open = (await listIdeas({ shared: t.memoryRoot })).ideas[0]!;
	const env = t.env;
	assert.deepEqual(await reviseBuild({ entry: open, note: "x", config: t.config, now: new Date(), env }).done, { status: "not-started", error: "ideas/verify-sources.md is open, not built" });
	built(await t.build(t.inRepo, [{ files: { [SKILL]: "new\n" } }, { exitCode: 3 }]));
	const before = readFileSync(join(t.memoryRoot, "ideas", "verify-sources.md"), "utf8");
	const entry = (await listIdeas({ shared: t.memoryRoot })).ideas[0]!;
	const failed = await reviseBuild({ entry, note: "More.", config: t.config, now: new Date(), env }).done;
	assert.equal(failed.status, "failed");
	assert.equal(failed.status === "failed" && failed.recorded, false);
	assert.equal(readFileSync(join(t.memoryRoot, "ideas", "verify-sources.md"), "utf8"), before);
});

test("another round on a build made before JSON mode reads its unset settings as unset", async () => {
	const t = setup();
	const first = built(await t.build(t.inRepo, [{ files: { [SKILL]: "new\n" } }, { files: { [SKILL]: "newer\n" } }]));
	const manifest = JSON.parse(readFileSync(join(first.folder, "run.json"), "utf8"));
	writeFileSync(join(first.folder, "run.json"), JSON.stringify({ ...manifest, check: "none", model: "pi's default", thinking: "pi's default" }));
	const entry = (await listIdeas({ shared: t.memoryRoot })).ideas[0]!;
	built(await reviseBuild({ entry, note: "Newer.", config: t.config, now: new Date("2026-12-05T12:00:00"), env: t.env }).done);
	const argv = t.invocations()[1]!.argv;
	assert.ok(!argv.includes("--model") && !argv.includes("--thinking"), argv.join(" "));
	assert.ok(!existsSync(join(first.folder, "check-2.log")), "no check named none ran");
});
