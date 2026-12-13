import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import builderGuard, { bashRefusal } from "../../src/build/guard.ts";
import { fakePi, tempRoot } from "../helpers.ts";

function setup(bash: boolean, settings: { git?: string; gh?: string } = {}) {
	const root = tempRoot();
	const checkout = join(root, "builds", "b-1", "checkout");
	mkdirSync(join(checkout, "src"), { recursive: true });
	writeFileSync(join(root, "live.md"), "x");
	symlinkSync(join(root, "live.md"), join(checkout, "link.md"));
	process.env.PI_DREAM_BUILD_CHECKOUT = checkout;
	if (bash) process.env.PI_DREAM_BUILD_BASH = "1";
	else delete process.env.PI_DREAM_BUILD_BASH;
	if (settings.git) process.env.PI_DREAM_BUILD_GIT = settings.git;
	else delete process.env.PI_DREAM_BUILD_GIT;
	if (settings.gh) process.env.PI_DREAM_BUILD_GH = settings.gh;
	else delete process.env.PI_DREAM_BUILD_GH;
	const pi = fakePi();
	builderGuard(pi.api);
	const call = async (toolName: string, input: Record<string, unknown>) => {
		const [result] = await pi.emit("tool_call", { toolName, toolCallId: "t", input }, { cwd: checkout });
		return result as { block?: boolean; reason?: string } | undefined;
	};
	return { root, checkout, call };
}

test("the builder may edit and write only inside its checkout, and not through a symlink out of it", async () => {
	const t = setup(true);
	assert.equal(await t.call("edit", { path: "src/a.ts", edits: [] }), undefined);
	assert.equal(await t.call("write", { path: join(t.checkout, "new.md"), content: "x" }), undefined);
	for (const path of ["../original/a.md", join(t.root, "live.md"), "link.md", "~/x.md"]) {
		assert.deepEqual(await t.call("write", { path, content: "x" }), { block: true, reason: `pi-dream builder guard: write outside the checkout ${t.checkout} is not allowed` }, path);
	}
});

test("the builder reads anywhere, and other tools pass through to the user's own extensions", async () => {
	const t = setup(true);
	assert.equal(await t.call("read", { path: join(t.root, "live.md") }), undefined);
	assert.equal(await t.call("grep", { pattern: "x", path: t.root }), undefined);
	assert.equal(await t.call("lsp_navigation", { path: "/etc" }), undefined);
});

test("with builder.bash off, bash is refused; without its checkout set, everything is", async () => {
	const t = setup(false);
	assert.deepEqual(await t.call("bash", { command: "ls" }), { block: true, reason: "pi-dream builder guard: bash is off for this build (builder.bash)" });
	delete process.env.PI_DREAM_BUILD_CHECKOUT;
	assert.deepEqual(await t.call("read", { path: "src/a.ts" }), { block: true, reason: "pi-dream builder guard: PI_DREAM_BUILD_CHECKOUT is not set" });
});

test("bash runs, but git only reads and gh never runs", async () => {
	const t = setup(true);
	assert.equal(await t.call("bash", { command: "npm ci && npm test" }), undefined);
	assert.deepEqual(await t.call("bash", { command: "git push" }), {
		block: true,
		reason: "pi-dream builder guard: git push is not allowed: builder.git is read, which allows status, diff, log, show, grep, ls-files, blame, rev-parse",
	});
	assert.deepEqual(await t.call("bash", { command: "gh pr create" }), { block: true, reason: "pi-dream builder guard: gh is not allowed: builder.gh is off" });
});

test("builder.git full and builder.gh on let bash run any git and gh", async () => {
	const t = setup(true, { git: "full", gh: "1" });
	for (const command of ["git commit -m x && git push", "gh pr create --fill"]) assert.equal(await t.call("bash", { command }), undefined, command);
	const gitOnly = setup(true, { git: "full" });
	assert.equal(await gitOnly.call("bash", { command: "git push" }), undefined);
	assert.equal((await gitOnly.call("bash", { command: "gh pr create" }))?.block, true);
	const ghOnly = setup(true, { gh: "1" });
	assert.equal(await ghOnly.call("bash", { command: "gh pr create" }), undefined);
	assert.equal((await ghOnly.call("bash", { command: "git push" }))?.block, true);
});

test("the git filter finds the subcommand behind options, paths, runners and shell operators", () => {
	const readOnly = { gitFull: false, gh: false };
	const allowed = ["git status", "git -C sub diff --stat", "git --no-pager log -1", "/usr/bin/git show HEAD", "echo $(git rev-parse HEAD)", "git", "git --version", "npm test | grep ok", "echo commit"];
	for (const command of allowed) assert.equal(bashRefusal(command, readOnly), undefined, command);
	const refused: Array<[string, string]> = [
		["git commit -m x", "commit"],
		["git -c user.name=x commit", "commit"],
		["git --git-dir .git stash", "stash"],
		["npm test && git add .", "add"],
		["cd sub; git checkout main", "checkout"],
		["GIT_DIR=x git reset --hard", "reset"],
		["env FOO=1 git push", "push"],
		["echo $(git branch -D x)", "branch"],
		["(git restore .)", "restore"],
	];
	for (const [command, sub] of refused) assert.ok((bashRefusal(command, readOnly) ?? "").startsWith(`git ${sub} is not allowed`), command);
	for (const command of ["gh pr create", "npm test || gh issue comment 1", "/opt/homebrew/bin/gh api x"]) assert.equal(bashRefusal(command, readOnly), "gh is not allowed: builder.gh is off", command);
});
