import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { applyCopy, prepareCopy, restoreCopy, writeChangeDiff } from "../../src/build/copy.ts";
import { tempRoot } from "../helpers.ts";

function file(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

/** Every file under root with its text, the way a reader would list the tree. */
function tree(root: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else out[relative(root, path)] = readFileSync(path, "utf8");
		}
	};
	walk(root);
	return out;
}

/** A live skill folder whose SKILL.md is a symlink into a dotfiles folder, as stow and similar tools leave it. */
function setup() {
	const root = realpathSync(tempRoot());
	const skill = join(root, "agent", "skills", "work-report");
	file(join(root, "dotfiles", "SKILL.md"), "old skill\n");
	mkdirSync(skill, { recursive: true });
	symlinkSync(join(root, "dotfiles", "SKILL.md"), join(skill, "SKILL.md"));
	file(join(skill, "refs", "a.md"), "a\n");
	file(join(skill, ".git", "HEAD"), "ref: refs/heads/main\n");
	file(join(skill, "node_modules", "x", "index.js"), "x\n");
	const folder = join(root, "builds", "b-1");
	return { root, skill, folder };
}

const LIVE = { "SKILL.md": "old skill\n", "refs/a.md": "a\n", ".git/HEAD": "ref: refs/heads/main\n", "node_modules/x/index.js": "x\n" };

test("a folder is copied twice as plain files, without .git and node_modules", async () => {
	const t = setup();
	assert.deepEqual(await prepareCopy({ unit: t.skill, folder: t.folder }), { checkout: `${t.root}/builds/b-1/checkout` });
	for (const side of ["original", "checkout"]) {
		assert.deepEqual(tree(join(t.folder, side)), { "SKILL.md": "old skill\n", "refs/a.md": "a\n" }, side);
		assert.equal(lstatSync(join(t.folder, side, "SKILL.md")).isSymbolicLink(), false, side);
	}
});

test("a single file sits in the copy under its own name", async () => {
	const t = setup();
	const rules = join(t.root, "agent", "AGENTS.md");
	file(rules, "Rule 1\n");
	await prepareCopy({ unit: rules, folder: t.folder });
	assert.deepEqual(tree(join(t.folder, "original")), { "AGENTS.md": "Rule 1\n" });
	assert.deepEqual(tree(join(t.folder, "checkout")), { "AGENTS.md": "Rule 1\n" });
});

/** The worker's edits: one change, one new file, one deleted, and dependencies it installed. */
async function build(t: ReturnType<typeof setup>): Promise<void> {
	await prepareCopy({ unit: t.skill, folder: t.folder });
	const checkout = join(t.folder, "checkout");
	writeFileSync(join(checkout, "SKILL.md"), "new skill\n");
	file(join(checkout, "steps", "new.md"), "fresh\n");
	rmSync(join(checkout, "refs", "a.md"));
	file(join(checkout, "node_modules", "dep", "index.js"), "dep\n");
}

test("change.diff shows each file Apply would write or delete, and nothing under node_modules", async () => {
	const t = setup();
	await build(t);
	assert.deepEqual(await writeChangeDiff(t.folder), ["SKILL.md", "refs/a.md", "steps/new.md"]);
	const diff = readFileSync(join(t.folder, "change.diff"), "utf8");
	const lines = diff.split("\n").filter((l) => /^(diff|---|\+\+\+|[-+][^-+])/.test(l));
	assert.deepEqual(lines, [
		"diff --git a/original/SKILL.md b/checkout/SKILL.md",
		"--- a/original/SKILL.md",
		"+++ b/checkout/SKILL.md",
		"-old skill",
		"+new skill",
		"diff --git a/original/refs/a.md b/original/refs/a.md",
		"--- a/original/refs/a.md",
		"+++ /dev/null",
		"-a",
		"diff --git a/checkout/steps/new.md b/checkout/steps/new.md",
		"--- /dev/null",
		"+++ b/checkout/steps/new.md",
		"+fresh",
	]);
});

test("Apply writes the change through symlinks, and Restore puts the backup back", async () => {
	const t = setup();
	await build(t);
	assert.deepEqual(await applyCopy(t.skill, t.folder), ["SKILL.md", "refs/a.md", "steps/new.md"]);
	assert.deepEqual(tree(t.skill), { "SKILL.md": "new skill\n", "steps/new.md": "fresh\n", ".git/HEAD": "ref: refs/heads/main\n", "node_modules/x/index.js": "x\n" });
	assert.equal(lstatSync(join(t.skill, "SKILL.md")).isSymbolicLink(), true);
	assert.equal(readFileSync(join(t.root, "dotfiles", "SKILL.md"), "utf8"), "new skill\n");

	assert.deepEqual(await restoreCopy(t.skill, t.folder), ["SKILL.md", "refs/a.md", "steps/new.md"]);
	assert.deepEqual(tree(t.skill), LIVE);
	assert.equal(lstatSync(join(t.skill, "SKILL.md")).isSymbolicLink(), true);
});

test("Apply refuses when a live file changed since the build, and Restore when one changed since Apply", async () => {
	const t = setup();
	await build(t);
	writeFileSync(join(t.skill, "refs", "a.md"), "edited by hand\n");
	await assert.rejects(applyCopy(t.skill, t.folder), { message: `these files changed in ${t.skill} since the build: refs/a.md; nothing was written` });
	assert.deepEqual(tree(t.skill), { ...LIVE, "refs/a.md": "edited by hand\n" });

	writeFileSync(join(t.skill, "refs", "a.md"), "a\n");
	await applyCopy(t.skill, t.folder);
	file(join(t.skill, "steps", "new.md"), "edited after apply\n");
	await assert.rejects(restoreCopy(t.skill, t.folder), { message: `these files changed in ${t.skill} since the build: steps/new.md; nothing was written` });
	assert.equal(readFileSync(join(t.root, "dotfiles", "SKILL.md"), "utf8"), "new skill\n");
});

test("a single file is applied and restored in place", async () => {
	const t = setup();
	const rules = join(t.root, "agent", "AGENTS.md");
	file(rules, "Rule 1\n");
	await prepareCopy({ unit: rules, folder: t.folder });
	writeFileSync(join(t.folder, "checkout", "AGENTS.md"), "Rule 1, reworded\n");
	assert.deepEqual(await applyCopy(rules, t.folder), ["AGENTS.md"]);
	assert.equal(readFileSync(rules, "utf8"), "Rule 1, reworded\n");
	await restoreCopy(rules, t.folder);
	assert.equal(readFileSync(rules, "utf8"), "Rule 1\n");
});

test("without the backup, Apply and Restore refuse", async () => {
	const t = setup();
	await build(t);
	rmSync(join(t.folder, "original"), { recursive: true });
	await assert.rejects(applyCopy(t.skill, t.folder), { message: `${t.folder} has no original/; the backup is gone` });
	assert.ok(existsSync(join(t.skill, "refs", "a.md")));
});
