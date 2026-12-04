import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

test("the package manifest points pi at an existing extension entry", () => {
	const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { pi: { extensions: string[] } };
	assert.ok(manifest.pi.extensions.length > 0);
	for (const entry of manifest.pi.extensions) assert.ok(existsSync(entry), entry);
});
