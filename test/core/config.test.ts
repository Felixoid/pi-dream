import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { ensureLayout, loadConfig } from "../../src/core/config.ts";
import { createDreamExtension } from "../../src/extension.ts";
import { assertGolden, sections } from "../golden.ts";
import { fakeCtx, fakePi, tempRoot } from "../helpers.ts";

const LAYOUT = ["notes/core", "notes/situational", "notes/project", "candidates/mc-fel", "rejected"];

test("with no env and no config, everything lives under <agent dir>/dreams and the host is the short hostname", () => {
	const home = tempRoot();
	const agentDir = join(home, ".pi", "agent");
	const { config, warnings } = loadConfig({ home, agentDir, env: {}, hostname: "mc-fel.local.lan" });
	assert.equal(config.dreamDir, join(agentDir, "dreams"));
	assert.equal(config.memoryRoot, join(agentDir, "dreams", "memory"));
	assert.equal(config.sessionsDir, join(agentDir, "sessions"));
	assert.equal(config.host, "mc-fel");
	assert.deepEqual(warnings, []);
});

test("the agent dir comes from pi itself unless a test passes one", () => {
	assert.equal(loadConfig({ env: {} }).config.dreamDir, join(getAgentDir(), "dreams"));
});

test("PI_DREAM_DIR, PI_DREAM_MEMORY and PI_CODING_AGENT_SESSION_DIR override the defaults", () => {
	const home = tempRoot();
	const { config } = loadConfig({
		home,
		agentDir: join(home, "agent"),
		env: { PI_DREAM_DIR: "~/dreams", PI_DREAM_MEMORY: "~/Nextcloud/pi-memory", PI_CODING_AGENT_SESSION_DIR: "/s" },
	});
	assert.equal(config.dreamDir, join(home, "dreams"));
	assert.equal(config.memoryRoot, join(home, "Nextcloud", "pi-memory"));
	assert.equal(config.sessionsDir, "/s");
});

test("settings.json in the dream dir sets the host, limits and sessions dir", () => {
	const home = tempRoot();
	const agentDir = join(home, "agent");
	mkdirSync(join(agentDir, "dreams"), { recursive: true });
	writeFileSync(join(agentDir, "dreams", "settings.json"), JSON.stringify({ host: "laptop", maxSessionsPerDream: 5, sessionsDir: "~/sessions" }));
	const { config } = loadConfig({ home, agentDir, env: {}, hostname: "ignored" });
	assert.equal(config.host, "laptop");
	assert.equal(config.maxSessionsPerDream, 5);
	assert.equal(config.sessionsDir, join(home, "sessions"));
});

test("an unreadable config falls back to defaults with a warning", () => {
	const home = tempRoot();
	const agentDir = join(home, "agent");
	mkdirSync(join(agentDir, "dreams"), { recursive: true });
	writeFileSync(join(agentDir, "dreams", "settings.json"), "{ not json");
	const { config, warnings } = loadConfig({ home, agentDir, env: {}, hostname: "h" });
	assert.equal(config.host, "h");
	assert.equal(warnings.length, 1);
	assert.match(warnings[0]!, /settings\.json/);
});

async function startSession(home: string, agentDir: string) {
	const pi = fakePi();
	createDreamExtension({ home, agentDir, hostname: "h", env: {} }).extension(pi.api);
	const session = fakeCtx({ cwd: home });
	await pi.emit("session_start", { reason: "startup" }, session.ctx);
	return session.notifications;
}

test("an old config.json is moved to settings.json once, at session start, and its values load", async () => {
	const home = tempRoot();
	const agentDir = join(home, "agent");
	const legacy = join(agentDir, "dreams", "config.json");
	const settings = join(agentDir, "dreams", "settings.json");
	mkdirSync(join(agentDir, "dreams"), { recursive: true });
	writeFileSync(legacy, JSON.stringify({ host: "laptop" }));
	const first = await startSession(home, agentDir);
	assert.equal(first.length, 1);
	assert.ok(first[0]!.message.includes(`moved ${legacy} to ${settings}`), first[0]!.message);
	assert.ok(!existsSync(legacy));
	assert.equal(loadConfig({ home, agentDir, env: {} }).config.host, "laptop");
	assert.deepEqual(await startSession(home, agentDir), []);
});

test("with both files, settings.json wins, config.json stays, and session start says it is ignored", async () => {
	const home = tempRoot();
	const agentDir = join(home, "agent");
	const legacy = join(agentDir, "dreams", "config.json");
	const settings = join(agentDir, "dreams", "settings.json");
	mkdirSync(join(agentDir, "dreams"), { recursive: true });
	writeFileSync(legacy, JSON.stringify({ host: "old" }));
	writeFileSync(settings, JSON.stringify({ host: "new" }));
	const notifications = await startSession(home, agentDir);
	assert.equal(notifications.length, 1);
	assert.ok(notifications[0]!.message.includes(`${legacy} is ignored; the settings are in ${settings}`), notifications[0]!.message);
	assert.ok(existsSync(legacy));
	assert.equal(loadConfig({ home, agentDir, env: {} }).config.host, "new");
});

test("ensureLayout creates the default memory root and every folder in it", async () => {
	const home = tempRoot();
	const { config } = loadConfig({ home, agentDir: join(home, "agent"), env: {}, hostname: "mc-fel" });
	await ensureLayout(config);
	for (const dir of LAYOUT) assert.ok(existsSync(join(config.memoryRoot, dir)), dir);
});

test("ensureLayout creates the folders in a custom memory root whose parent exists", async () => {
	const home = tempRoot();
	mkdirSync(join(home, "Nextcloud"));
	const { config } = loadConfig({ home, agentDir: join(home, "agent"), env: { PI_DREAM_MEMORY: "~/Nextcloud/pi-memory" }, hostname: "mc-fel" });
	await ensureLayout(config);
	for (const dir of LAYOUT) assert.ok(existsSync(join(config.memoryRoot, dir)), dir);
});

test("ensureLayout refuses a custom memory root whose parent does not exist", async () => {
	const home = tempRoot();
	const { config } = loadConfig({ home, agentDir: join(home, "agent"), env: { PI_DREAM_MEMORY: "~/Nextcloud/pi-memory" }, hostname: "h" });
	await assert.rejects(ensureLayout(config), /does not exist/);
	assert.ok(!existsSync(join(home, "Nextcloud")));
});

test("a custom memory root with a missing parent gives one warning at session start and no memory", async () => {
	const home = tempRoot();
	const dream = createDreamExtension({ home, agentDir: join(home, "agent"), hostname: "h", env: { PI_DREAM_MEMORY: "~/Nextcloud/pi-memory" } });
	const pi = fakePi();
	dream.extension(pi.api);
	const session = fakeCtx({ cwd: home });
	await pi.emit("session_start", { reason: "startup" }, session.ctx);
	assert.equal(session.notifications.length, 1);
	assert.equal(session.notifications[0]!.level, "warning");
	assert.match(session.notifications[0]!.message, /Nextcloud/);
	const systemPromptOptions = { sections: {} as Record<string, string> };
	await pi.emit("before_agent_start", { messageType: "user", prompt: "x", systemPromptOptions }, session.ctx);
	assert.deepEqual(systemPromptOptions.sections, {});
});

test("the default memory root gives no warning at session start even before it exists", async () => {
	const home = tempRoot();
	const dream = createDreamExtension({ home, agentDir: join(home, "agent"), hostname: "h", env: {} });
	const pi = fakePi();
	dream.extension(pi.api);
	const session = fakeCtx({ cwd: home });
	await pi.emit("session_start", { reason: "startup" }, session.ctx);
	assert.deepEqual(session.notifications, []);
});

test("hardening: an unknown config key, such as the old memoryRoot, is reported", () => {
	const home = tempRoot();
	const agentDir = join(home, "agent");
	mkdirSync(join(agentDir, "dreams"), { recursive: true });
	writeFileSync(join(agentDir, "dreams", "settings.json"), JSON.stringify({ memoryRoot: "~/x", host: "h" }));
	const { warnings } = loadConfig({ home, agentDir, env: {} });
	assert.deepEqual(warnings.map((w) => w.replace(/^.*settings\.json: /, "")), ["unknown key memoryRoot is ignored"]);
});

test("model and thinking come from settings.json; bad values are reported and ignored", () => {
	const home = tempRoot();
	const agentDir = join(home, "agent");
	mkdirSync(join(agentDir, "dreams"), { recursive: true });
	writeFileSync(join(agentDir, "dreams", "settings.json"), JSON.stringify({ model: "anthropic/claude-x", thinking: "high" }));
	assert.deepEqual([loadConfig({ home, agentDir, env: {} }).config.model, loadConfig({ home, agentDir, env: {} }).config.thinking], ["anthropic/claude-x", "high"]);
	writeFileSync(join(agentDir, "dreams", "settings.json"), JSON.stringify({ model: "no-slash", thinking: "max" }));
	const { config, warnings } = loadConfig({ home, agentDir, env: {} });
	assert.equal(config.model, undefined);
	assert.equal(config.thinking, undefined);
	assert.equal(warnings.length, 2);
});

function loadWith(settings: Record<string, unknown>) {
	const home = tempRoot();
	const agentDir = join(home, "agent");
	mkdirSync(join(agentDir, "dreams"), { recursive: true });
	writeFileSync(join(agentDir, "dreams", "settings.json"), JSON.stringify(settings));
	return { home, file: join(agentDir, "dreams", "settings.json"), ...loadConfig({ home, agentDir, env: {}, hostname: "h" }) };
}

const BUILDER_DEFAULT = { extensions: [], contextFiles: [], bash: true, git: "read", gh: false, finish: "leave", checks: {}, timeoutMinutes: 30, keepBuilds: 20 };

test("without a builder section the builder has its defaults", () => {
	const { config, warnings } = loadWith({});
	assert.deepEqual(config.builder, BUILDER_DEFAULT);
	assert.deepEqual(warnings, []);
});

test("the builder section expands paths, keeps package sources and built-ins as written", () => {
	const { config, warnings, home } = loadWith({
		builder: {
			model: "a/b",
			thinking: "high",
			extensions: ["npm:@gwynnnplaine/pi-github", "~/ext/guard.ts", "builtin:mcp", "git:github.com/o/r@v1"],
			contextFiles: ["~/style.md"],
			bash: false,
			git: "full",
			gh: true,
			finish: "commit",
			checks: { "~/src/dotfiles": "node --test" },
			timeoutMinutes: 10,
			keepBuilds: 5,
		},
	});
	assert.deepEqual(warnings, []);
	assert.deepEqual(config.builder, {
		model: "a/b",
		thinking: "high",
		extensions: ["npm:@gwynnnplaine/pi-github", join(home, "ext", "guard.ts"), "builtin:mcp", "git:github.com/o/r@v1"],
		contextFiles: [join(home, "style.md")],
		bash: false,
		git: "full",
		gh: true,
		finish: "commit",
		checks: { [join(home, "src", "dotfiles")]: "node --test" },
		timeoutMinutes: 10,
		keepBuilds: 5,
	});
});

test("a bad builder value warns and keeps its default; a bad section keeps them all", () => {
	const bad = loadWith({ builder: { git: "write", bash: "yes", checks: { "~/r": "" }, timeoutMinutes: 0, keepBuilds: 1.5, model: "gpt", extra: 1 } });
	assert.deepEqual(bad.config.builder, BUILDER_DEFAULT);
	assert.deepEqual(bad.warnings, [
		`${bad.file}: builder.git must be read or full, using the default`,
		`${bad.file}: builder.bash must be true or false, using the default`,
		`${bad.file}: builder.checks must be an object of folder to command, using the default`,
		`${bad.file}: builder.timeoutMinutes must be a positive integer, using the default`,
		`${bad.file}: builder.keepBuilds must be a positive integer, using the default`,
		`${bad.file}: builder.model must be provider/model, using the default`,
		`${bad.file}: unknown key builder.extra is ignored`,
	]);
	const list = loadWith({ builder: [] });
	assert.deepEqual(list.config.builder, BUILDER_DEFAULT);
	assert.deepEqual(list.warnings, [`${list.file}: builder must be an object, using the defaults`]);
});

/** Config fields that come from the environment, not from settings.json. */
const FOLDERS = new Set(["home", "agentDir", "dreamDir", "memoryRoot", "memoryRootIsDefault"]);

/** Object keys in sorted order, so the order the config is built in does not matter. */
function sortedKeys(value: unknown): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sortedKeys(v)]));
}

/** The config's settings fields, with the test's home written as `~`. */
function settingsOf(loaded: ReturnType<typeof loadWith>): string {
	const fields = Object.fromEntries(Object.entries(loaded.config).filter(([key]) => !FOLDERS.has(key)));
	return JSON.stringify(sortedKeys(fields), null, 2).replaceAll(loaded.home, "~");
}

test("golden: every settings key read from a good file and from a bad one, with the warnings", () => {
	const good = loadWith({
		host: "laptop.local",
		sessionsDir: "~/sessions",
		skipSessionNamePrefixes: ["subagent "],
		model: "anthropic/claude-x",
		thinking: "high",
		workerExtensions: ["~/ext/provider.ts"],
		privatePaths: ["~/work"],
		publicPaths: [" ~/work/oss "],
		privateMemory: " ~/own ",
		budgetBytes: 4096,
		maxSessionsPerDream: 5,
		builder: { git: "full", checks: { "~/r": "make" } },
	});
	const bad = loadWith({
		host: 7,
		sessionsDir: 5,
		skipSessionNamePrefixes: "subagent",
		model: "no-slash",
		thinking: "max",
		workerExtensions: "~/ext.ts",
		privatePaths: "~/work",
		publicPaths: [""],
		privateMemory: 3,
		budgetBytes: -1,
		maxSessionsPerDream: 1.5,
		memoryRoot: "~/x",
		builder: { git: "write", extra: 1 },
	});
	assertGolden(
		"settings",
		sections({
			"good: warnings": good.warnings.map((w) => w.replace(good.file, "settings.json")).sort().join("\n"),
			"good: settings": settingsOf(good),
			"bad: warnings": bad.warnings.map((w) => w.replace(bad.file, "settings.json")).sort().join("\n"),
			"bad: settings": settingsOf(bad),
		}),
	);
});
