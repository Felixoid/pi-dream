import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getKeybindings } from "@earendil-works/pi-tui";
import { loadConfig } from "../src/config.ts";
import { createDreamExtension } from "../src/extension.ts";
import type { FuzzyPicker } from "../src/pick.ts";
import { choose, type Dialog, fakeCtx, fakePi, KEY, PLAIN_THEME, type Responder, tempRoot, writePlanWorker } from "./helpers.ts";

function setup(existing?: Record<string, unknown>) {
	const root = tempRoot();
	const agentDir = join(root, "agent");
	const file = join(agentDir, "dreams", "settings.json");
	if (existing) {
		mkdirSync(join(agentDir, "dreams"), { recursive: true });
		writeFileSync(file, JSON.stringify(existing));
	}
	const env = { PI_DREAM_WORKER_COMMAND: `${process.execPath} ${writePlanWorker(root)}`, FAKE_MODELS: "test model" };
	const options = { agentDir, home: root, hostname: "mc-fel", env };
	const open = async (respond: Responder[], subcommand = "config") => {
		const pi = fakePi();
		createDreamExtension(options).extension(pi.api);
		const session = fakeCtx({ cwd: root, respond });
		await pi.command("dream", subcommand, session.ctx);
		return session;
	};
	const saved = () => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	return { root, file, options, open, saved };
}

const typeIn = (text: string): Responder => (d: Dialog) => {
	assert.equal(d.method, "input");
	return text;
};

test("the settings menu shows every setting with its value or default, and the folders it cannot change", async () => {
	const t = setup({ maxSessionsPerDream: 5 });
	const s = await t.open([choose("Cancel")]);
	const menu = s.dialogs[0] as Extract<Dialog, { method: "select" }>;
	assert.match(menu.title, /Dream dir: .*dreams \(default; set PI_DREAM_DIR to change it\)/);
	assert.match(menu.title, /Memory: .*memory \(default; set PI_DREAM_MEMORY to change it\)/);
	assert.ok(menu.options.includes("model: the session's model (default)"));
	assert.ok(menu.options.includes("thinking: pi's default (default)"));
	assert.ok(menu.options.includes("host: mc-fel (default)"));
	assert.ok(menu.options.includes("maxSessionsPerDream: 5"));
	assert.ok(menu.options.includes("keepRuns: 10 (default)"));
	assert.deepEqual(menu.options.slice(-2), ["Save", "Cancel"]);
});

test("/dream settings opens the same menu as /dream config, naming settings.json", async () => {
	const t = setup({ maxSessionsPerDream: 5 });
	const config = (await t.open([choose("Cancel")])).dialogs[0] as Extract<Dialog, { method: "select" }>;
	const settings = (await t.open([choose("Cancel")], "settings")).dialogs[0] as Extract<Dialog, { method: "select" }>;
	assert.deepEqual(settings, config);
	assert.ok(settings.title.includes(`Settings file: ${t.file}`));
});

test("model and thinking are picked from lists, and Save writes settings.json", async () => {
	const t = setup();
	await t.open([choose("model:"), choose("anthropic/claude-x"), choose("thinking:"), choose("high"), choose("Save")]);
	assert.deepEqual(t.saved(), { model: "anthropic/claude-x", thinking: "high" });
	const { config } = loadConfig(t.options);
	assert.equal(config.model, "anthropic/claude-x");
	assert.equal(config.thinking, "high");
});

test("numbers are checked and asked again; text and lists are typed in", async () => {
	const t = setup();
	const s = await t.open([
		choose("maxSessionsPerDream:"),
		choose("Set a value"),
		typeIn("zero"),
		typeIn("7"),
		choose("host:"),
		choose("Set a value"),
		typeIn("laptop"),
		choose("skipSessionNamePrefixes:"),
		choose("Set a value"),
		typeIn('"agent_team ", subagent'),
		choose("Save"),
	]);
	assert.match(s.notifications.map((n) => n.message).join("\n"), /maxSessionsPerDream must be a positive whole number/);
	assert.deepEqual(t.saved(), { maxSessionsPerDream: 7, host: "laptop", skipSessionNamePrefixes: ["agent_team ", "subagent"] });
});

test("Reset to default removes the key, values equal to the default are not written, and unknown keys are kept", async () => {
	const t = setup({ model: "a/b", keepRuns: 3, custom: "kept" });
	await t.open([choose("model:"), choose("Reset to default"), choose("keepRuns:"), choose("Set a value"), typeIn("10"), choose("Save")]);
	assert.deepEqual(t.saved(), { custom: "kept" });
});

test("Cancel or Escape writes nothing", async () => {
	const t = setup();
	await t.open([choose("model:"), choose("anthropic/claude-x"), choose("Cancel")]);
	assert.ok(!existsSync(t.file));
	await t.open([choose("thinking:"), choose("low"), () => undefined]);
	assert.ok(!existsSync(t.file));
});

test("models the worker cannot load come last, marked, and picking one warns", async () => {
	const t = setup();
	const s = await t.open([
		choose("model:"),
		(d) => {
			const options = (d as Extract<Dialog, { method: "select" }>).options;
			assert.deepEqual(options.slice(1), ["test/model", "anthropic/claude-x (not available to the worker)"]);
			return options[2];
		},
		choose("Save"),
	]);
	assert.match(s.notifications.map((n) => n.message).join("\n"), /anthropic\/claude-x is not available to the worker/);
	assert.deepEqual(t.saved(), { model: "anthropic/claude-x" });
});

test("workerExtensions is picked by toggling discovered extensions, and a path can be added", async () => {
	const t = setup();
	const extDir = join(t.options.agentDir, "extensions");
	mkdirSync(join(extDir, "with-index"), { recursive: true });
	writeFileSync(join(extDir, "provider.js"), "export default () => {};");
	writeFileSync(join(extDir, "with-index", "index.ts"), "export default () => {};");
	writeFileSync(join(extDir, "notes.txt"), "not an extension");
	writeFileSync(join(t.root, "extra.ts"), "export default () => {};");
	const toggle = (label: string): Responder => (d: Dialog) => {
		const options = (d as Extract<Dialog, { method: "select" }>).options;
		const row = options.find((o) => o.endsWith(label));
		assert.ok(row, `${label} in ${options.join(" | ")}`);
		return row;
	};
	const s = await t.open([
		choose("workerExtensions:"),
		(d) => {
			const options = (d as Extract<Dialog, { method: "select" }>).options;
			assert.deepEqual(options, ["Reset to default (none)", "[ ] ~/agent/extensions/provider.js", "[ ] ~/agent/extensions/with-index", "Add a path…", "Done"]);
			return options[1];
		},
		toggle("with-index"),
		toggle("with-index"),
		choose("Add a path"),
		(d) => (assert.equal(d.method, "input"), join(t.root, "missing.js")),
		choose("Add a path"),
		(d) => (assert.equal(d.method, "input"), "~/extra.ts"),
		(d) => {
			const options = (d as Extract<Dialog, { method: "select" }>).options;
			assert.ok(options.includes("[x] ~/agent/extensions/provider.js"));
			assert.ok(options.includes("[ ] ~/agent/extensions/with-index"));
			assert.ok(options.includes("[x] ~/extra.ts"));
			return "Done";
		},
		choose("Save"),
	]);
	assert.match(s.notifications.map((n) => n.message).join("\n"), /missing\.js does not exist/);
	assert.deepEqual(t.saved(), { workerExtensions: ["~/agent/extensions/provider.js", "~/extra.ts"] });
	const { config } = loadConfig(t.options);
	assert.deepEqual(config.workerExtensions, [join(extDir, "provider.js"), join(t.root, "extra.ts")]);
});

test("Reset to default clears workerExtensions", async () => {
	const t = setup({ workerExtensions: ["~/x.js"] });
	await t.open([choose("workerExtensions:"), choose("Reset to default"), choose("Save")]);
	assert.deepEqual(t.saved(), {});
});

test("the settings menu filters as you type, with the folders shown above the search line", async () => {
	const t = setup();
	const pi = fakePi();
	createDreamExtension(t.options).extension(pi.api);
	const session = fakeCtx({ cwd: t.root });
	let rows: string[] = [];
	session.ctx.ui.custom = (factory: (...args: any[]) => FuzzyPicker) =>
		new Promise((resolve) => {
			const menu = factory({ requestRender: () => {} }, PLAIN_THEME, getKeybindings(), resolve);
			for (const ch of "keepr") menu.handleInput(ch);
			rows = menu.render(400).map((l) => l.trim());
			menu.handleInput(KEY.escape);
		});
	await pi.command("dream", "config", session.ctx);
	assert.ok(rows.includes("pi-dream settings"));
	assert.ok(rows.some((r) => r.startsWith("Dream dir: ")));
	assert.ok(rows.includes("→ keepRuns: 10 (default)"));
	assert.ok(!rows.some((r) => r.startsWith("model:")));
	assert.match(session.notifications.at(-1)?.message ?? "", /settings not changed/);
});
