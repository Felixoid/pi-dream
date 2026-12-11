import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type PiLaunch, spawnPi } from "../src/worker.ts";
import { tempRoot } from "./helpers.ts";

/** A stand-in for pi that prints what it was started with, or sleeps when FAKE_SLEEP is set. */
function fakePi(root: string): string {
	const script = join(root, "fake-pi.mjs");
	writeFileSync(
		script,
		[
			"if (process.env.FAKE_SLEEP) setTimeout(() => {}, 60_000);",
			"else console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), guardEnv: process.env.GUARD_SETTING, userEnv: process.env.USER_SETTING }));",
		].join("\n"),
	);
	return `${process.execPath} ${script}`;
}

function setup() {
	const root = realpathSync(tempRoot());
	const cwd = join(root, "checkout");
	mkdirSync(cwd);
	const launch: PiLaunch = {
		cwd,
		tools: "*",
		excludeTools: ["bash"],
		guard: "/x/guard.ts",
		prompt: "/x/prompt.md",
		task: "Build the idea.",
		log: join(root, "worker.log"),
		env: { GUARD_SETTING: "from the launch" },
	};
	const options = { extensions: ["/x/provider.ts", "builtin:mcp"], model: "a/b", thinking: "low", env: { PI_DREAM_WORKER_COMMAND: fakePi(root), USER_SETTING: "from the options" }, timeoutMs: 30_000 };
	return { root, cwd, launch, options };
}

test("a worker starts pi bare, with the caller's tools, extensions before the guard, prompt and task, in its folder", async () => {
	const t = setup();
	const result = await spawnPi(t.launch, t.options).done;
	assert.deepEqual(result, { code: 0, signal: null, cancelled: false, timedOut: false, log: t.launch.log });
	assert.deepEqual(JSON.parse(readFileSync(t.launch.log, "utf8")), {
		args: [
			"--no-session",
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
			"--no-context-files",
			"--tools",
			"*",
			"--exclude-tools",
			"bash",
			"-e",
			"/x/provider.ts",
			"-e",
			"builtin:mcp",
			"-e",
			"/x/guard.ts",
			"--append-system-prompt",
			"/x/prompt.md",
			"--model",
			"a/b",
			"--thinking",
			"low",
			"--print",
			"Build the idea.",
		],
		cwd: t.cwd,
		guardEnv: "from the launch",
		userEnv: "from the options",
	});
});

test("without excluded tools, model or thinking, those flags are left out", async () => {
	const t = setup();
	const { excludeTools: _, ...launch } = t.launch;
	await spawnPi({ ...launch, tools: "read,grep,find,ls,write" }, { ...t.options, extensions: [], model: undefined, thinking: undefined }).done;
	const { args } = JSON.parse(readFileSync(t.launch.log, "utf8")) as { args: string[] };
	assert.deepEqual(args, ["--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--tools", "read,grep,find,ls,write", "-e", "/x/guard.ts", "--append-system-prompt", "/x/prompt.md", "--print", "Build the idea."]);
});

test("a worker past its time limit is stopped and reports it; cancel stops one too", async () => {
	const t = setup();
	const slow = { ...t.options, env: { ...t.options.env, FAKE_SLEEP: "1" } };
	const timed = await spawnPi(t.launch, { ...slow, timeoutMs: 200 }).done;
	assert.deepEqual({ timedOut: timed.timedOut, cancelled: timed.cancelled, signal: timed.signal }, { timedOut: true, cancelled: true, signal: "SIGTERM" });
	const worker = spawnPi(t.launch, slow);
	setTimeout(() => worker.cancel(), 200);
	const cancelled = await worker.done;
	assert.deepEqual({ timedOut: cancelled.timedOut, cancelled: cancelled.cancelled, signal: cancelled.signal }, { timedOut: false, cancelled: true, signal: "SIGTERM" });
});
