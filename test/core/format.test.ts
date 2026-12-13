import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseCandidate, serializeCandidate, serializeRejected } from "../../src/core/candidate.ts";
import { readNotes } from "../../src/core/loader.ts";
import { MAX_SEEN, mergeSeen, parseNote, serializeNote } from "../../src/core/note.ts";
import { normalizeRemote } from "../../src/core/project.ts";
import { tempRoot } from "../helpers.ts";

const NOTE = `---
kind: project
project: github.com/clickhouse/clickhouse
when: touching RWLock code
status: active
seen:
  - mc-fel 2026-12-02 01a22dcf-cc89-76e0-9ed5-83a5148f988e
updated: 2026-12-02
---
When a second patch for the same class of hole appears, look for the structure that creates the class.

Why: the fourth patch was a hot-path registry.
`;

test("a valid note parses into its frontmatter fields and body", () => {
	const result = parseNote(NOTE);
	assert.ok(result.ok, result.ok ? "" : result.error);
	const { note } = result;
	assert.equal(note.kind, "project");
	assert.deepEqual(note.projects, ["github.com/clickhouse/clickhouse"]);
	assert.equal(note.when, "touching RWLock code");
	assert.equal(note.status, "active");
	assert.deepEqual(note.seen, ["mc-fel 2026-12-02 01a22dcf-cc89-76e0-9ed5-83a5148f988e"]);
	assert.equal(note.updated, "2026-12-02");
	assert.match(note.body, /^When a second patch/);
	assert.match(note.body, /Why: the fourth patch/);
});

test("a note survives a serialize and parse round trip, body unchanged", () => {
	const first = parseNote(NOTE);
	assert.ok(first.ok);
	const again = parseNote(serializeNote(first.note));
	assert.ok(again.ok);
	assert.deepEqual(again.note, first.note);
});

test("invalid notes are rejected with the field named", () => {
	const cases: Array<[string, RegExp]> = [
		["---\nstatus: active\n---\nx\n", /kind/],
		["---\nkind: core\nstatus: maybe\n---\nx\n", /status/],
		["---\nkind: project\nwhen: w\n---\nx\n", /project/],
		["---\nkind: situational\n---\nx\n", /when/],
		["no frontmatter at all\n", /frontmatter/],
	];
	for (const [text, field] of cases) {
		const result = parseNote(text);
		assert.ok(!result.ok, text);
		assert.match(result.error, field);
	}
});

test("reading a notes folder skips invalid notes with a warning naming the file and keeps the rest", async () => {
	const root = tempRoot();
	const dir = join(root, "notes", "core");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "good.md"), "---\nkind: core\nstatus: active\n---\nGood note.\n");
	writeFileSync(join(dir, "no-kind.md"), "---\nstatus: active\n---\nBroken.\n");
	writeFileSync(join(dir, "bad-status.md"), "---\nkind: core\nstatus: unknown\n---\nBroken.\n");
	writeFileSync(join(dir, "readme.txt"), "not a note");
	const { notes, warnings } = await readNotes(root, "notes/core");
	assert.deepEqual(notes.map((n) => n.path), ["notes/core/good.md"]);
	assert.equal(warnings.length, 2);
	assert.ok(warnings.some((w) => w.includes("notes/core/no-kind.md") && /kind/.test(w)));
	assert.ok(warnings.some((w) => w.includes("notes/core/bad-status.md") && /status/.test(w)));
});

test("reading a missing notes folder gives no notes and no warnings", async () => {
	assert.deepEqual(await readNotes(tempRoot(), "notes/core"), { notes: [], warnings: [] });
});

const EVIDENCE = "mc-fel 2026-12-02 01a22dcf-cc89-76e0-9ed5-83a5148f988e a1b2c3d4: the user asked whether it was getting too complex";

test("a new candidate parses with its evidence and the proposed note", () => {
	const text = `---
action: new
evidence:
  - "${EVIDENCE}"
rationale: A short question flipped the approach.
---
---
kind: core
status: active
---
Step back when patches pile up.
`;
	const result = parseCandidate(text);
	assert.ok(result.ok, result.ok ? "" : result.error);
	const { candidate } = result;
	assert.equal(candidate.action, "new");
	assert.deepEqual(candidate.evidence, [
		{ host: "mc-fel", date: "2026-12-02", session: "01a22dcf-cc89-76e0-9ed5-83a5148f988e", entry: "a1b2c3d4", paraphrase: "the user asked whether it was getting too complex" },
	]);
	assert.equal(candidate.note?.kind, "core");
	assert.equal(candidate.note?.body.trim(), "Step back when patches pile up.");
	const again = parseCandidate(serializeCandidate(candidate));
	assert.ok(again.ok);
	assert.deepEqual(again.candidate, candidate);
});

test("a support candidate needs a target and has no proposed note", () => {
	const result = parseCandidate(`---\naction: support\ntarget: notes/core/x.md\ntarget_sha256: ${"a".repeat(64)}\nevidence:\n  - "${EVIDENCE}"\nrationale: Seen again.\n---\n`);
	assert.ok(result.ok, result.ok ? "" : result.error);
	assert.equal(result.candidate.target, "notes/core/x.md");
	assert.equal(result.candidate.targetSha256, "a".repeat(64));
	assert.equal(result.candidate.note, undefined);
});

test("invalid candidates are rejected with the field named", () => {
	const head = (fields: string) => `---\n${fields}\n---\n`;
	const ev = `evidence:\n  - "${EVIDENCE}"\nrationale: r`;
	const note = "---\nkind: core\nstatus: active\n---\nBody.\n";
	const cases: Array<[string, RegExp]> = [
		[head(`action: revise\n${ev}`) + note, /target/],
		[head(`action: combine\n${ev}`), /action/],
		[head(`action: support\ntarget: ../outside.md\n${ev}`), /target/],
		[head(`action: support\ntarget: notes/core/x.md\nrationale: r`), /evidence/],
		[head(`action: support\ntarget: notes/core/x.md\nevidence:\n  - "no ids here"\nrationale: r`), /evidence/],
		[head(`action: support\ntarget: notes/core/x.md\nevidence:\n  - "${EVIDENCE}"`), /rationale/],
		[head(`action: new\n${ev}`), /note/],
		[head(`action: new\n${ev}`) + "---\nstatus: active\n---\nBody.\n", /kind/],
	];
	for (const [text, field] of cases) {
		const result = parseCandidate(text);
		assert.ok(!result.ok, text);
		assert.match(result.error, field, text);
	}
});

test("unquoted frontmatter values YAML would reject still parse as text", () => {
	const idea = (name: string) =>
		`---\naction: idea\ntarget: extension\nname: ${name}\nchange: revise\nupstream: true\nevidence:\n  - "${EVIDENCE}"\nrationale: r\n---\n## Problem\np\n`;
	const cases: Array<[string, string]> = [
		["@the-forge-flow/gh-pi", "@the-forge-flow/gh-pi"],
		["Rule 3: If user is upset and too harsh, probably it's time to suggest a break", "Rule 3: If user is upset and too harsh, probably it's time to suggest a break"],
		['`py-yank` says "hi": twice', '`py-yank` says "hi": twice'],
	];
	for (const [written, expected] of cases) {
		const result = parseCandidate(idea(written));
		assert.ok(result.ok, result.ok ? "" : result.error);
		assert.equal(result.candidate.idea?.name, expected);
	}
});

test("an unquoted rationale YAML would reject still parses as text", () => {
	const support = (rationale: string) =>
		`---\naction: support\ntarget: notes/core/x.md\nevidence:\n  - "${EVIDENCE}"\nrationale: ${rationale}\n---\n`;
	const cases: Array<[string, string]> = [
		[
			"Seen again outside ClickHouse: finding the failure signature first would have saved a round.",
			"Seen again outside ClickHouse: finding the failure signature first would have saved a round.",
		],
		['"Ask first" saved a detour.', '"Ask first" saved a detour.'],
		["'Ask first' saved a detour.", "'Ask first' saved a detour."],
		["A long line that wraps\n  onto a second line: with a colon", "A long line that wraps onto a second line: with a colon"],
	];
	for (const [written, expected] of cases) {
		const result = parseCandidate(support(written));
		assert.ok(result.ok, result.ok ? "" : result.error);
		assert.equal(result.candidate.rationale, expected);
	}
});

test("a frontmatter error that quoting cannot fix reports the original error", () => {
	const result = parseCandidate(`---\naction: support\ntarget: notes/core/x.md\nevidence:\n  - "${EVIDENCE}"\n   - broken\nrationale: r\n---\n`);
	assert.ok(!result.ok);
	assert.match(result.error, /^frontmatter: /);
});

test("SSH and HTTPS remotes normalize to the same project key", () => {
	assert.equal(normalizeRemote("git@github.com:ClickHouse/ClickHouse.git"), "github.com/clickhouse/clickhouse");
	assert.equal(normalizeRemote("https://github.com/ClickHouse/ClickHouse"), "github.com/clickhouse/clickhouse");
	assert.equal(normalizeRemote("ssh://git@github.com:22/ClickHouse/ClickHouse.git/"), "github.com/clickhouse/clickhouse");
	assert.equal(normalizeRemote("https://user:pw@gitlab.example.com/a/b.git\n"), "gitlab.example.com/a/b");
});

const MERGED_NOTE = "---\nkind: core\nstatus: active\n---\nOne lesson in place of two.\n";

test("a merge candidate lists its sources and carries the merged note; the target defaults to the first source", () => {
	const text = `---\naction: merge\nsources:\n  - notes/core/a.md\n  - path: notes/core/b.md\n    sha256: ${"b".repeat(64)}\nevidence:\n  - "${EVIDENCE}"\nrationale: Two notes say the same thing.\n---\n${MERGED_NOTE}`;
	const result = parseCandidate(text);
	assert.ok(result.ok, result.ok ? "" : result.error);
	const { candidate } = result;
	assert.deepEqual(candidate.sources, [{ path: "notes/core/a.md" }, { path: "notes/core/b.md", sha256: "b".repeat(64) }]);
	assert.equal(candidate.target, "notes/core/a.md");
	assert.equal(candidate.note?.body.trim(), "One lesson in place of two.");
	const again = parseCandidate(serializeCandidate(candidate));
	assert.ok(again.ok);
	assert.deepEqual(again.candidate, candidate);
});

test("a merge may write the merged note to a new path", () => {
	const text = `---\naction: merge\ntarget: notes/core/combined.md\nsources: [notes/core/a.md, notes/core/b.md]\nevidence:\n  - "${EVIDENCE}"\nrationale: r\n---\n${MERGED_NOTE}`;
	const result = parseCandidate(text);
	assert.ok(result.ok, result.ok ? "" : result.error);
	assert.equal(result.candidate.target, "notes/core/combined.md");
});

test("invalid merge candidates are rejected with the field named", () => {
	const tail = `evidence:\n  - "${EVIDENCE}"\nrationale: r\n---\n`;
	const cases: Array<[string, RegExp]> = [
		[`---\naction: merge\nsources: [notes/core/a.md]\n${tail}${MERGED_NOTE}`, /sources: .*at least two/],
		[`---\naction: merge\n${tail}${MERGED_NOTE}`, /sources/],
		[`---\naction: merge\nsources: [notes/core/a.md, ../b.md]\n${tail}${MERGED_NOTE}`, /sources: \.\.\/b\.md/],
		[`---\naction: merge\nsources: [notes/core/a.md, notes/core/a.md]\n${tail}${MERGED_NOTE}`, /twice/],
		[`---\naction: merge\nsources: [notes/core/a.md, notes/core/b.md]\n${tail}`, /note/],
	];
	for (const [text, field] of cases) {
		const result = parseCandidate(text);
		assert.ok(!result.ok, text);
		assert.match(result.error, field, text);
	}
});

test("long frontmatter lines are written on one line", () => {
	const paraphrase = "the user explained at some length that exploring an idea together is a discussion and not a request to build it";
	const result = parseCandidate(`---\naction: new\nevidence:\n  - "mc-fel 2026-12-02 s1 e1: ${paraphrase}"\nrationale: r\n---\n---\nkind: situational\nwhen: ${paraphrase}\n---\nBody.\n`);
	assert.ok(result.ok, result.ok ? "" : result.error);
	const text = serializeCandidate(result.candidate);
	assert.ok(text.includes(`  - "mc-fel 2026-12-02 s1 e1: ${paraphrase}"`) || text.includes(`  - mc-fel 2026-12-02 s1 e1: ${paraphrase}\n`), text);
	assert.ok(text.includes(`when: ${paraphrase}\n`), text);
});

test("fix D and J: a project key must be plain path segments, and project notes need a when line", () => {
	for (const project of ["../../x", "github.com//x", "a/./b", "a\\b"]) {
		const result = parseNote(`---\nkind: project\nproject: '${project}'\nwhen: w\n---\nx\n`);
		assert.ok(!result.ok, project);
		assert.match(result.error, /project/);
	}
	const badInList = parseNote("---\nkind: project\nproject:\n  - github.com/a/b\n  - ../x\nwhen: w\n---\nx\n");
	assert.ok(!badInList.ok);
	assert.match(badInList.error, /project: \.\.\/x/);
	const noWhen = parseNote("---\nkind: project\nproject: github.com/a/b\n---\nx\n");
	assert.ok(!noWhen.ok);
	assert.match(noWhen.error, /when: required for project notes/);
});

test("a project note can name several repositories, and one project stays a plain key", () => {
	const text = "---\nkind: project\nproject:\n  - https://github.com/ClickHouse/ClickHouse.git\n  - github.com/clickhouse/clickhouse-private\nwhen: w\n---\nx\n";
	const result = parseNote(text);
	assert.ok(result.ok, result.ok ? "" : result.error);
	assert.deepEqual(result.note.projects, ["github.com/clickhouse/clickhouse", "github.com/clickhouse/clickhouse-private"]);
	const again = parseNote(serializeNote(result.note));
	assert.ok(again.ok);
	assert.deepEqual(again.note.projects, result.note.projects);
	const single = parseNote(NOTE);
	assert.ok(single.ok);
	assert.match(serializeNote(single.note), /^project: github\.com\/clickhouse\/clickhouse$/m);
});

test("seen lines merge without duplicates, in date order, keeping only the newest MAX_SEEN", () => {
	assert.equal(MAX_SEEN, 10);
	const day = (n: number) => `h 2026-11-${String(n).padStart(2, "0")} s-${n}`;
	assert.deepEqual(mergeSeen([day(3), day(1)], [day(2), day(3)]), [day(1), day(2), day(3)]);
	const many = Array.from({ length: 14 }, (_, i) => day(i + 1));
	assert.deepEqual(mergeSeen(many.slice(7), many.slice(0, 7)), many.slice(4));
});

const SHA = "a".repeat(64);

test("a tidy idea-revise names its idea file, the ideas it absorbs and its basis, and round-trips", () => {
	const text = [
		"---",
		"action: idea-revise",
		"file: ideas/pi-lens-read-widening.md",
		"absorbs:",
		"  - ideas/pi-lens-hash-context.md",
		"target: extension",
		"name: pi-lens",
		"change: revise",
		'upstream: "true"',
		"origin: tidy",
		"basis:",
		"  - ideas/pi-lens-read-widening.md",
		"  - ideas/pi-lens-hash-context.md",
		"rationale: Both ask pi-lens to stop widening reads.",
		"---",
		"## Problem",
		"Reads widen.",
		"",
	].join("\n");
	const parsed = parseCandidate(text);
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	assert.deepEqual(parsed.candidate, {
		action: "idea-revise",
		file: "ideas/pi-lens-read-widening.md",
		absorbs: [{ path: "ideas/pi-lens-hash-context.md" }],
		origin: "tidy",
		basis: ["ideas/pi-lens-read-widening.md", "ideas/pi-lens-hash-context.md"],
		evidence: [],
		rationale: "Both ask pi-lens to stop widening reads.",
		idea: { target: "extension", name: "pi-lens", change: "revise", upstream: true, body: "## Problem\nReads widen.\n" },
	});
	const filled = { ...parsed.candidate, fileSha256: SHA, absorbs: [{ path: "ideas/pi-lens-hash-context.md", sha256: SHA }] };
	assert.deepEqual(parseCandidate(serializeCandidate(filled)), { ok: true, candidate: filled });
	assert.doesNotMatch(serializeCandidate(filled), /evidence/);
});

test("a tidy idea-close says how the idea closes; a tidy merge needs no evidence", () => {
	const close = parseCandidate("---\naction: idea-close\nfile: ideas/old.md\nclose: done\norigin: tidy\nbasis:\n  - ideas/old.md\n  - ideas/newer.md\nrationale: The newer idea's change already covers it.\n---\n");
	assert.ok(close.ok, close.ok ? "" : close.error);
	assert.deepEqual(close.candidate, { action: "idea-close", file: "ideas/old.md", close: "done", origin: "tidy", basis: ["ideas/old.md", "ideas/newer.md"], evidence: [], rationale: "The newer idea's change already covers it." });
	assert.deepEqual(parseCandidate(serializeCandidate(close.candidate)), close);
	const merge = parseCandidate(`---\naction: merge\nsources:\n  - notes/core/a.md\n  - notes/core/b.md\norigin: tidy\nbasis:\n  - notes/core/a.md\n  - notes/core/b.md\nrationale: Same lesson.\n---\n${NOTE.replace("kind: project\nproject: github.com/clickhouse/clickhouse\nwhen: touching RWLock code\n", "kind: core\n")}`);
	assert.ok(merge.ok, merge.ok ? "" : merge.error);
	assert.deepEqual(merge.candidate.evidence, []);
	assert.equal(merge.candidate.target, "notes/core/a.md");
});

test("invalid tidy and idea-file candidates are rejected with the field named", () => {
	const head = (lines: string[]) => `---\n${lines.join("\n")}\nrationale: R.\n---\n`;
	const cases: Array<[string[], RegExp]> = [
		[["action: retire", "target: notes/core/a.md", "origin: tidy"], /basis: a tidy candidate names the notes, ideas or rejected proposals it rests on/],
		[["action: retire", "target: notes/core/a.md", "origin: tidy", "basis:", "  - ../secrets.md"], /basis: \.\.\/secrets\.md is not a note, idea or rejected path/],
		[["action: retire", "target: notes/core/a.md", "origin: dream", "basis:", "  - notes/core/a.md"], /origin: expected tidy or nothing/],
		[["action: retire", "target: notes/core/a.md"], /evidence: at least one line is required/],
		[["action: idea-close", "file: ideas/a.md", "origin: tidy", "basis:", "  - ideas/a.md"], /close: expected one of done, dropped/],
		[["action: idea-close", "file: notes/core/a.md", "close: done", "origin: tidy", "basis:", "  - ideas/a.md"], /file: idea-close needs the idea's path under ideas\//],
		[["action: idea-revise", "file: ideas/a.md", "absorbs:", "  - ideas/a.md", "origin: tidy", "basis:", "  - ideas/a.md"], /absorbs: ideas\/a\.md is listed twice/],
	];
	for (const [lines, error] of cases) {
		const parsed = parseCandidate(head(lines));
		assert.ok(!parsed.ok && error.test(parsed.error), `${lines.join(" ")}: ${parsed.ok ? "parsed" : parsed.error}`);
	}
});

test("a rejected tidy candidate keeps its idea file, what it absorbs, how it closes and its basis", () => {
	const close = parseCandidate("---\naction: idea-close\nfile: ideas/old.md\nclose: dropped\norigin: tidy\nbasis:\n  - ideas/old.md\nrationale: Outdated.\n---\n");
	assert.ok(close.ok);
	assert.equal(
		serializeRejected(close.candidate, { from: "mc-fel", rejected: "2026-12-11", reason: "wrong" }),
		"---\naction: idea-close\nfile: ideas/old.md\nclose: dropped\norigin: tidy\nbasis:\n  - ideas/old.md\nfrom: mc-fel\nrejected: 2026-12-11\nreason: wrong\n---\nRationale: Outdated.\n",
	);
});
