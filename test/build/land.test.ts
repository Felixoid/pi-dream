import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IdeaBuild } from "../../src/core/idea-file.ts";
import { changedPaths, landWorktree, landWorktreeWithMarkers, worktreeDiff } from "../../src/build/land.ts";
import { GIT_ENV, gitRepo, tempRoot } from "../helpers.ts";

const RULES = "a\nb\nc\nd\ne\nf\ng\nh\n";

/** A repository with AGENTS.md and old.md, and a build worktree from its first commit. */
function setup() {
	const root = realpathSync(tempRoot());
	const repo = gitRepo(join(root, "repo"));
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, ...GIT_ENV } }).trim();
	writeFileSync(join(repo, "AGENTS.md"), RULES);
	writeFileSync(join(repo, "old.md"), "old\n");
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "base");
	const base = git(repo, "rev-parse", "HEAD");
	const folder = join(root, "builds", "b-1");
	const checkout = join(folder, "checkout");
	mkdirSync(folder, { recursive: true });
	git(repo, "worktree", "add", "--quiet", "-b", "dream/x", checkout, base);
	const build: IdeaBuild = { kind: "worktree", folder, checkout, repo, branch: "dream/x", base, check: "none", landed: false, date: "2026-12-11" };
	return { root, repo, base, checkout, build, git };
}

test("landing merges the build into a checkout that moved on, keeping newer commits and uncommitted edits", async () => {
	const t = setup();
	writeFileSync(join(t.checkout, "AGENTS.md"), RULES.replace("b\n", "B\n"));
	writeFileSync(join(t.checkout, "new.md"), "new\n");
	execFileSync("rm", [join(t.checkout, "old.md")]);
	writeFileSync(join(t.repo, "AGENTS.md"), RULES.replace("g\n", "G\n"));
	t.git(t.repo, "commit", "-qam", "rule 3");
	writeFileSync(join(t.repo, "AGENTS.md"), RULES.replace("g\n", "G\n").replace("h\n", "H\n"));

	assert.deepEqual(await changedPaths(t.build), ["AGENTS.md", "new.md", "old.md"]);
	assert.deepEqual(await landWorktree(t.build), { written: ["AGENTS.md", "new.md", "old.md"], marked: [] });
	assert.equal(readFileSync(join(t.repo, "AGENTS.md"), "utf8"), "a\nB\nc\nd\ne\nf\nG\nH\n");
	assert.equal(readFileSync(join(t.repo, "new.md"), "utf8"), "new\n");
	assert.ok(!existsSync(join(t.repo, "old.md")));
	assert.equal(t.git(t.repo, "log", "--format=%s", "-1"), "rule 3", "nothing is committed");
	assert.ok(!existsSync(join(t.build.folder, "land")), "the merge's scratch files are gone");
});

test("a conflict writes nothing; with markers the conflicting file gets them and the others land as usual", async () => {
	const t = setup();
	writeFileSync(join(t.checkout, "AGENTS.md"), RULES.replace("b\n", "B\n"));
	writeFileSync(join(t.checkout, "old.md"), "old, edited by the build\n");
	writeFileSync(join(t.repo, "AGENTS.md"), RULES.replace("b\n", "X\n"));
	await assert.rejects(landWorktree(t.build), { message: `these files changed in ${t.repo} in ways that conflict with the build: AGENTS.md; nothing was written`, markable: true });
	assert.equal(readFileSync(join(t.repo, "AGENTS.md"), "utf8"), RULES.replace("b\n", "X\n"));
	assert.equal(readFileSync(join(t.repo, "old.md"), "utf8"), "old\n");

	assert.deepEqual(await landWorktreeWithMarkers(t.build), { written: ["old.md"], marked: ["AGENTS.md"] });
	assert.equal(readFileSync(join(t.repo, "AGENTS.md"), "utf8"), "a\n<<<<<<< your checkout\nX\n||||||| base\nb\n=======\nB\n>>>>>>> build\nc\nd\ne\nf\ng\nh\n");
	assert.equal(readFileSync(join(t.repo, "old.md"), "utf8"), "old, edited by the build\n");
});

test("a file added on both sides cannot take markers, so nothing lands", async () => {
	const t = setup();
	writeFileSync(join(t.checkout, "new.md"), "from the build\n");
	writeFileSync(join(t.repo, "new.md"), "mine\n");
	await assert.rejects(landWorktreeWithMarkers(t.build), { message: `these files were added or deleted in ${t.repo} as well as in the build: new.md; nothing was written`, markable: false });
	assert.equal(readFileSync(join(t.repo, "new.md"), "utf8"), "mine\n");
});

test("a change committed by the builder lands too; a checkout made with --in has nothing to land", async () => {
	const t = setup();
	writeFileSync(join(t.checkout, "AGENTS.md"), RULES.replace("c\n", "C\n"));
	t.git(t.checkout, "commit", "-qam", "builder commit");
	assert.deepEqual(await landWorktree(t.build), { written: ["AGENTS.md"], marked: [] });
	assert.equal(readFileSync(join(t.repo, "AGENTS.md"), "utf8"), RULES.replace("c\n", "C\n"));
	await assert.rejects(landWorktree({ ...t.build, checkout: t.repo }), new RegExp(`the build worked in your checkout ${t.repo} already`));
});

test("the diff shows changed and new files against the base", async () => {
	const t = setup();
	writeFileSync(join(t.checkout, "AGENTS.md"), RULES.replace("b\n", "B\n"));
	writeFileSync(join(t.checkout, "new.md"), "new\n");
	const diff = await worktreeDiff(t.build);
	assert.match(diff, /diff --git a\/AGENTS\.md b\/AGENTS\.md[\s\S]*-b\n\+B\n/);
	assert.match(diff, /diff --git a\/new\.md b\/new\.md\nnew file mode[\s\S]*\+new\n/);
});
