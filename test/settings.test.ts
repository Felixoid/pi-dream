import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { createDreamExtension } from "../src/extension.ts";
import { choose, type Dialog, fakeCtx, fakePi, type Responder, tempRoot } from "./helpers.ts";

function setup(existing?: Record<string, unknown>) {
	const root = tempRoot();
	const agentDir = join(root, "agent");
	const file = join(agentDir, "dreams", "config.json");
	if (existing) {
		mkdirSync(join(agentDir, "dreams"), { recursive: true });
		writeFileSync(file, JSON.stringify(existing));
	}
	const options = { agentDir, home: root, hostname: "mc-fel", env: {} };
	const open = async (respond: Responder[]) => {
		const pi = fakePi();
		createDreamExtension(options).extension(pi.api);
		const session = fakeCtx({ cwd: root, respond });
		await pi.command("dream", "config", session.ctx);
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

test("model and thinking are picked from lists, and Save writes config.json", async () => {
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
