import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepareCheckout, useCheckout } from "../../src/build/checkout.ts";
import { gitRepo, tempRoot } from "../helpers.ts";

function setup() {
	const root = realpathSync(tempRoot());
	const repo = gitRepo(join(root, "repo"));
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
	const commit = (text: string) => {
		writeFileSync(join(repo, "rule.md"), text);
		git(repo, "add", "rule.md");
		git(repo, "commit", "-q", "-m", text);
		return git(repo, "rev-parse", "HEAD");
	};
	return { root, repo, git, commit };
}

test("a build gets its own worktree on dream/<slug> from HEAD, without the user's uncommitted changes", async () => {
	const t = setup();
	const head = t.commit("v1\n");
	writeFileSync(join(t.repo, "rule.md"), "work in progress\n");
	const folder = join(t.root, "builds", "b-1");
	assert.deepEqual(await prepareCheckout({ repo: t.repo, slug: "rule-one", folder }), { checkout: `${t.root}/builds/b-1/checkout`, repo: t.repo, branch: "dream/rule-one", base: head });
	assert.equal(readFileSync(join(folder, "checkout", "rule.md"), "utf8"), "v1\n");
	assert.equal(t.git(join(folder, "checkout"), "branch", "--show-current"), "dream/rule-one");
	assert.equal(readFileSync(join(t.repo, "rule.md"), "utf8"), "work in progress\n");
});

test("--base starts the build from another commit", async () => {
	const t = setup();
	const first = t.commit("v1\n");
	t.commit("v2\n");
	const folder = join(t.root, "builds", "b-1");
	const worktree = await prepareCheckout({ repo: t.repo, slug: "rule-one", folder, base: first.slice(0, 7) });
	assert.equal(worktree.base, first);
	assert.equal(readFileSync(join(folder, "checkout", "rule.md"), "utf8"), "v1\n");
});

test("a branch left by an earlier build gets a suffix", async () => {
	const t = setup();
	t.commit("v1\n");
	const branches = [];
	for (const id of ["b-1", "b-2", "b-3"]) branches.push((await prepareCheckout({ repo: t.repo, slug: "rule-one", folder: join(t.root, "builds", id) })).branch);
	assert.deepEqual(branches, ["dream/rule-one", "dream/rule-one-2", "dream/rule-one-3"]);
});

test("an unknown base is refused before anything is created", async () => {
	const t = setup();
	t.commit("v1\n");
	const folder = join(t.root, "builds", "b-1");
	await assert.rejects(prepareCheckout({ repo: t.repo, slug: "rule-one", folder, base: "no-such-ref" }), { message: `no-such-ref is not a commit in ${t.repo}` });
	assert.equal(existsSync(folder), false);
	assert.equal(t.git(t.repo, "branch", "--list", "dream/*"), "");
});

test("a failing worktree add reports git's message and leaves no branch", async () => {
	const t = setup();
	t.commit("v1\n");
	const folder = join(t.root, "builds", "b-1");
	mkdirSync(join(folder, "checkout"), { recursive: true });
	writeFileSync(join(folder, "checkout", "taken"), "x");
	await assert.rejects(prepareCheckout({ repo: t.repo, slug: "rule-one", folder }), { message: `git worktree failed: fatal: '${folder}/checkout' already exists` });
	assert.equal(t.git(t.repo, "branch", "--list", "dream/*"), "");
});

test("--in takes the user's work tree, from any folder in it, on its branch and HEAD", async () => {
	const t = setup();
	const head = t.commit("v1\n");
	mkdirSync(join(t.repo, "docs"));
	const branch = t.git(t.repo, "branch", "--show-current");
	assert.deepEqual(await useCheckout(join(t.repo, "docs"), "rule.md"), { checkout: t.repo, repo: t.repo, branch, base: head });
});

test("--in refuses a plain folder, a detached HEAD, an empty repository and a checkout without the target", async () => {
	const t = setup();
	const plain = join(t.root, "plain");
	mkdirSync(plain);
	await assert.rejects(useCheckout(join(t.root, "missing"), "rule.md"), { message: `${t.root}/missing is not a folder` });
	await assert.rejects(useCheckout(plain, "rule.md"), { message: `${plain} is not a git work tree` });
	await assert.rejects(useCheckout(t.repo, "rule.md"), { message: `${t.repo} has no commits yet` });
	const head = t.commit("v1\n");
	await assert.rejects(useCheckout(t.repo, "skills/x/SKILL.md"), { message: `${t.repo} has no skills/x/SKILL.md; is it a checkout of the target's repository?` });
	t.git(t.repo, "checkout", "-q", "--detach", head);
	await assert.rejects(useCheckout(t.repo, "rule.md"), { message: `${t.repo} has no branch checked out; check one out for the build to work on` });
});
