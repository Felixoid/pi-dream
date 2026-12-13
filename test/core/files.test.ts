import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "../../src/core/files.ts";
import { tempRoot } from "../helpers.ts";

test("hardening: a failed atomic write leaves no temp file behind", async () => {
	const dir = tempRoot();
	mkdirSync(join(dir, "note.md"));
	await assert.rejects(writeAtomic(join(dir, "note.md"), "x"));
	assert.deepEqual(readdirSync(dir), ["note.md"]);
});
