import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { builtFolders, pruneBuilds } from "../../src/build/folders.ts";
import { serializeIdeaFile } from "../../src/core/idea-file.ts";
import { gitRepo, tempRoot } from "../helpers.ts";

const GIT_ENV = { ...process.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "user.email", GIT_CONFIG_VALUE_0: "t@example.com", GIT_CONFIG_KEY_1: "commit.gpgsign", GIT_CONFIG_VALUE_1: "false" };

test("pruning keeps the newest builds and those still built, and removes a pruned worktree but not its branch", async () => {
	const root = realpathSync(tempRoot());
	const repo = gitRepo(join(root, "repo"));
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", ...args], { encoding: "utf8", env: GIT_ENV }).trim();
	writeFileSync(join(repo, "a.txt"), "a\n");
	git("add", "-A");
	git("commit", "-qm", "root");
	const builds = join(root, "dreams", "builds");
	const oldest = join(builds, "20261201-100000-old");
	const reviewed = join(builds, "20261202-100000-waiting");
	const copy = join(builds, "20261203-100000-copy");
	const newest = join(builds, "20261204-100000-new");
	for (const folder of [reviewed, copy, newest]) mkdirSync(folder, { recursive: true });
	git("worktree", "add", "--quiet", "-b", "dream/old", join(oldest, "checkout"));
	writeFileSync(join(oldest, "run.json"), JSON.stringify({ kind: "worktree", repo, checkout: join(oldest, "checkout") }));
	writeFileSync(join(copy, "run.json"), JSON.stringify({ kind: "copy", checkout: join(copy, "checkout") }));

	const pruned = await pruneBuilds(join(root, "dreams"), 1, new Set([reviewed]));
	assert.deepEqual(pruned, [oldest, copy]);
	assert.deepEqual(readdirSync(builds).sort(), ["20261202-100000-waiting", "20261204-100000-new"]);
	assert.equal(git("worktree", "list", "--porcelain").includes(oldest), false);
	assert.equal(git("branch", "--list", "dream/old"), "dream/old");
	assert.deepEqual(await pruneBuilds(join(root, "dreams"), 1, new Set([reviewed])), [], "the in-use folder stays on later runs too");
	assert.ok(existsSync(reviewed));
});

test("the folders in use are those of built ideas only", async () => {
	const root = tempRoot();
	const idea = { target: "skill" as const, name: "x", change: "revise" as const, upstream: false, body: "## Problem\nP.\n" };
	const build = (folder: string) => ({ kind: "copy" as const, folder, checkout: `${folder}/checkout`, target: "/live", check: "none" as const, landed: false, date: "2026-12-04" });
	mkdirSync(join(root, "ideas"));
	writeFileSync(join(root, "ideas", "a.md"), serializeIdeaFile({ status: "built", idea, seen: [], build: build("/b/1") }));
	writeFileSync(join(root, "ideas", "b.md"), serializeIdeaFile({ status: "done", idea, seen: [], build: build("/b/2") }));
	writeFileSync(join(root, "ideas", "c.md"), serializeIdeaFile({ status: "open", idea, seen: [] }));
	assert.deepEqual(await builtFolders({ shared: root }), new Set(["/b/1"]));
});
