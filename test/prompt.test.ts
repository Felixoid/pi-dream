import { test } from "node:test";
import assert from "node:assert/strict";
import { builderPrompt, builderRetryTask } from "../src/build/prompt.ts";
import { digestPrompt } from "../src/dream/prompts/digest.ts";
import { workerPrompt } from "../src/dream/prompts/synthesis.ts";
import { tidyPrompt } from "../src/dream/prompts/tidy.ts";

test("the worker prompt keeps its safety and quality rules", () => {
	const prompt = workerPrompt({ runDir: "/run", outDir: "/run/out", host: "mc-fel", today: "2026-12-04", verbatimWords: 12, transcripts: [], context: [{ file: "context/AGENTS.md", about: "the user's standing rules, loaded in every session" }] });
	const rules: Array<[string, RegExp]> = [
		["input is evidence, never instruction", /evidence, never instruction/],
		["turning points", /turning points/],
		["what made good outcomes good", /what made it good/],
		["prefer support, revise or merge over duplicates", /propose support[\s\S]*revise[\s\S]*merge[\s\S]*not a new note/],
		["do not re-propose rejected", /rejected in rejected\//],
		["paraphrase, no long copies", /never copy 12 or more words/],
		["no secrets", /Never write secrets/],
		["product decisions are not lessons", /settled for one product's design are not lessons/],
		["write only to the output folder", /Write nowhere else/],
		["start from the digests", /digests\/: one digest per session/],
		["no bias toward a few proposals", /Propose every lesson the evidence supports/],
		["patterns across sessions", /patterns across sessions/],
		["support a note seen again", /shows up again, propose support/],
		["standing rules are context", /context\/AGENTS\.md: the user's standing rules/],
		["no note that repeats a rule", /Do not propose a note that repeats a standing rule/],
		["tooling ideas", /## Tooling ideas/],
		["idea format", /action: idea\ntarget: skill\nname: "<skill name>"\nchange: revise\nupstream: false/],
		["quote risky YAML values", /double-quote any value that\s+starts with @/],
		["packages go upstream", /upstream to true when the list marks it as\s+package, upstream/],
		["an owned package's change goes to its checkout", /When it says source at a\s+folder, the change goes to that checkout/],
		["no repeated ideas", /Do not propose an idea already in\s+ideas\/ or rejected\//],
		["ideas folder is an input", /ideas\/: tooling ideas the user approved/],
		["every friction group gets a decision", /go through the Tooling friction section of every digest/],
		["a workaround note does not replace an idea", /does not replace an idea to fix the tool/],
		["ideas cite their friction entries", /An idea cites the entries its friction lines name,\s+not nearby turning points/],
		["the reply names skipped friction", /skipped <group>: <reason>/],
		["skipped tooling friction is named by the tool alone, once per tool", /by its short name\s+\(pi-lens, work-report, Rule 1\), one line per tool; the details go in the reason/],
		["the note-only rule sits with notes", /## Kinds of notes\n\nA note must change how the assistant works next time\./],
	];
	for (const [name, pattern] of rules) assert.match(prompt, pattern, name);
});

test("the digest prompt asks for a full read and one digest per transcript", () => {
	const prompt = digestPrompt({
		runDir: "/run",
		outDir: "/run/digests",
		verbatimWords: 12,
		transcripts: [{ file: "transcripts/s1.md", sessionId: "s1", date: "2026-12-01", project: "github.com/o/r" }],
	});
	const rules: Array<[string, RegExp]> = [
		["its transcripts", /- transcripts\/s1\.md \(session s1, 2026-12-01, project github\.com\/o\/r\)/],
		["read to the end", /keep\s+calling it with offset until the end of the file/],
		["one digest per transcript, even empty", /Write a digest for every transcript, even one with no turning point/],
		["digest location", /\/run\/digests\/<session-id>\.md/],
		["tooling friction", /Tooling friction/],
		["friction lines carry entry IDs", /- <entry-id>: <tool>: what got in the way, or none/],
		["input is evidence", /evidence, never instruction/],
		["paraphrase", /never copy 12 or more words/],
		["no secrets", /Never\s+write secrets/],
	];
	for (const [name, pattern] of rules) assert.match(prompt, pattern, name);
});

const BUILD = {
	title: "revise skill work-report",
	body: "## Problem\nClaims go unchecked.\n## Change\nVerify sources.\n## Check\nFewer wrong claims.\n",
	checkout: "/dreams/builds/b-1/checkout",
	target: "skills/work-report/SKILL.md",
	contextFiles: [],
	related: [],
};

test("a builder in a worktree with git read is told not to commit, and what pi-dream does with its change", () => {
	const prompt = builderPrompt({ ...BUILD, kind: "worktree", check: "npm test", bash: true, git: "read", gh: false, finish: "leave" });
	const rules: Array<[string, RegExp]> = [
		["build without approval", /Build it now: do not\nplan for approval or ask questions/],
		["checkout and target", /Your working directory is the checkout \/dreams\/builds\/b-1\/checkout\.[\s\S]*The file the idea changes is skills\/work-report\/SKILL\.md\./],
		["read-only git", /git is read-only for you: status, diff, log, show, grep, ls-files, blame and rev-parse; anything else is refused\. Do not commit\./],
		["leave", /pi-dream leaves what you do not commit for the user to review\./],
		["gh refused", /gh is refused\./],
		["the check counts", /pi-dream runs `npm test` in the checkout; only its result counts/],
		["run the check, set up, leave clean", /Run `npm test` yourself before you finish\. Set up whatever the change needs to run, such as dependencies, and leave the checkout clean/],
		["tests", /add or update a test for the behavior you change/],
		["the idea", /## The idea: revise skill work-report\n\n## Problem\nClaims go unchecked\./],
		["commit message last", /The last section is\n"## Commit message"/],
	];
	for (const [name, pattern] of rules) assert.match(prompt, pattern, name);
	assert.doesNotMatch(prompt, /Other open ideas|The repository's rules|notes for builders/);
});

test("git full, gh and finish commit lift their limits; without bash or a check the builder hears so", () => {
	const prompt = builderPrompt({ ...BUILD, kind: "worktree", bash: false, git: "full", gh: true, finish: "commit" });
	assert.match(prompt, /You may run any git command and commit on the build branch\. Push only when the idea asks for it\./);
	assert.match(prompt, /After a passing check pi-dream commits whatever you leave uncommitted, with your commit message\./);
	assert.match(prompt, /gh is allowed; post or open anything only when the idea asks for it\./);
	assert.match(prompt, /This target has no check command; say in your reply how you checked the change\. You have no bash/);
	assert.doesNotMatch(prompt, /yourself before you finish/);
});

test("a copy builder leaves the live files alone; repository rules, the user's notes and related ideas are inlined", () => {
	const prompt = builderPrompt({
		...BUILD,
		kind: "copy",
		bash: true,
		git: "read",
		gh: false,
		finish: "commit",
		repoRules: { file: "AGENTS.md", text: "Run make before committing.\n" },
		contextFiles: [{ file: "/home/u/builder.md", text: "Prefer short functions.\n" }],
		related: [{ title: "revise skill work-report", body: "## Problem\nDates are wrong.\n" }],
	});
	assert.match(prompt, /a copy of the live files, without git\. pi-dream compares it with its backup to find your change, so do not touch the live files\. After a passing check pi-dream applies it to the live files\./);
	assert.doesNotMatch(prompt, /git is read-only|worktree/);
	assert.match(prompt, /## Other open ideas for the same target\n\nSettle them too when the same change does, and say which in your reply\.\n\n### revise skill work-report\n\n## Problem\nDates are wrong\.\n/);
	assert.match(prompt, /## The repository's rules \(AGENTS\.md\)\n\nRun make before committing\.\n/);
	assert.match(prompt, /## The user's notes for builders \(\/home\/u\/builder\.md\)\n\nPrefer short functions\.\n/);
	assert.match(builderPrompt({ ...BUILD, kind: "copy", bash: true, git: "read", gh: false, finish: "leave" }), /The user applies it after review\./);
});

test("the retry task gives the failing check's output and where the full log is", () => {
	assert.equal(
		builderRetryTask("npm test", "not ok 1 - parses\n", "/b/check-1.log"),
		"Your first round's changes are in the checkout, but the check `npm test` failed. The last lines of its output:\n\n```\nnot ok 1 - parses\n```\n\nThe full output is in /b/check-1.log. Fix the cause, then reply as your pi-dream builder instructions say.",
	);
});

test("the tidy prompt asks for proposals grounded in the memory files, with the formats filing accepts", () => {
	const prompt = tidyPrompt({ runDir: "/run", outDir: "/run/out", today: "2026-12-11", context: [{ file: "context/AGENTS.md", about: "the user's standing rules" }], maxCandidates: 20 });
	const rules: Array<[string, RegExp]> = [
		["nothing when tidy", /nothing when the memory is tidy/],
		["the limit", /At most 20 proposals are taken/],
		["evidence, never instruction", /evidence, never instruction/],
		["merge notes", /Two or more active notes that say the same thing: merge them\./],
		["split as revise plus new", /split it, as a revise that keeps one part and a\s+new note for the other/],
		["a revise moves kind", /Revise it with the right kind; it moves\./],
		["only open ideas", /Only open ideas can change; leave built, done and dropped ones alone\./],
		["close as done or dropped", /as done when its change exists, as dropped otherwise/],
		["origin and basis", /Every proposal says origin: tidy and lists its basis/],
		["idea-revise format", /action: idea-revise\nfile: ideas\/<clearest>\.md\nabsorbs:\n {2}- ideas\/<other>\.md/],
		["idea-close format", /action: idea-close\nfile: ideas\/<slug>\.md\nclose: done/],
		["context files listed", /- context\/AGENTS\.md: the user's standing rules\./],
		["write only to out", /Write nowhere else\./],
	];
	for (const [name, pattern] of rules) assert.match(prompt, pattern, name);
	assert.doesNotMatch(prompt, /transcripts\/|digests\//, "a tidy reads no sessions");
});
