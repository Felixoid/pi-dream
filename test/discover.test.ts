import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { discoverExtensions } from "../src/discover.ts";
import { tempRoot } from "./helpers.ts";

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
