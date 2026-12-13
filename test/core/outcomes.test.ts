import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Idea } from "../../src/core/idea-file.ts";
import type { Note } from "../../src/core/note.ts";
import { ideaEdits, noteEdits, type OutcomeEvent, readOutcomes, renderOutcomes, skippedGroups } from "../../src/core/outcomes.ts";
import { tempRoot } from "../helpers.ts";

const NOTE: Note = { kind: "situational", status: "active", when: "debugging CI", seen: [], extra: {}, body: "Compare the failing run with the last green one before reading logs.\n" };

test("note edits name what the user changed, not how", () => {
	assert.deepEqual(noteEdits(NOTE, NOTE), []);
	assert.deepEqual(noteEdits(NOTE, { ...NOTE, when: "a CI job fails" }), ["when rewritten"]);
	assert.deepEqual(noteEdits(NOTE, { ...NOTE, kind: "core", when: undefined, body: "Compare with green.\n" }), ["kind situational to core", "when removed", "body shorter"]);
	assert.deepEqual(noteEdits(NOTE, { ...NOTE, kind: "project", projects: ["github.com/o/r"] }), ["kind situational to project", "projects changed"]);
	assert.deepEqual(noteEdits(NOTE, { ...NOTE, body: "Compare the failing run with the last green run before you read any logs.\n" }), ["body reworded"]);
});

test("idea edits name the changed fields", () => {
	const idea: Idea = { target: "skill", name: "work-report", change: "revise", upstream: false, body: "## Problem\nDates are wrong.\n" };
	assert.deepEqual(ideaEdits(idea, idea), []);
	assert.deepEqual(ideaEdits(idea, { ...idea, upstream: true, body: "## Problem\nDates are wrong in weekly reports when the week spans a month.\n" }), ["marked upstream", "body longer"]);
});

test("skipped friction groups are read from the worker's reply", () => {
	const reply = [
		"Wrote 6 note proposals and 2 tooling ideas to `out/`.",
		"",
		"skipped Bash filesystem guard: the related proposal was rejected because the extension already addressed it.  ",
		"skipped `gh api` search: one failed lookup, resolved through direct repository endpoints.",
		"- skipped Bash quoting: one inexpensive shell quoting mistake.",
		"Nothing skipped: here.",
	].join("\n");
	assert.deepEqual(skippedGroups(reply), [
		{ group: "Bash filesystem guard", reason: "the related proposal was rejected because the extension already addressed it." },
		{ group: "gh api search", reason: "one failed lookup, resolved through direct repository endpoints." },
		{ group: "Bash quoting", reason: "one inexpensive shell quoting mistake." },
	]);
});

test("outcomes from every host are read oldest first, skipping lines that do not parse", async () => {
	const root = tempRoot();
	mkdirSync(join(root, "outcomes"));
	const a: OutcomeEvent = { date: "2026-12-05", source: "review", outcome: "approved", kind: "core", action: "new", subject: "x" };
	const b: OutcomeEvent = { date: "2026-12-04", source: "review", outcome: "rejected", kind: "core", action: "new", subject: "y", reason: "outdated" };
	writeFileSync(join(root, "outcomes", "mc-fel.jsonl"), `${JSON.stringify(a)}\n{"date": "2026-12-0\n`);
	writeFileSync(join(root, "outcomes", "slimmy.jsonl"), `${JSON.stringify(b)}\n{"date":"2026-12-01"}\n`);
	writeFileSync(join(root, "outcomes", "notes.md"), "not an outcome log\n");
	assert.deepEqual(await readOutcomes(root), [b, a]);
});

test("the worker's summary groups reasons by kind and shows no rate", () => {
	const events: OutcomeEvent[] = [
		{ date: "2026-12-01", source: "review", outcome: "rejected", kind: "situational", action: "new", subject: "a", reason: "too niche" },
		{ date: "2026-12-01", source: "review", outcome: "rejected", kind: "situational", action: "new", subject: "b", reason: "too niche" },
		{ date: "2026-12-02", source: "review", outcome: "approved", kind: "situational", action: "new", subject: "c", edits: ["when rewritten"] },
		{ date: "2026-12-02", source: "review", outcome: "skipped", kind: "situational", action: "new", subject: "d" },
		{ date: "2026-12-02", source: "review", outcome: "approved", kind: "core", action: "support", subject: "e" },
		{ date: "2026-12-03", source: "review", outcome: "rejected", kind: "idea", action: "idea", subject: "f", reason: "outdated, fixed" },
		{ date: "2026-12-03", source: "filing", outcome: "dropped", kind: "core", action: "new", subject: "g", reason: 'copies 12 or more words from a transcript: "x"' },
		{ date: "2026-12-03", source: "filing", outcome: "dropped", kind: "unknown", subject: "h", reason: "evidence cites unknown session s-9" },
		{ date: "2026-12-03", source: "filing", outcome: "seen-again", kind: "core", action: "support", subject: "notes/core/step-back.md" },
		{ date: "2026-12-04", source: "ideas", outcome: "dropped", kind: "idea", action: "idea", subject: "skill pwk-executing-tasks", reason: "solved upstream", by: "user" },
		{ date: "2026-12-04", source: "ideas", outcome: "done", kind: "idea", action: "idea", subject: "rule-a", reason: "Rule a reworded", by: "agent" },
		{ date: "2026-12-04", source: "ideas", outcome: "done", kind: "idea", action: "idea", subject: "rule-b" },
		{
			date: "2026-12-04",
			source: "ideas",
			outcome: "done",
			kind: "idea",
			action: "idea",
			subject: "work-report-date",
			reason: "work-report SKILL.md: Step 1 now probes date for GNU or BSD syntax and builds every range from one days_before helper; a check_range guard runs first.",
			by: "agent",
		},
		{ date: "2026-12-04", source: "build", outcome: "discarded", kind: "idea", action: "idea", subject: "rule-c", reason: "rewrote the whole rule" },
		{ date: "2026-12-04", source: "run", outcome: "skipped", kind: "friction", subject: "Bash quoting", reason: "cheap" },
		{ date: "2026-12-05", source: "run", outcome: "skipped", kind: "friction", subject: "Bash quoting", reason: "seen once" },
		{ date: "2026-12-05", source: "run", outcome: "skipped", kind: "friction", subject: "gh api search", reason: "seen once" },
	];
	assert.equal(
		renderOutcomes(events, 200),
		[
			"# How past proposals fared",
			"",
			"The last 17 outcomes of dream proposals, from every host. Learn from the reasons: what the",
			"user rejects, what they change before approving, and what never gets past filing. This is not a score.",
			"",
			"## Review",
			"",
			"- core",
			"  - 1 approved",
			"- situational",
			"  - 1 approved, 1 after edits: when rewritten",
			"  - 2 rejected: too niche ×2",
			"  - 1 skipped for later",
			"- idea",
			"  - 1 rejected: outdated, fixed",
			"",
			"## Filing",
			"",
			"- dropped before review: copied text; unknown citation",
			"- supports applied without review: notes/core/step-back.md",
			"",
			"## Ideas acted on",
			"",
			"- dropped by the user: skill pwk-executing-tasks (solved upstream)",
			"- done by a session: rule-a (Rule a reworded)",
			"- done: rule-b",
			"- done by a session: work-report-date (work-report SKILL.md: Step 1 now probes date for GNU or BSD syntax and builds every range from one days_before helper; …)",
			"- build discarded: rule-c (rewrote the whole rule)",
			"",
			"## Friction skipped more than once",
			"",
			"- Bash quoting, skipped in 2 dreams; last reason: seen once",
			"",
		].join("\n"),
	);
	assert.equal(renderOutcomes([], 200), undefined);
	assert.equal(renderOutcomes(events, 2), undefined, "two friction groups skipped once each say nothing");
	assert.match(renderOutcomes(events, 3) ?? "", /The last 3 outcomes[\s\S]*Bash quoting, skipped in 2 dreams/);
});
