// Feature acceptance: two hosts dream over their own sessions and share only reviewed notes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { createDreamExtension } from "../src/extension.ts";
import { choose, confirmYes, fakeCtx, fakePi, gitRepo, tempRoot, writeFakeWorker, writeSession } from "./helpers.ts";

const NOW = () => new Date("2026-12-02T12:00:00Z");
/** Completed sessions: last changed a day before NOW, so they are idle. */
const completed = (file: string, n: number) => {
	const t = NOW().getTime() / 1000 - 86_400 + n;
	utimesSync(file, t, t);
};

function host(root: string, name: string, worker: string, memoryRoot: string) {
	const home = join(root, name);
	const agentDir = join(home, ".pi", "agent");
	const env = { PI_DREAM_MEMORY: memoryRoot, PI_DREAM_WORKER_COMMAND: `${process.execPath} ${worker}` };
	return { home, agentDir, hostname: name, now: NOW, env };
}

async function startSession(options: ReturnType<typeof host>, cwd: string) {
	const dream = createDreamExtension(options);
	const pi = fakePi();
	dream.extension(pi.api);
	const current = join(options.agentDir, "sessions", "--current--", "current.jsonl");
	const session = fakeCtx({ cwd, sessionFile: current });
	await pi.emit("session_start", { reason: "startup" }, session.ctx);
	return { dream, pi, session, current };
}

async function systemPromptSections(pi: ReturnType<typeof fakePi>, ctx: unknown) {
	const systemPromptOptions = { sections: {} as Record<string, string>, selectedTools: [] };
	await pi.emit("before_agent_start", { messageType: "user", prompt: "hi", systemPromptOptions }, ctx);
	return systemPromptOptions.sections;
}

test("a lesson dreamed on host A and confirmed on host B reaches both hosts' sessions", async () => {
	const root = tempRoot();
	const worker = writeFakeWorker(root);
	const repo = gitRepo(join(root, "repo"), "git@github.com:Felixoid/Demo.git");
	const memoryRoot = join(root, "shared", "pi-memory");
	mkdirSync(join(root, "shared"), { recursive: true });

	// Host A: two completed sessions, an empty memory root.
	const a = host(root, "host-a", worker, memoryRoot);
	for (const n of [1, 2]) {
		const file = writeSession(join(a.agentDir, "sessions", "--repo--", `s${n}.jsonl`), {
			id: `aaaa000${n}-0000-0000-0000-000000000000`,
			cwd: repo,
			timestamp: `2026-12-0${n}T10:00:00.000Z`,
			entries: [
				{ id: `a${n}000001`, role: "user", text: "could you say it simpler" },
				{ id: `a${n}000002`, role: "assistant", text: "Sure." },
			],
		});
		completed(file, n);
	}
	const hostA = await startSession(a, repo);
	hostA.session.respond.push(confirmYes);
	await hostA.pi.command("dream", "", hostA.session.ctx);
	await hostA.dream.settled();

	const review = fakeCtx({ cwd: repo, respond: [choose("Approve"), choose("Approve")] });
	await hostA.pi.command("dream-review", "", review.ctx);

	const core = readdirSync(join(memoryRoot, "notes", "core"));
	assert.equal(core.length, 1);
	assert.equal(readdirSync(join(memoryRoot, "notes", "project")).length, 1);
	assert.deepEqual(readdirSync(join(memoryRoot, "candidates", "host-a")), []);

	const nextA = await startSession(a, repo);
	const prompt = Object.values(await systemPromptSections(nextA.pi, nextA.session.ctx)).join("\n");
	assert.match(prompt, /Keep replies short and plain\./);
	assert.match(prompt, /The demo builds with make, never with npm\./);

	await nextA.pi.command("dream", "", nextA.session.ctx);
	assert.equal(nextA.session.dialogs.length, 0, "no confirmation when nothing is new");
	assert.ok(nextA.session.notifications.some((n) => /no new sessions/i.test(n.message)));

	// Host B: the memory root has synced; one completed session of its own.
	const b = host(root, "host-b", worker, memoryRoot);
	const b1 = writeSession(join(b.agentDir, "sessions", "--repo--", "b1.jsonl"), {
		id: "bbbb0001-0000-0000-0000-000000000000",
		cwd: repo,
		timestamp: "2026-12-02T09:00:00.000Z",
		entries: [
			{ id: "b1000001", role: "user", text: "shorter please" },
			{ id: "b1000002", role: "assistant", text: "Done." },
		],
	});
	completed(b1, 3);
	const hostB = await startSession(b, repo);
	hostB.session.respond.push(confirmYes);
	await hostB.pi.command("dream", "", hostB.session.ctx);
	await hostB.dream.settled();

	const reviewB = fakeCtx({ cwd: repo, respond: [choose("Approve")] });
	await hostB.pi.command("dream-review", "", reviewB.ctx);

	const note = readFileSync(join(memoryRoot, "notes", "core", core[0]!), "utf8");
	assert.match(note, /^\s+- host-a 2026-12-0\d aaaa000/m);
	assert.match(note, /^\s+- host-b 2026-12-02 bbbb0001/m);
	assert.match(note, /Keep replies short and plain\./);
	assert.ok(!existsSync(join(memoryRoot, "candidates", "host-b")) || readdirSync(join(memoryRoot, "candidates", "host-b")).length === 0);
});
