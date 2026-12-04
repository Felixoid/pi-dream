import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createDreamExtension } from "../src/extension.ts";
import { parseCandidate, sha256 } from "../src/format.ts";
import { confirmYes, fakeCtx, fakePi, tempRoot, type WorkerPlan, writePlanWorker, writeSession } from "./helpers.ts";

const NOW = () => new Date("2026-12-02T12:00:00Z");
const EVIDENCE = `evidence:\n  - "x 1999-01-01 {sid} {eid}: the user asked for a simpler approach"`;
const CORE_NOTE = "---\nkind: core\nstatus: active\n---\nStep back when patches pile up.\n";
const newCandidate = (body = CORE_NOTE) => `---\naction: new\n${EVIDENCE}\nrationale: A redirect flipped the approach.\n---\n${body}`;

function setup(options: { plan?: WorkerPlan; config?: Record<string, unknown>; sessions?: number } = {}) {
	const root = tempRoot();
	const agentDir = join(root, "agent");
	const memoryRoot = join(root, "memory");
	const planFile = join(root, "plan.json");
	writeFileSync(planFile, JSON.stringify(options.plan ?? {}));
	if (options.config) {
		mkdirSync(join(agentDir, "dreams"), { recursive: true });
		writeFileSync(join(agentDir, "dreams", "config.json"), JSON.stringify(options.config));
	}
	const sessions: string[] = [];
	for (let n = 1; n <= (options.sessions ?? 1); n++) {
		const file = writeSession(join(agentDir, "sessions", "--w--", `s${n}.jsonl`), {
			id: `5e550000-0000-0000-0000-00000000000${n}`,
			cwd: root,
			timestamp: `2026-12-0${n}T10:00:00.000Z`,
			entries: [
				{ id: `u${n}000001`, role: "user", text: "isn't this getting too complex for what it does" },
				{ id: `a${n}000002`, role: "assistant", text: "Yes, waiting until after the pipeline is destroyed removes the whole class of lock bugs." },
			],
		});
		const t = Date.now() / 1000 - 1000 + n;
		utimesSync(file, t, t);
		sessions.push(file);
	}
	const env = { PI_DREAM_MEMORY: memoryRoot, PI_DREAM_WORKER_COMMAND: `${process.execPath} ${writePlanWorker(root)}`, FAKE_PLAN: planFile };
	const dream = createDreamExtension({ agentDir, home: root, hostname: "mc-fel", env, now: NOW });
	const pi = fakePi();
	dream.extension(pi.api);
	const session = fakeCtx({ cwd: root, sessionFile: join(agentDir, "sessions", "--w--", "current.jsonl") });
	const run = async (args = "", answers = [confirmYes]) => {
		session.respond.push(...answers);
		await pi.command("dream", args, session.ctx);
		await dream.settled();
	};
	const candidates = () => {
		const dir = join(memoryRoot, "candidates", "mc-fel");
		return existsSync(dir) ? readdirSync(dir).sort() : [];
	};
	const messages = () => session.notifications.map((n) => n.message).join("\n---\n");
	const runDirs = () => {
		const dir = join(agentDir, "dreams", "runs");
		return existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : [];
	};
	const note = (path: string, text: string) => {
		mkdirSync(dirname(join(memoryRoot, path)), { recursive: true });
		writeFileSync(join(memoryRoot, path), text);
	};
	const start = () => pi.emit("session_start", { reason: "startup" }, session.ctx);
	return { root, agentDir, memoryRoot, sessions, session, run, candidates, messages, runDirs, note, start, dream, pi };
}

test("with no new sessions, /dream says so and starts no worker", async () => {
	const t = setup({ sessions: 0 });
	await t.start();
	await t.run("", []);
	assert.equal(t.session.dialogs.length, 0);
	assert.match(t.messages(), /no new sessions/i);
	assert.deepEqual(t.runDirs(), []);
	for (const dir of ["notes/core", "notes/situational", "notes/project", "candidates/mc-fel", "rejected"]) {
		assert.ok(existsSync(join(t.memoryRoot, dir)), dir);
	}
});

test("the preview shows the sessions, the model and the run folder; declining starts nothing", async () => {
	const t = setup({ sessions: 2, plan: { files: { "plain.md": newCandidate() } } });
	await t.start();
	await t.run("", [() => false]);
	const dialog = t.session.dialogs[0];
	assert.equal(dialog?.method, "confirm");
	const text = dialog && "message" in dialog ? `${dialog.title}\n${dialog.message}` : "";
	assert.match(text, /2 new sessions/);
	assert.match(text, /test\/model/);
	assert.match(text, /runs/);
	assert.deepEqual(t.candidates(), []);
	assert.deepEqual(t.runDirs(), []);
});

test("the worker runs isolated: no session, extensions, skills or context files, read-only tools plus write, a guard, and the chosen model", async () => {
	const t = setup({ plan: {} });
	await t.start();
	await t.run("--model anthropic/claude-x");
	const [runDir] = t.runDirs();
	const invocation = JSON.parse(readFileSync(join(runDir!, "fake-invocation.json"), "utf8")) as { argv: string[]; out: string };
	for (const flag of ["--no-session", "--no-extensions", "--no-skills", "--no-context-files"]) assert.ok(invocation.argv.includes(flag), flag);
	assert.equal(invocation.argv[invocation.argv.indexOf("--tools") + 1], "read,grep,find,ls,write");
	assert.match(invocation.argv[invocation.argv.indexOf("-e") + 1]!, /guard\.ts$/);
	assert.equal(invocation.argv[invocation.argv.indexOf("--model") + 1], "anthropic/claude-x");
	assert.equal(invocation.out, join(runDir!, "out"));
	for (const dir of ["transcripts", "notes", "candidates", "rejected"]) assert.ok(existsSync(join(runDir!, dir)), dir);
});

test("valid candidates are filed under candidates/<host>/<date>-<slug>.md, never overwriting, and the sessions are marked dreamed", async () => {
	const t = setup({ sessions: 2, plan: { files: { "plain-words.md": newCandidate() } } });
	await t.start();
	mkdirSync(join(t.memoryRoot, "candidates", "mc-fel"), { recursive: true });
	writeFileSync(join(t.memoryRoot, "candidates", "mc-fel", "2026-12-02-plain-words.md"), "someone else's file");
	await t.run();
	assert.deepEqual(t.candidates(), ["2026-12-02-plain-words-2.md", "2026-12-02-plain-words.md"]);
	assert.equal(readFileSync(join(t.memoryRoot, "candidates", "mc-fel", "2026-12-02-plain-words.md"), "utf8"), "someone else's file");
	const filed = parseCandidate(readFileSync(join(t.memoryRoot, "candidates", "mc-fel", "2026-12-02-plain-words-2.md"), "utf8"));
	assert.ok(filed.ok, filed.ok ? "" : filed.error);
	assert.equal(filed.candidate.target, "notes/core/plain-words.md");
	assert.equal(filed.candidate.created, "2026-12-02T12:00:00.000Z");
	assert.match(t.messages(), /filed 1 candidate/i);

	await t.run("", []);
	assert.match(t.messages(), /no new sessions/i);
});

test("the extension fills host, date, target hash and seen lines from what it knows", async () => {
	const support = `---\naction: support\ntarget: notes/core/old.md\ntarget_sha256: ${"0".repeat(64)}\n${EVIDENCE}\nrationale: Seen again.\n---\n`;
	const t = setup({ plan: { files: { "support.md": support, "fresh.md": newCandidate() } } });
	const oldNote = "---\nkind: core\nstatus: active\nseen:\n  - other 2026-11-01 abc\n---\nOld lesson.\n";
	t.note("notes/core/old.md", oldNote);
	await t.start();
	await t.run();
	const read = (name: string) => {
		const parsed = parseCandidate(readFileSync(join(t.memoryRoot, "candidates", "mc-fel", name), "utf8"));
		assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
		return parsed.candidate;
	};
	const supported = read("2026-12-02-support.md");
	assert.equal(supported.targetSha256, sha256(oldNote));
	assert.deepEqual(
		supported.evidence.map((e) => `${e.host} ${e.date} ${e.session}`),
		["mc-fel 2026-12-01 5e550000-0000-0000-0000-000000000001"],
	);
	const fresh = read("2026-12-02-fresh.md");
	assert.deepEqual(fresh.note?.seen, ["mc-fel 2026-12-01 5e550000-0000-0000-0000-000000000001"]);
	assert.equal(fresh.note?.updated, "2026-12-02");
});

test("candidates that cite unknown sessions or entries, copy 12 words verbatim, or hold a secret are dropped and reported", async () => {
	const files = {
		"good.md": newCandidate(),
		"ghost-session.md": newCandidate().replace("{sid}", "00000000-dead-beef-0000-000000000000"),
		"ghost-entry.md": newCandidate().replace("{eid}", "nope0000"),
		"verbatim.md": newCandidate("---\nkind: core\nstatus: active\n---\nWe agreed that waiting until after the pipeline is destroyed removes the whole class of lock bugs.\n"),
		"secret.md": newCandidate("---\nkind: core\nstatus: active\n---\nUse ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 for the API.\n"),
		"broken.md": "---\naction: revise\nrationale: r\n---\n",
	};
	const t = setup({ plan: { files } });
	await t.start();
	await t.run();
	assert.deepEqual(t.candidates(), ["2026-12-02-good.md"]);
	const report = t.messages();
	assert.match(report, /ghost-session\.md: .*unknown session/);
	assert.match(report, /ghost-entry\.md: .*unknown entry/);
	assert.match(report, /verbatim\.md: .*12 or more words/);
	assert.match(report, /secret\.md: .*secret/);
	assert.match(report, /broken\.md: .*target/);
});

test("support, revise, retire and merge must name notes that exist in the snapshot; new must not collide", async () => {
	const merge = (sources: string) =>
		`---\naction: merge\nsources: [${sources}]\n${EVIDENCE}\nrationale: Overlap.\n---\n${CORE_NOTE}`;
	const files = {
		"support-missing.md": `---\naction: support\ntarget: notes/core/missing.md\n${EVIDENCE}\nrationale: r\n---\n`,
		"merge-missing.md": merge("notes/core/a.md, notes/core/missing.md"),
		"merge-ok.md": merge("notes/core/a.md, notes/core/b.md"),
		"a.md": newCandidate(),
	};
	const t = setup({ plan: { files } });
	t.note("notes/core/a.md", "---\nkind: core\nseen:\n  - h1 2026-10-01 s1\n---\nA.\n");
	t.note("notes/core/b.md", "---\nkind: core\nseen:\n  - h2 2026-10-02 s2\n---\nB.\n");
	await t.start();
	await t.run();
	assert.deepEqual(t.candidates(), ["2026-12-02-merge-ok.md"]);
	assert.match(t.messages(), /support-missing\.md: .*notes\/core\/missing\.md/);
	assert.match(t.messages(), /merge-missing\.md: .*notes\/core\/missing\.md/);
	assert.match(t.messages(), /a\.md: .*already exists/);
	const merged = parseCandidate(readFileSync(join(t.memoryRoot, "candidates", "mc-fel", "2026-12-02-merge-ok.md"), "utf8"));
	assert.ok(merged.ok);
	assert.ok(merged.candidate.sources?.every((s) => s.sha256?.length === 64));
	assert.deepEqual(merged.candidate.note?.seen, ["h1 2026-10-01 s1", "h2 2026-10-02 s2", "mc-fel 2026-12-01 5e550000-0000-0000-0000-000000000001"]);
});

test("a worker that exits non-zero files nothing, leaves the sessions undreamed, and shows its log path", async () => {
	const t = setup({ plan: { files: { "good.md": newCandidate() }, exitCode: 3 } });
	await t.start();
	await t.run();
	assert.deepEqual(t.candidates(), []);
	const [runDir] = t.runDirs();
	assert.match(t.messages(), new RegExp(`${join(runDir!, "worker.log").replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`));
	assert.match(readFileSync(join(runDir!, "worker.log"), "utf8"), /fake worker done/);
	t.session.dialogs.length = 0;
	await t.run("", [() => false]);
	assert.equal(t.session.dialogs.length, 1, "the same session is offered again");
});

test("/dream cancel stops a running worker with SIGTERM and leaves the sessions undreamed", async () => {
	const t = setup({ plan: { files: { "good.md": newCandidate() }, sleepMs: 30_000 } });
	await t.start();
	t.session.respond.push(confirmYes);
	await t.pi.command("dream", "", t.session.ctx);
	await new Promise((r) => setTimeout(r, 300));
	await t.pi.command("dream", "cancel", t.session.ctx);
	await t.dream.settled();
	assert.deepEqual(t.candidates(), []);
	assert.match(t.messages(), /cancel/i);
	t.session.dialogs.length = 0;
	await t.run("", [() => false]);
	assert.equal(t.session.dialogs.length, 1, "the same session is offered again");
});

test("session shutdown stops a running worker", async () => {
	const t = setup({ plan: { sleepMs: 30_000 } });
	await t.start();
	t.session.respond.push(confirmYes);
	await t.pi.command("dream", "", t.session.ctx);
	await new Promise((r) => setTimeout(r, 300));
	const started = Date.now();
	await t.pi.emit("session_shutdown", { reason: "quit" }, t.session.ctx);
	await t.dream.settled();
	assert.ok(Date.now() - started < 10_000);
	assert.deepEqual(t.candidates(), []);
});

test("one dream takes at most maxSessionsPerDream sessions and maxDreamBytes of transcripts, newest first", async () => {
	const t = setup({ sessions: 3, config: { maxSessionsPerDream: 2 }, plan: {} });
	await t.start();
	await t.run();
	const dialog = t.session.dialogs[0];
	assert.match(dialog && "message" in dialog ? dialog.message : "", /2 new sessions.*1 more wait/s);
	const [runDir] = t.runDirs();
	assert.deepEqual(readdirSync(join(runDir!, "transcripts")).sort(), [
		"5e550000-0000-0000-0000-000000000002.md",
		"5e550000-0000-0000-0000-000000000003.md",
	]);

	const small = setup({ sessions: 3, config: { maxDreamBytes: 300 }, plan: {} });
	await small.start();
	await small.run();
	const [smallRun] = small.runDirs();
	assert.deepEqual(readdirSync(join(smallRun!, "transcripts")), ["5e550000-0000-0000-0000-000000000003.md"], "the newest one always fits");
});

test("fix H: a dream that cannot be prepared says why instead of failing silently", async () => {
	const t = setup();
	const agentDreams = join(t.agentDir, "dreams");
	const pi = fakePi();
	createDreamExtension({ agentDir: t.agentDir, home: t.root, hostname: "mc-fel", env: { PI_DREAM_MEMORY: agentDreams }, now: NOW }).extension(pi.api);
	const session = fakeCtx({ cwd: t.root });
	await pi.command("dream", "", session.ctx);
	assert.match(session.notifications.map((n) => n.message).join("\n"), /could not prepare the dream: .*memory root/);
});

test("subagent child sessions are not dreamed", async () => {
	const t = setup({ sessions: 1 });
	writeFileSync(join(t.agentDir, "sessions", "--w--", "child.jsonl"), `{"type":"session","id":"c","timestamp":"2026-12-02T10:00:00.000Z","cwd":"/"}\n{"type":"session_info","id":"i","parentId":null,"name":"agent_team r9/x"}\n{"type":"message","id":"m","parentId":"i","message":{"role":"user","content":"x"}}\n`);
	await t.start();
	await t.run("", [() => false]);
	const dialog = t.session.dialogs[0];
	assert.match(dialog && "message" in dialog ? dialog.message : "", /^1 new session /);
});
