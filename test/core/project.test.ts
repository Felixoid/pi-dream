import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectKey, remoteOwner } from "../../src/core/project.ts";
import { gitRepo, tempRoot } from "../helpers.ts";

function commit(repo: string): string {
	writeFileSync(join(repo, "f"), "x");
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
	git("add", "f");
	git("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-qm", "root");
	return git("rev-parse", "HEAD");
}

test("a repository is keyed by its normalized origin, from any subfolder", async () => {
	const home = tempRoot();
	const repo = gitRepo(join(home, "ch"), "git@github.com:ClickHouse/ClickHouse.git");
	mkdirSync(join(repo, "src", "x"), { recursive: true });
	assert.equal(await projectKey(join(repo, "src", "x"), home), "github.com/clickhouse/clickhouse");
});

test("without origin, the first other remote names the repository", async () => {
	const home = tempRoot();
	const repo = gitRepo(join(home, "r"));
	execFileSync("git", ["-C", repo, "remote", "add", "upstream", "https://github.com/a/b.git"]);
	assert.equal(await projectKey(repo, home), "github.com/a/b");
});

test("without a usable remote, the root commit names the repository, the same in every clone", async () => {
	const home = tempRoot();
	const repo = gitRepo(join(home, "local"));
	const root = commit(repo);
	assert.equal(await projectKey(repo, home), `git/${root.slice(0, 12)}`);
	const clone = join(home, "clone");
	execFileSync("git", ["clone", "-q", repo, clone]);
	assert.equal(await projectKey(clone, home), `git/${root.slice(0, 12)}`, "a local-path origin is host-specific, so it is ignored");
});

test("outside Git, a dot folder in $HOME is one project; anything else has no key", async () => {
	const home = tempRoot();
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	mkdirSync(join(home, ".config", "nvim"), { recursive: true });
	mkdirSync(join(home, "notes", "x"), { recursive: true });
	assert.equal(await projectKey(join(home, ".pi"), home), "home/.pi");
	assert.equal(await projectKey(join(home, ".pi", "agent"), home), "home/.pi");
	assert.equal(await projectKey(join(home, ".config", "nvim"), home), "home/.config");
	assert.equal(await projectKey(join(home, "notes", "x"), home), undefined);
	assert.equal(await projectKey(home, home), undefined);
	assert.equal(await projectKey(tempRoot(), home), undefined);
});

test("a repository with no commits and no remote has no key, unless it sits in a dot folder", async () => {
	const home = tempRoot();
	assert.equal(await projectKey(gitRepo(join(home, "empty")), home), undefined);
	assert.equal(await projectKey(gitRepo(join(home, ".dotfiles")), home), "home/.dotfiles");
});

test("a remote's owner is the key without the repository", () => {
	assert.equal(remoteOwner("github.com/felixoid/pi-dream"), "github.com/felixoid");
	assert.equal(remoteOwner("gitlab.com/group/sub/repo"), "gitlab.com/group/sub");
	assert.equal(remoteOwner("host/repo"), undefined);
});

test("fix E: a dot folder key is lowercase, like every note's project", async () => {
	const home = tempRoot();
	mkdirSync(join(home, ".MyApp", "x"), { recursive: true });
	assert.equal(await projectKey(join(home, ".MyApp", "x"), home), "home/.myapp");
});
