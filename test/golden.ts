import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL("./golden/", import.meta.url));

/**
 * Compares text a model or another component reads with test/golden/<name>.txt, byte for byte.
 * `UPDATE_GOLDEN=1 npm test` rewrites the files; review their diff before committing it.
 */
export function assertGolden(name: string, actual: string): void {
	const file = join(DIR, `${name}.txt`);
	if (process.env.UPDATE_GOLDEN === "1") {
		mkdirSync(DIR, { recursive: true });
		writeFileSync(file, actual);
		return;
	}
	assert.ok(existsSync(file), `test/golden/${name}.txt is missing; create it with UPDATE_GOLDEN=1 npm test`);
	assert.equal(actual, readFileSync(file, "utf8"), `the text differs from test/golden/${name}.txt; rerun with UPDATE_GOLDEN=1 only for an intended change`);
}

/** Several texts in one golden file, each under its own `=== name ===` line and followed by one newline, so a text's own final newline shows as a blank line. */
export function sections(parts: Record<string, string>): string {
	return Object.entries(parts)
		.map(([name, text]) => `=== ${name} ===\n${text}\n`)
		.join("");
}
