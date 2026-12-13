import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCandidate, serializeCandidate, serializeRejected } from "../src/core/candidate.ts";
import { type Idea, type IdeaFile, serializeIdeaFile } from "../src/core/idea-file.ts";
import { parseNote, serializeNote } from "../src/core/note.ts";
import { buildReport, cleanupCommands } from "../src/build/report.ts";
import { type NoteFile, renderMemory } from "../src/core/loader.ts";
import type { OutcomeEvent } from "../src/core/outcomes.ts";
import { renderOutcomes } from "../src/core/outcomes.ts";
import { builderPrompt, builderRetryTask, builderReviseTask, builderTask } from "../src/build/prompt.ts";
import { digestPrompt, digestTask } from "../src/dream/prompts/digest.ts";
import { workerPrompt, workerTask } from "../src/dream/prompts/synthesis.ts";
import { tidyPrompt, tidyTask } from "../src/dream/prompts/tidy.ts";
import { toolingInventory } from "../src/core/tooling.ts";
import { assertGolden, sections } from "./golden.ts";

const TRANSCRIPTS = [
	{ file: "transcripts/s1.md", sessionId: "s1", date: "2026-12-01", project: "github.com/o/r" },
	{ file: "transcripts/s2.md", sessionId: "s2", date: "2026-12-02", private: true },
];
const CONTEXT = [
	{ file: "context/AGENTS.md", about: "the user's standing rules, loaded in every session" },
	{ file: "context/tooling.md", about: "the user's skills, prompt templates and extensions, and who owns each" },
	{ file: "context/outcomes.md", about: "how past proposals fared" },
];

test("golden: the digest, synthesis and tidy prompts and their tasks", () => {
	assertGolden("prompt-digest", digestPrompt({ runDir: "/run", outDir: "/run/digests", verbatimWords: 12, transcripts: TRANSCRIPTS }));
	const synthesis = { runDir: "/run", outDir: "/run/out", host: "mc-fel", today: "2026-12-11", verbatimWords: 12, transcripts: TRANSCRIPTS, context: CONTEXT };
	assertGolden("prompt-synthesis", workerPrompt(synthesis));
	assertGolden("prompt-synthesis-private", workerPrompt({ ...synthesis, privateMemory: true }));
	assertGolden("prompt-tidy", tidyPrompt({ runDir: "/run", outDir: "/run/out", today: "2026-12-11", context: CONTEXT, maxCandidates: 20, privateMemory: true }));
	assertGolden("prompt-tasks", sections({ digest: digestTask("/run/digests"), synthesis: workerTask("/run/out"), tidy: tidyTask("/run/out") }));
});

const IDEA_BODY = "## Problem\nClaims go unchecked.\n\n## Change\nVerify sources.\n\n## Check\nFewer wrong claims.\n";
const BUILD = { title: "revise skill work-report", body: IDEA_BODY, checkout: "/dreams/builds/b-1/checkout", target: "skills/work-report/SKILL.md" };

test("golden: the builder prompts and tasks", () => {
	assertGolden(
		"prompt-builder",
		sections({
			"worktree, git read, leave, with a check": builderPrompt({ ...BUILD, kind: "worktree", check: "npm test", bash: true, git: "read", gh: false, finish: "leave", contextFiles: [], related: [] }),
			"worktree, git full, gh, commit, no bash, no check": builderPrompt({ ...BUILD, kind: "worktree", bash: false, git: "full", gh: true, finish: "commit", contextFiles: [], related: [] }),
			"copy, commit, rules, context files and related ideas": builderPrompt({
				...BUILD,
				kind: "copy",
				check: "make check",
				bash: true,
				git: "read",
				gh: false,
				finish: "commit",
				repoRules: { file: "AGENTS.md", text: "Run make before committing.\n" },
				contextFiles: [{ file: "/home/u/builder.md", text: "Prefer short functions.\n" }],
				related: [{ title: "revise skill work-report", body: "## Problem\nDates are wrong.\n" }],
			}),
			build: builderTask(),
			revise: builderReviseTask("  Drop the second paragraph.  \n"),
			retry: builderRetryTask("npm test", "not ok 1 - parses\n", "/b/check-1.log"),
		}),
	);
});

const EVIDENCE = '  - "mc-fel 2026-12-02 01a22dcf-cc89-76e0-9ed5-83a5148f988e a1b2c3d4: the user asked whether it was getting too complex"';
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

/** Candidate files as a worker or filing writes them, one per action. */
const CANDIDATES: Record<string, string> = {
	new: `---
action: new
target: notes/situational/step-back.md
evidence:
${EVIDENCE}
rationale: A short question flipped the approach.
created: 2026-12-02T12:00:00.000Z
---
---
kind: situational
when: patches for the same class of bug pile up
status: active
seen:
  - mc-fel 2026-12-02 01a22dcf-cc89-76e0-9ed5-83a5148f988e
updated: 2026-12-02
---
Step back and look for the structure that creates the class.
`,
	support: `---
action: support
target: notes/core/x.md
target_sha256: ${SHA_A}
evidence:
${EVIDENCE}
rationale: Seen again.
---
`,
	revise: `---
action: revise
target: private/notes/project/locks.md
target_sha256: ${SHA_A}
evidence:
${EVIDENCE}
rationale: Sharper.
---
---
kind: project
project:
  - github.com/clickhouse/clickhouse
  - github.com/acme/internal
when: touching RWLock code
status: active
owner: felix
---
Look for the structure first.
`,
	retire: `---
action: retire
target: notes/core/old.md
target_sha256: ${SHA_A}
origin: tidy
basis:
  - notes/core/old.md
rationale: A standing rule covers it.
---
`,
	merge: `---
action: merge
sources:
  - path: notes/core/a.md
    sha256: ${SHA_A}
  - path: notes/core/b.md
    sha256: ${SHA_B}
evidence:
${EVIDENCE}
rationale: Two notes say the same thing.
---
---
kind: core
status: active
---
One lesson in place of two.
`,
	idea: `---
action: idea
target: skill
name: work-report
change: revise
upstream: false
project: github.com/o/r
evidence:
${EVIDENCE}
rationale: Wrong claims twice.
---
${IDEA_BODY}`,
	"idea-revise": `---
action: idea-revise
file: ideas/pi-lens-read-widening.md
file_sha256: ${SHA_A}
absorbs:
  - path: ideas/pi-lens-hash-context.md
    sha256: ${SHA_B}
target: extension
name: pi-lens
change: revise
upstream: "true"
origin: tidy
basis:
  - ideas/pi-lens-read-widening.md
  - ideas/pi-lens-hash-context.md
rationale: Both ask pi-lens to stop widening reads.
---
## Problem
Reads widen.
`,
	"idea-close": `---
action: idea-close
file: private/ideas/old.md
file_sha256: ${SHA_A}
close: done
origin: tidy
basis:
  - private/ideas/old.md
  - ideas/newer.md
rationale: The newer idea's change already covers it.
---
`,
};

function parsed(text: string) {
	const result = parseCandidate(text);
	assert.ok(result.ok, result.ok ? "" : result.error);
	return result.candidate;
}

test("golden: every candidate action, serialized after a parse, and as rejected/ keeps it", () => {
	assertGolden("candidates", sections(Object.fromEntries(Object.entries(CANDIDATES).map(([action, text]) => [action, serializeCandidate(parsed(text))]))));
	const rejected = { from: "mc-fel", rejected: "2026-12-11", reason: "too niche" };
	assertGolden("rejected", sections(Object.fromEntries(Object.entries(CANDIDATES).map(([action, text]) => [action, serializeRejected(parsed(text), rejected)]))));
});

test("golden: a note with extra keys and several projects", () => {
	const note = parseNote(CANDIDATES.revise!.split("---\n").slice(3).join("---\n").replace(/^/, "---\n"));
	assert.ok(note.ok, note.ok ? "" : note.error);
	assertGolden("note", serializeNote({ ...note.note, seen: ["mc-fel 2026-12-02 s1", "air 2026-12-03 s2"], updated: "2026-12-11" }));
});

const WORKTREE_BUILD = {
	kind: "worktree",
	folder: "/dreams/builds/20261211-1200 work-report",
	checkout: "/dreams/builds/20261211-1200 work-report/checkout",
	repo: "/home/u/dotfiles",
	branch: "dream/work-report",
	base: "abc1234",
	check: "passed",
	landed: false,
	applied: true,
	date: "2026-12-11",
} as const;
const COPY_BUILD = {
	kind: "copy",
	folder: "/dreams/builds/20261211-1300-agents",
	checkout: "/dreams/builds/20261211-1300-agents/checkout",
	target: "/home/u/.pi/agent/AGENTS.md",
	check: "none",
	landed: true,
	date: "2026-12-11",
} as const;

test("golden: idea files with and without a build", () => {
	const idea: Idea = { target: "skill", name: "work-report", change: "revise", upstream: false, projects: ["github.com/o/r"], body: IDEA_BODY };
	const open: IdeaFile = { status: "open", idea, seen: ["mc-fel 2026-12-02 s1"], created: "2026-12-02", updated: "2026-12-02" };
	assertGolden(
		"idea-files",
		sections({
			open: serializeIdeaFile(open),
			"built in a worktree, landed in the checkout": serializeIdeaFile({ ...open, status: "built", build: WORKTREE_BUILD }),
			"done from a copy": serializeIdeaFile({ ...open, idea: { ...idea, target: "agents-rule", name: "Rule 1", projects: [] }, status: "done", reason: "Applied the rule.", build: COPY_BUILD }),
			dropped: serializeIdeaFile({ ...open, idea: { ...idea, upstream: true }, status: "dropped", reason: "Upstream fixed it." }),
		}),
	);
});

test("golden: a build report and its cleanup commands", () => {
	assertGolden(
		"build-report",
		sections({
			"worktree report": buildReport(WORKTREE_BUILD),
			"worktree cleanup": cleanupCommands(WORKTREE_BUILD).join("\n"),
			"worktree in the user's checkout, cleanup": cleanupCommands({ ...WORKTREE_BUILD, checkout: "/home/u/dotfiles", applied: false }).join("\n"),
			"copy report": buildReport(COPY_BUILD),
			"copy not applied report": buildReport({ ...COPY_BUILD, landed: false }),
			"copy cleanup": cleanupCommands(COPY_BUILD).join("\n"),
		}),
	);
});

const EVENTS: OutcomeEvent[] = [
	{ date: "2026-12-01", source: "review", outcome: "approved", kind: "core", action: "new", subject: "step-back" },
	{ date: "2026-12-01", source: "review", outcome: "approved", kind: "core", action: "revise", subject: "verify", edits: ["body reworded", "when rewritten"] },
	{ date: "2026-12-02", source: "review", outcome: "rejected", kind: "situational", action: "new", subject: "a", reason: "too niche" },
	{ date: "2026-12-02", source: "review", outcome: "rejected", kind: "situational", action: "new", subject: "b", reason: "too niche" },
	{ date: "2026-12-02", source: "review", outcome: "rejected", kind: "situational", action: "new", subject: "c", reason: "belongs to a project" },
	{ date: "2026-12-02", source: "review", outcome: "skipped", kind: "project", action: "new", subject: "d" },
	{ date: "2026-12-03", source: "review", outcome: "approved", kind: "idea", action: "idea", subject: "e", edits: ["body shorter"] },
	{ date: "2026-12-03", source: "filing", outcome: "dropped", kind: "core", action: "new", subject: "f", reason: "over the limit of 20 candidates per dream" },
	{ date: "2026-12-03", source: "filing", outcome: "dropped", kind: "unknown", subject: "g", reason: "evidence cites unknown session x" },
	{ date: "2026-12-03", source: "filing", outcome: "dropped", kind: "core", action: "new", subject: "h", reason: 'copies 12 or more words from a transcript: "x"' },
	{ date: "2026-12-03", source: "filing", outcome: "seen-again", kind: "core", action: "support", subject: "notes/core/step-back.md" },
	{ date: "2026-12-04", source: "ideas", outcome: "done", kind: "idea", action: "idea", subject: "rule1", by: "agent", reason: "Added the rule to AGENTS.md." },
	{ date: "2026-12-04", source: "ideas", outcome: "dropped", kind: "idea", action: "idea", subject: "lens", by: "user", reason: "x".repeat(130) },
	{ date: "2026-12-05", source: "build", outcome: "built", kind: "idea", action: "idea", subject: "work-report" },
	{ date: "2026-12-05", source: "run", outcome: "skipped", kind: "friction", subject: "pi-lens", reason: "upstream" },
	{ date: "2026-12-06", source: "run", outcome: "skipped", kind: "friction", subject: "pi-lens", reason: "still upstream" },
	{ date: "2026-12-06", source: "run", outcome: "skipped", kind: "friction", subject: "work-report", reason: "once" },
];

test("golden: the outcome summary a worker reads", () => {
	assertGolden("outcomes", renderOutcomes(EVENTS, 200) ?? "");
});

function noteFile(path: string, text: string): NoteFile {
	const note = parseNote(text);
	assert.ok(note.ok, note.ok ? "" : note.error);
	return { path, note: note.note, text };
}

test("golden: the memory section a session loads, with project notes over the budget as an index", () => {
	const core = [noteFile("notes/core/a.md", "---\nkind: core\nstatus: active\n---\nAnswer the question asked.\n"), noteFile("private/notes/core/b.md", "---\nkind: core\nstatus: active\n---\nSay what you checked.\n")];
	const project = [
		noteFile("notes/project/short.md", "---\nkind: project\nproject: github.com/o/r\nwhen: building r\nstatus: active\n---\nRun make first.\n"),
		noteFile("private/notes/project/long.md", `---\nkind: project\nproject: github.com/o/r\nwhen: touching the lock code\nstatus: active\n---\n${"Look for the structure. ".repeat(20)}\n`),
	];
	const situational = [
		noteFile("notes/situational/c.md", "---\nkind: situational\nwhen: debugging CI\nstatus: active\n---\nCompare with main.\n"),
		noteFile("private/notes/situational/d.md", "---\nkind: situational\nwhen: reading private logs\nstatus: active\n---\nKeep secrets out.\n"),
	];
	const memory = { projectKey: "github.com/o/r", core, project, situational, warnings: [] };
	const rendered = renderMemory(memory, { shared: "/mem", private: "/own" }, 420);
	assertGolden("memory", sections({ text: rendered.text ?? "", warnings: rendered.warnings.join("\n") }));
});

test("golden: the tooling inventory the dream worker reads", () => {
	const user = (path: string) => ({ path, scope: "user", origin: "top-level" });
	const commands = [
		{ name: "skill:work-report", description: "Generate a work report\nfor a period.", source: "skill", sourceInfo: user("/home/u/.pi/agent/skills/work-report/SKILL.md") },
		{ name: "review", description: "x".repeat(210), source: "prompt", sourceInfo: user("/home/u/.pi/agent/prompts/review.md") },
		{ name: "dream", description: "Dream over sessions", source: "extension", sourceInfo: { path: "/home/u/src/pi-dream/index.ts", origin: "package", source: "../src/pi-dream", baseDir: "/home/u/src/pi-dream" } },
		{ name: "local", source: "extension", sourceInfo: { path: "/work/.pi/extensions/local.ts", scope: "project", origin: "top-level" } },
	];
	const tools = [
		{ name: "read", description: "Read a file", sourceInfo: { path: "<builtin>" } },
		{ name: "lens", description: "Diagnostics", sourceInfo: { path: "/home/u/.pi/agent/npm/node_modules/pi-lens/index.ts", origin: "package", source: "npm:pi-lens" } },
		{ name: "yank", sourceInfo: { path: "/home/u/.pi/agent/npm/node_modules/@felixoid/py-yank/index.ts", origin: "package", source: "npm:@felixoid/py-yank@1.0" } },
	];
	const found = {
		extensions: ["/home/u/.pi/agent/extensions/guard.ts", "/home/u/src/pi-dream", "/work/.pi/extensions/hook.ts"],
		cwd: "/work",
		checkouts: new Map([["@felixoid/py-yank", "/home/u/src/pi-yank"]]),
	};
	assertGolden("tooling", toolingInventory(commands, tools, "/home/u", found));
});
