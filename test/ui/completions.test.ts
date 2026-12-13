import { test } from "node:test";
import assert from "node:assert/strict";
import { dreamCompletions } from "../../src/ui/completions.ts";

const MODELS = [
	{ provider: "anthropic", id: "claude-x", name: "Claude X" },
	{ provider: "github-copilot", id: "gpt-6", name: "GPT 6" },
];
const values = (text: string) => dreamCompletions(text, MODELS)?.map((c) => c.value) ?? null;

test("an empty argument offers the subcommands and both flags", () => {
	assert.deepEqual(values(""), ["tidy", "cancel", "config", "settings", "--model ", "--thinking ", "--keep-digests "]);
	assert.deepEqual(values("c"), ["cancel", "config"]);
	assert.deepEqual(values("s"), ["settings"]);
	assert.equal(values("settings "), null);
	assert.deepEqual(values("--"), ["--model ", "--thinking ", "--keep-digests "]);
});

test("after tidy only its flags are offered, without --keep-digests", () => {
	assert.deepEqual(values("tidy "), ["tidy --model ", "tidy --thinking "]);
	assert.deepEqual(values("tidy --thinking h"), ["tidy --thinking high "]);
});

test("after --model, models are offered as provider/id, matched anywhere in the name", () => {
	assert.deepEqual(values("--model "), ["--model anthropic/claude-x ", "--model github-copilot/gpt-6 "]);
	assert.deepEqual(values("--model gpt"), ["--model github-copilot/gpt-6 "]);
	assert.deepEqual(values("--model claude x"), null);
	assert.deepEqual(values("--thinking high --model clau"), ["--thinking high --model anthropic/claude-x "]);
});

test("after --thinking, the levels are offered", () => {
	assert.deepEqual(values("--thinking "), ["--thinking off ", "--thinking minimal ", "--thinking low ", "--thinking medium ", "--thinking high ", "--thinking xhigh "]);
	assert.deepEqual(values("--model a/b --thinking h"), ["--model a/b --thinking high "]);
});

test("a flag already given is not offered again, and subcommands take no arguments", () => {
	assert.deepEqual(values("--model a/b "), ["--model a/b --thinking ", "--model a/b --keep-digests "]);
	assert.deepEqual(values("--keep-digests "), ["--keep-digests --model ", "--keep-digests --thinking "]);
	assert.deepEqual(values("--model a/b --thinking low "), ["--model a/b --thinking low --keep-digests "]);
	assert.deepEqual(values("--model a/b --thinking low --keep-digests "), null);
	assert.equal(values("cancel "), null);
	assert.equal(values("config "), null);
});

test("a model the worker cannot load is marked in its suggestion", () => {
	const items = dreamCompletions("--model ", MODELS, new Set(["anthropic/claude-x"]));
	assert.deepEqual(items?.map((c) => c.description), ["anthropic", "github-copilot, not available to the worker"]);
});
