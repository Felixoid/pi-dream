import { test } from "node:test";
import assert from "node:assert/strict";
import { digestPrompt, workerPrompt } from "../src/prompt.ts";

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
