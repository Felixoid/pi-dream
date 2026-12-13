import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { discoverExtensions, siblingCheckouts } from "../../src/core/discover.ts";
import { gitRepo, tempRoot } from "../helpers.ts";

test("extensions are found where pi discovers them, plus settings and registered sources, without pi-dream", async () => {
	const root = tempRoot();
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	const ext = (path: string, body = "export default () => {};") => {
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, body);
		return path;
	};
	const file = ext(join(agentDir, "extensions", "provider.js"));
	ext(join(agentDir, "extensions", "readme.md"));
	ext(join(agentDir, "extensions", "pkg", "package.json"), JSON.stringify({ pi: { extensions: ["./src/x.ts"] } }));
	ext(join(agentDir, "extensions", "plain", "data.json"), "{}");
	const project = ext(join(cwd, ".pi", "extensions", "local.ts"));
	const configured = ext(join(root, "elsewhere", "configured.ts"));
	const registered = ext(join(root, "pkgs", "tools.ts"));
	const own = resolve("index.ts");
	const found = await discoverExtensions({
		agentDir,
		cwd,
		settingsExtensions: ["../elsewhere/configured.ts", join(root, "gone.ts")],
		sourcePaths: [registered, registered, own, "builtin:mcp"],
	});
	assert.deepEqual(found, [file, join(agentDir, "extensions", "pkg"), configured, project, registered].sort());
});

test("checkouts next to a local package count by package name only when their remote has the same owner", async () => {
	const root = tempRoot();
	const repo = (name: string, remote: string | undefined, manifest: object | undefined) => {
		const dir = remote === undefined ? join(root, "src", name) : gitRepo(join(root, "src", name), remote || undefined);
		mkdirSync(dir, { recursive: true });
		if (manifest) writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
		return dir;
	};
	const dream = repo("pi-dream", "git@github.com:U/pi-dream.git", { name: "pi-dream" });
	const yank = repo("pi-yank", "https://github.com/u/pi-yank", { name: "@u/yank" });
	const fork = repo("pi-subagents", "git@github.com:U/pi-subagents.git", { name: "pi-subagents" });
	repo("pi-lens", "https://github.com/someone/pi-lens.git", { name: "pi-lens" });
	repo("no-remote", "", { name: "@u/local" });
	repo("not-git", undefined, { name: "@u/other" });
	repo("notes", "git@github.com:U/notes.git", undefined);
	const found = await siblingCheckouts([dream, join(root, "gone", "pkg")]);
	assert.deepEqual(found, new Map([["pi-dream", dream], ["pi-subagents", fork], ["@u/yank", yank]]));
});

test("a local package without a remote owner gives no checkouts", async () => {
	const root = tempRoot();
	const local = gitRepo(join(root, "src", "mine"));
	const other = gitRepo(join(root, "src", "other"), "git@github.com:u/other.git");
	writeFileSync(join(other, "package.json"), JSON.stringify({ name: "other" }));
	assert.deepEqual(await siblingCheckouts([local]), new Map());
});
