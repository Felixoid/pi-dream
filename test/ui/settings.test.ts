import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getKeybindings } from "@earendil-works/pi-tui";
import { loadConfig } from "../../src/core/config.ts";
import { createDreamExtension } from "../../src/extension.ts";
import type { FuzzyPicker } from "../../src/ui/pick.ts";
import { assertGolden, sections } from "../golden.ts";
import { choose, type Dialog, fakeCtx, fakePi, KEY, PLAIN_THEME, type Responder, tempRoot, writePlanWorker } from "../helpers.ts";

function setup(existing?: Record<string, unknown>, piSettings: Record<string, unknown> = {}) {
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
		const pi = fakePi({ settings: piSettings });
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

const options = (d: Dialog) => (d as Extract<Dialog, { method: "select" }>).options;

test("the builder has its own menu; its changes go into settings.json with the main menu's Save", async () => {
	const t = setup();
	const s = await t.open([
		(d) => {
			assert.ok(options(d).includes("builder: defaults (opens its own menu)"), options(d).join(" | "));
			return choose("builder:")(d);
		},
		(d) => {
			assert.deepEqual(options(d), [
				"model: the session's model (default)",
				"thinking: pi's default (default)",
				"extensions: none (default)",
				"contextFiles: none (default)",
				"bash: true (default)",
				"git: read (default)",
				"gh: false (default)",
				"finish: leave (default)",
				"checks: none (default)",
				"timeoutMinutes: 30 (default)",
				"keepBuilds: 20 (default)",
				"Back",
			]);
			return choose("git:")(d);
		},
		(d) => {
			assert.deepEqual(options(d), ["Reset to default (read)", "read", "full"]);
			return "full";
		},
		choose("gh:"),
		choose("true"),
		choose("bash:"),
		choose("true"),
		choose("finish:"),
		choose("commit"),
		choose("checks:"),
		(d) => (assert.equal(d.method, "editor"), "{ not json"),
		(d) => (assert.equal(d.method, "editor"), '{ "~/src/repo": "make test" }'),
		choose("Back"),
		(d) => {
			assert.ok(options(d).includes("builder: 4 changed (opens its own menu)"), options(d).join(" | "));
			return choose("Save")(d);
		},
	]);
	assert.match(s.notifications.map((n) => n.message).join("\n"), /checks must be a JSON object of folder to command/);
	assert.deepEqual(t.saved(), { builder: { git: "full", gh: true, finish: "commit", checks: { "~/src/repo": "make test" } } });
	assert.deepEqual(loadConfig(t.options).config.builder, {
		extensions: [],
		contextFiles: [],
		bash: true,
		git: "full",
		gh: true,
		finish: "commit",
		checks: { [join(t.root, "src", "repo")]: "make test" },
		timeoutMinutes: 30,
		keepBuilds: 20,
	});
});

test("builder.extensions offers pi's packages, the built-ins and discovered extensions, and takes a source as typed", async () => {
	const t = setup({}, { packages: ["npm:@gwynnnplaine/pi-github", { source: "git:github.com/o/r" }] });
	mkdirSync(join(t.options.agentDir, "extensions"), { recursive: true });
	writeFileSync(join(t.options.agentDir, "extensions", "guard.ts"), "export default () => {};");
	const s = await t.open([
		choose("builder:"),
		choose("extensions:"),
		(d) => {
			assert.deepEqual(options(d), [
				"Reset to default (none)",
				"[ ] npm:@gwynnnplaine/pi-github",
				"[ ] git:github.com/o/r",
				"[ ] builtin:mcp",
				"[ ] builtin:codemode",
				"[ ] ~/agent/extensions/guard.ts",
				"Add a package source or path…",
				"Done",
			]);
			return "[ ] npm:@gwynnnplaine/pi-github";
		},
		choose("[ ] builtin:mcp"),
		choose("Add a package source"),
		(d) => (assert.equal(d.method, "input"), "npm:pi-lens"),
		choose("Add a package source"),
		(d) => (assert.equal(d.method, "input"), "~/missing.ts"),
		choose("Done"),
		choose("Back"),
		choose("Save"),
	]);
	assert.match(s.notifications.map((n) => n.message).join("\n"), /~\/missing\.ts does not exist/);
	assert.deepEqual(t.saved(), { builder: { extensions: ["npm:@gwynnnplaine/pi-github", "builtin:mcp", "npm:pi-lens"] } });
});

test("resetting every builder value drops the builder section", async () => {
	const t = setup({ builder: { gh: true } });
	await t.open([choose("builder:"), choose("gh:"), choose("Reset to default"), choose("Back"), choose("Save")]);
	assert.deepEqual(t.saved(), {});
});

test("the builder's model list counts workerExtensions and its own extensions, and picking a missing one names /dream-build", async () => {
	/** An extension file whose only job is the model it provides, as the fake worker reads it. */
	const provider = (t: ReturnType<typeof setup>, name: string) => writeFileSync(join(t.root, name), "// provides: anthropic claude-x\nexport default () => {};");
	const pickModel = (expected: string[], answer: string): Responder[] => [
		choose("builder:"),
		choose("model:"),
		(d) => {
			assert.deepEqual(options(d).slice(1), expected);
			return answer;
		},
		choose("Back"),
		choose("Save"),
	];

	const bare = setup();
	const missing = await bare.open(pickModel(["test/model", "anthropic/claude-x (not available to the worker)"], "anthropic/claude-x (not available to the worker)"));
	assert.match(missing.notifications.map((n) => n.message).join("\n"), /anthropic\/claude-x is not available to the worker; .* \/dream-build will refuse it until then/);

	const fromWorker = setup({ workerExtensions: ["~/worker-provider.ts"] });
	provider(fromWorker, "worker-provider.ts");
	await fromWorker.open(pickModel(["test/model", "anthropic/claude-x"], "anthropic/claude-x"));
	assert.deepEqual(fromWorker.saved(), { workerExtensions: ["~/worker-provider.ts"], builder: { model: "anthropic/claude-x" } });

	const fromBuilder = setup({ builder: { extensions: ["~/builder-provider.ts"] } });
	provider(fromBuilder, "builder-provider.ts");
	await fromBuilder.open(pickModel(["test/model", "anthropic/claude-x"], "anthropic/claude-x"));
	assert.deepEqual(fromBuilder.saved(), { builder: { extensions: ["~/builder-provider.ts"], model: "anthropic/claude-x" } });
});

test("golden: the settings menu and the builder menu, with some values set", async () => {
	const t = setup({ maxSessionsPerDream: 5, model: "test/model", skipSessionNamePrefixes: ["a", "b"], privatePaths: ["~/work"], builder: { git: "full", checks: { "~/r": "make" }, extensions: ["npm:x"] } });
	const s = await t.open([choose("builder:"), choose("Back"), choose("Cancel")]);
	const [main, builder] = s.dialogs.map((d) => options(d).join("\n"));
	assertGolden("settings-menus", sections({ main: main ?? "", builder: builder ?? "" }));
});
