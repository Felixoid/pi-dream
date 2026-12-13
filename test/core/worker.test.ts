import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type PiLaunch, spawnPi } from "../../src/core/worker.ts";
import { tempRoot } from "../helpers.ts";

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

test("in JSON mode the worker reads pi's events, keeps the last assistant text as the reply, and logs stderr apart", async () => {
	const t = setup();
	const script = join(t.root, "fake-json.mjs");
	writeFileSync(
		script,
		[
			"const out = (o) => JSON.stringify(o) + '\\n';",
			"const tool = out({ type: 'tool_execution_start', toolName: 'edit', args: { path: 'AGENTS.md' } });",
			"process.stdout.write(tool.slice(0, 10));",
			"setTimeout(() => {",
			"  process.stdout.write(tool.slice(10));",
			"  process.stdout.write(out({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'first' }] } }));",
			"  process.stdout.write(out({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.\\u2028' }, { type: 'toolCall' }, { type: 'text', text: ' Bye.' }] } }));",
			"  process.stdout.write('not json\\n');",
			"  process.stderr.write('a warning\\n');",
			"  console.log(JSON.stringify({ type: 'args', args: process.argv.slice(2) }));",
			"}, 50);",
		].join("\n"),
	);
	const events: unknown[] = [];
	const launch = { ...t.launch, json: { stderrLog: join(t.root, "worker.stderr.log"), onEvent: (e: unknown) => events.push(e) } };
	const result = await spawnPi(launch, { ...t.options, env: { PI_DREAM_WORKER_COMMAND: `${process.execPath} ${script}` } }).done;
	assert.equal(result.reply, "Done.\u2028 Bye.");
	assert.deepEqual(events.slice(0, 3).map((e) => (e as { type: string }).type), ["tool_execution_start", "message_end", "message_end"]);
	const args = (events[3] as { args: string[] }).args;
	assert.deepEqual(args.slice(args.indexOf("--mode"), args.indexOf("--mode") + 2), ["--mode", "json"]);
	assert.ok(!args.includes("--print"));
	assert.equal(readFileSync(join(t.root, "worker.stderr.log"), "utf8"), "a warning\n");
	assert.match(readFileSync(t.launch.log, "utf8"), /^\{"type":"tool_execution_start".*\nnot json\n/s);
});
