import { test } from "node:test";
import assert from "node:assert/strict";
import { CURSOR_MARKER, getKeybindings } from "@earendil-works/pi-tui";
import { filterOptions, FuzzyPicker, searchableSelect } from "../../src/ui/pick.ts";
import { KEY, PLAIN_THEME } from "../helpers.ts";

const IDEAS = [
	"revise skill work-report (ideas/work-report-date.md)",
	"revise skill work-report (ideas/work-report-agent-preflight.md)",
	"revise extension pi-lens (upstream) (ideas/pi-lens-read-widening.md)",
	"revise agents-rule Rule 1: the git operations (ideas/rule1-no-stash-red-green-copies.md)",
];

function picker(options: readonly string[] = IDEAS) {
	const picked: Array<string | undefined> = [];
	const p = new FuzzyPicker({ tui: { requestRender: () => {} }, theme: PLAIN_THEME, keybindings: getKeybindings(), title: "Open tooling ideas (4)", options, done: (c) => picked.push(c) });
	const type = (text: string) => {
		for (const ch of text) p.handleInput(ch);
	};
	const shown = () => p.render(100).map((l) => l.trim()).filter((l) => l.startsWith("→") || l.startsWith("revise") || l === "No matches");
	return { p, picked, type, shown };
}

test("fuzzy filtering keeps the letters in order, across words, best matches first", () => {
	assert.deepEqual(filterOptions(IDEAS, ""), IDEAS);
	assert.deepEqual(filterOptions(IDEAS, "work rep"), [IDEAS[0], IDEAS[1]]);
	assert.deepEqual(filterOptions(IDEAS, "wrkrep"), [IDEAS[0], IDEAS[1]]);
	assert.deepEqual(filterOptions(IDEAS, "lens"), [IDEAS[2], IDEAS[3]], "l-e-n-s also appears in order across rule1-no-stash, ranked lower");
	assert.deepEqual(filterOptions(IDEAS, "zzz"), []);
});

test("an option typed out in full comes first, even when others match as well", () => {
	const rows = ["[x] ~/a/b.js", "[ ] ~/a/b.js"];
	assert.deepEqual(filterOptions(rows, "[ ] ~/a/b.js"), ["[ ] ~/a/b.js", "[x] ~/a/b.js"]);
});

test("typing narrows the list, arrows move, enter picks the highlighted row", () => {
	const t = picker();
	t.type("work rep");
	assert.deepEqual(t.shown(), [`→ ${IDEAS[0]}`, IDEAS[1]]);
	t.p.handleInput(KEY.down);
	assert.deepEqual(t.shown(), [IDEAS[0], `→ ${IDEAS[1]}`]);
	t.p.handleInput(KEY.enter);
	assert.deepEqual(t.picked, [IDEAS[1]]);
});

test("escape cancels; with nothing matching, it says so and enter picks nothing", () => {
	const t = picker();
	t.type("zzz");
	assert.deepEqual(t.shown(), ["No matches"]);
	t.p.handleInput(KEY.enter);
	assert.deepEqual(t.picked, []);
	t.p.handleInput(KEY.escape);
	assert.deepEqual(t.picked, [undefined]);
});

test("the search line shows the cursor only while the picker has focus", () => {
	const t = picker();
	t.p.focused = true;
	assert.ok(t.p.render(100).some((l) => l.includes(CURSOR_MARKER)), "the input draws its cursor when focused");
	t.p.focused = false;
	assert.ok(!t.p.render(100).some((l) => l.includes(CURSOR_MARKER)));
});

test("outside the terminal UI the plain select is used", async () => {
	const calls: unknown[] = [];
	const ctx = { mode: "rpc", ui: { select: async (title: string, options: string[]) => (calls.push({ title, options }), options[1]), custom: () => assert.fail("no custom UI in rpc mode") } };
	assert.equal(await searchableSelect(ctx as any, "Pick", ["a", "b"]), "b");
	assert.deepEqual(calls, [{ title: "Pick", options: ["a", "b"] }]);
});

test("page down and page up move the highlight by one screen of rows", () => {
	const rows = Array.from({ length: 30 }, (_, i) => `revise row ${String(i + 1).padStart(2, "0")}`);
	const t = picker(rows);
	t.p.handleInput(KEY.pageDown);
	assert.ok(t.shown().includes("→ revise row 13"));
	t.p.handleInput(KEY.pageUp);
	assert.ok(t.shown().includes("→ revise row 01"));
});
