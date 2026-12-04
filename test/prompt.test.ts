import { test } from "node:test";
import assert from "node:assert/strict";
import { workerPrompt } from "../src/prompt.ts";

test("the worker prompt keeps its safety and quality rules", () => {
	const prompt = workerPrompt({ runDir: "/run", outDir: "/run/out", host: "mc-fel", today: "2026-12-04", verbatimWords: 12, transcripts: [] });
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
	];
	for (const [name, pattern] of rules) assert.match(prompt, pattern, name);
});
