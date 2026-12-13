import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import guard from "../../src/dream/guard.ts";
import { fakePi, tempRoot } from "../helpers.ts";

async function setup() {
	const root = tempRoot();
	const run = join(root, "run");
	const out = join(run, "out");
	mkdirSync(out, { recursive: true });
	writeFileSync(join(root, "outside.md"), "x");
	symlinkSync(join(root, "outside.md"), join(run, "link.md"));
	process.env.PI_DREAM_RUN = run;
	process.env.PI_DREAM_OUT = out;
	const pi = fakePi();
	guard(pi.api);
	const call = async (toolName: string, input: Record<string, unknown>) => {
		const [result] = await pi.emit("tool_call", { toolName, toolCallId: "t", input }, { cwd: run });
		return result as { block?: boolean; reason?: string } | undefined;
	};
	return { root, run, out, call };
}

test("the guard lets the worker write only inside its output folder", async () => {
	const t = await setup();
	assert.equal(await t.call("write", { path: join(t.out, "a.md"), content: "x" }), undefined);
	assert.equal(await t.call("write", { path: "out/b.md", content: "x" }), undefined);
	for (const path of [join(t.run, "notes", "core", "x.md"), join(t.root, "memory", "notes", "x.md"), "out/../../escape.md", "~/x.md", "@/etc/x"]) {
		assert.equal((await t.call("write", { path, content: "x" }))?.block, true, path);
	}
});

test("the guard lets the worker read only inside its run folder, and not through symlinks", async () => {
	const t = await setup();
	assert.equal(await t.call("read", { path: "transcripts/s.md" }), undefined);
	assert.equal(await t.call("ls", {}), undefined);
	assert.equal(await t.call("grep", { pattern: "x", path: "notes" }), undefined);
	assert.equal(await t.call("find", { pattern: "*.md" }), undefined);
	assert.equal((await t.call("read", { path: join(t.root, "outside.md") }))?.block, true);
	assert.equal((await t.call("read", { path: "link.md" }))?.block, true);
	assert.equal((await t.call("grep", { pattern: "x", path: t.root }))?.block, true);
});

test("the guard blocks every other tool, and everything when its folders are not set", async () => {
	const t = await setup();
	assert.equal((await t.call("bash", { command: "ls" }))?.block, true);
	assert.equal((await t.call("edit", { path: "out/a.md", edits: [] }))?.block, true);
	delete process.env.PI_DREAM_OUT;
	assert.equal((await t.call("read", { path: "transcripts/s.md" }))?.block, true);
});
