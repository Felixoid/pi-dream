import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createDreamExtension } from "../../src/extension.ts";
import { fakeCtx, fakePi, gitRepo, tempRoot } from "../helpers.ts";

function setup(config?: Record<string, unknown>) {
	const root = tempRoot();
	const agentDir = join(root, "agent");
	const memoryRoot = join(root, "memory");
	const privateRoot = join(root, "private-memory");
	if (config) {
		mkdirSync(join(agentDir, "dreams"), { recursive: true });
		writeFileSync(join(agentDir, "dreams", "settings.json"), JSON.stringify(config));
	}
	const note = (path: string, frontmatter: string, body: string, rootDir = memoryRoot) => {
		const file = join(rootDir, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `---\n${frontmatter}\n---\n${body}\n`);
	};
	const start = async (cwd: string) => {
		const pi = fakePi();
		createDreamExtension({ agentDir, home: root, hostname: "h", env: { PI_DREAM_MEMORY: memoryRoot, PI_DREAM_PRIVATE_MEMORY: privateRoot } }).extension(pi.api);
		const session = fakeCtx({ cwd });
		await pi.emit("session_start", { reason: "startup" }, session.ctx);
		const prompt = async () => {
			const systemPromptOptions = { sections: {} as Record<string, string> };
			await pi.emit("before_agent_start", { messageType: "user", prompt: "x", systemPromptOptions }, session.ctx);
			return systemPromptOptions.sections.dream_memory ?? "";
		};
		return { session, prompt };
	};
	return { root, memoryRoot, privateRoot, note, start };
}

test("active core notes load in full and retired ones do not", async () => {
	const t = setup();
	t.note("notes/core/one.md", "kind: core\nstatus: active", "First active lesson.");
	t.note("notes/core/two.md", "kind: core", "Second active lesson.");
	t.note("notes/core/old.md", "kind: core\nstatus: retired", "Retired lesson.");
	const prompt = await (await t.start(t.root)).prompt();
	assert.match(prompt, /First active lesson\./);
	assert.match(prompt, /Second active lesson\./);
	assert.doesNotMatch(prompt, /Retired lesson/);
});

test("only project notes for the cwd's origin remote load", async () => {
	const t = setup();
	const repo = gitRepo(join(t.root, "ch"), "git@github.com:ClickHouse/ClickHouse.git");
	t.note("notes/project/locks.md", "kind: project\nproject: github.com/clickhouse/clickhouse\nwhen: locks", "Wait after the pipeline is gone.");
	t.note("notes/project/x.md", "kind: project\nproject: github.com/other/repo\nwhen: other", "Other repository lesson.");
	const prompt = await (await t.start(repo)).prompt();
	assert.match(prompt, /Wait after the pipeline is gone\./);
	assert.doesNotMatch(prompt, /Other repository lesson/);
});

test("a project note naming several repositories loads in each of them", async () => {
	const t = setup();
	t.note("notes/project/ci.md", "kind: project\nproject:\n  - github.com/clickhouse/clickhouse\n  - github.com/clickhouse/clickhouse-private\nwhen: ci", "Shared CI lesson.");
	for (const [dir, remote, loads] of [
		["ch", "git@github.com:ClickHouse/ClickHouse.git", true],
		["chp", "git@github.com:ClickHouse/ClickHouse-private.git", true],
		["other", "https://github.com/other/repo", false],
	] as const) {
		const prompt = await (await t.start(gitRepo(join(t.root, dir), remote))).prompt();
		assert.equal(/Shared CI lesson\./.test(prompt), loads, dir);
	}
});

test("a cwd outside Git, or a repository without origin, loads no project notes and does not fail", async () => {
	const t = setup();
	t.note("notes/core/one.md", "kind: core", "Core lesson.");
	t.note("notes/project/x.md", "kind: project\nproject: github.com/a/b\nwhen: w", "Project lesson.");
	for (const cwd of [join(t.root, "plain"), gitRepo(join(t.root, "no-origin"))]) {
		mkdirSync(cwd, { recursive: true });
		const { session, prompt } = await t.start(cwd);
		const text = await prompt();
		assert.match(text, /Core lesson\./);
		assert.doesNotMatch(text, /Project lesson/);
		assert.deepEqual(session.notifications, []);
	}
});

test("situational notes appear as path and when line, without their body", async () => {
	const t = setup();
	t.note("notes/situational/ci.md", "kind: situational\nwhen: writing a CI report", "Secret body of the CI note.");
	const prompt = await (await t.start(t.root)).prompt();
	assert.ok(prompt.includes(`${join(t.memoryRoot, "notes/situational/ci.md")}: writing a CI report`), prompt);
	assert.doesNotMatch(prompt, /Secret body/);
});

test("over the budget, core comes first, project notes become an index, and one warning says what was cut", async () => {
	const t = setup({ budgetBytes: 600 });
	const repo = gitRepo(join(t.root, "r"), "https://github.com/a/b");
	t.note("notes/core/big.md", "kind: core", `Core lesson. ${"c".repeat(300)}`);
	t.note("notes/project/p1.md", "kind: project\nproject: github.com/a/b\nwhen: first case", `Project one. ${"p".repeat(300)}`);
	t.note("notes/project/p2.md", "kind: project\nproject: github.com/a/b\nwhen: second case", `Project two. ${"q".repeat(300)}`);
	const { session, prompt } = await t.start(repo);
	const text = await prompt();
	assert.match(text, /Core lesson\./);
	assert.ok(text.indexOf("Core lesson.") < text.indexOf("first case"));
	assert.doesNotMatch(text, /Project one\.|Project two\./);
	assert.ok(text.includes(`${join(t.memoryRoot, "notes/project/p1.md")}: first case`));
	assert.ok(text.includes(`${join(t.memoryRoot, "notes/project/p2.md")}: second case`));
	assert.equal(session.notifications.length, 1);
	assert.match(session.notifications[0]!.message, /budget/);
	assert.match(session.notifications[0]!.message, /p1\.md/);
});

test("memory is fixed at session start; a synced change shows up only in the next session", async () => {
	const t = setup();
	t.note("notes/core/one.md", "kind: core", "Version one.");
	const first = await t.start(t.root);
	assert.match(await first.prompt(), /Version one\./);
	t.note("notes/core/one.md", "kind: core", "Version two.");
	assert.match(await first.prompt(), /Version one\./);
	assert.match(await (await t.start(t.root)).prompt(), /Version two\./);
});

test("an invalid note is named in the startup warning and the others still load", async () => {
	const t = setup();
	t.note("notes/core/good.md", "kind: core", "Good lesson.");
	t.note("notes/core/bad.md", "status: active", "Bad lesson.");
	const { session, prompt } = await t.start(t.root);
	assert.match(await prompt(), /Good lesson\./);
	assert.equal(session.notifications.length, 1);
	assert.match(session.notifications[0]!.message, /notes\/core\/bad\.md/);
});

test("with no notes at all, no prompt section is added", async () => {
	const t = setup();
	assert.equal(await (await t.start(t.root)).prompt(), "");
});

test("with private paths set, notes from the private memory load too, indexed by their real file", async () => {
	const t = setup({ privatePaths: ["~/work"] });
	t.note("notes/core/shared.md", "kind: core\nstatus: active", "Shared lesson.");
	t.note("notes/core/work.md", "kind: core\nstatus: active", "Private lesson.", t.privateRoot);
	t.note("notes/situational/work-ci.md", "kind: situational\nwhen: triaging CI at work\nstatus: active", "Body.", t.privateRoot);
	const prompt = await (await t.start(t.root)).prompt();
	assert.match(prompt, /### notes\/core\/shared\.md\nShared lesson\./);
	assert.match(prompt, /### private\/notes\/core\/work\.md\nPrivate lesson\./);
	assert.ok(prompt.includes(`- ${join(t.privateRoot, "notes", "situational", "work-ci.md")}: triaging CI at work`), prompt);
});

test("without private paths the private memory is not read", async () => {
	const t = setup();
	t.note("notes/core/work.md", "kind: core\nstatus: active", "Private lesson.", t.privateRoot);
	assert.doesNotMatch(await (await t.start(t.root)).prompt(), /Private lesson/);
});
