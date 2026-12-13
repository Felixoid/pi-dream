import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireBuildLock, acquireDreamLock } from "../../src/core/lock.ts";
import { tempRoot } from "../helpers.ts";

test("a build lock is held apart from the dream lock, refuses a second build, and is taken over from a dead process", async () => {
	const dir = tempRoot();
	const dream = await acquireDreamLock(dir);
	const build = await acquireBuildLock(dir);
	assert.equal(typeof dream, "function");
	assert.equal(typeof build, "function");
	assert.equal(await acquireBuildLock(dir), process.pid);
	await (build as () => Promise<void>)();
	assert.ok(!existsSync(join(dir, "build.lock")));
	assert.ok(existsSync(join(dir, "dream.lock")));
	writeFileSync(join(dir, "build.lock"), "999999999\n");
	assert.equal(typeof (await acquireBuildLock(dir)), "function");
});
