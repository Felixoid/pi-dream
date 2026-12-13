import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readCoverage } from "../../src/dream/coverage.ts";
import { batchEntries } from "../../src/dream/run-folder.ts";
import { createDreamExtension } from "../../src/extension.ts";
import { parseCandidate } from "../../src/core/candidate.ts";
import { sha256 } from "../../src/core/files.ts";
import { assertGolden, sections } from "../golden.ts";
import { confirmYes, fakeCtx, fakePi, gitRepo, tempRoot, type WorkerPlan, writePlanWorker, writeSession } from "../helpers.ts";

const NOW = () => new Date("2026-12-02T12:00:00Z");
/** Dates a session file a day before NOW, so it counts as idle; `n` keeps files apart in age. */
const idleSince = (file: string, n: number) => {
	const t = NOW().getTime() / 1000 - 86_400 + n;
	utimesSync(file, t, t);
};
const EVIDENCE = `evidence:\n  - "x 1999-01-01 {sid} {eid}: the user asked for a simpler approach"`;
const CORE_NOTE = "---\nkind: core\nstatus: active\n---\nStep back when patches pile up.\n";
const newCandidate = (body = CORE_NOTE) => `---\naction: new\n${EVIDENCE}\nrationale: A redirect flipped the approach.\n---\n${body}`;

function setup(options: { plan?: WorkerPlan; config?: Record<string, unknown>; sessions?: number; remote?: string } = {}) {
	const root = tempRoot();
	const sessionCwd = options.remote ? gitRepo(join(root, "repo"), options.remote) : root;
	const agentDir = join(root, "agent");
	const memoryRoot = join(root, "memory");
	const planFile = join(root, "plan.json");
	writeFileSync(planFile, JSON.stringify(options.plan ?? {}));
	if (options.config) {
		mkdirSync(join(agentDir, "dreams"), { recursive: true });
		writeFileSync(join(agentDir, "dreams", "settings.json"), JSON.stringify(options.config));
	}
	const sessions: string[] = [];
	for (let n = 1; n <= (options.sessions ?? 1); n++) {
		const file = writeSession(join(agentDir, "sessions", "--w--", `s${n}.jsonl`), {
			id: `5e550000-0000-0000-0000-00000000000${n}`,
			cwd: sessionCwd,
			timestamp: `2026-12-0${n}T10:00:00.000Z`,
			entries: [
				{ id: `u${n}000001`, role: "user", text: "isn't this getting too complex for what it does" },
				{ id: `a${n}000002`, role: "assistant", text: "Yes, waiting until after the pipeline is destroyed removes the whole class of lock bugs." },
			],
		});
		idleSince(file, n);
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
	return { root, agentDir, memoryRoot, planFile, sessions, session, run, candidates, messages, runDirs, note, start, dream, pi };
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
	const invocation = JSON.parse(readFileSync(join(runDir!, "fake-invocation.json"), "utf8")) as { argv: string[]; out: string; runDir: string[] };
	for (const flag of ["--no-session", "--no-extensions", "--no-skills", "--no-context-files"]) assert.ok(invocation.argv.includes(flag), flag);
	assert.equal(invocation.argv[invocation.argv.indexOf("--tools") + 1], "read,grep,find,ls,write");
	assert.match(invocation.argv[invocation.argv.indexOf("-e") + 1]!, /guard\.ts$/);
	assert.equal(invocation.argv[invocation.argv.indexOf("--model") + 1], "anthropic/claude-x");
	assert.equal(invocation.out, join(runDir!, "out"));
	for (const dir of ["transcripts", "notes", "candidates", "rejected"]) {
		assert.ok(invocation.runDir.includes(dir), `${dir} while the worker ran`);
		assert.ok(!existsSync(join(runDir!, dir)), `${dir} removed once the run ended`);
	}
	for (const kept of ["run.json", "prompt.md", "worker.log", "out"]) assert.ok(existsSync(join(runDir!, kept)), kept);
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
	assert.deepEqual(t.candidates(), ["2026-12-02-fresh.md"], "a support is applied, not filed");
	const updated = readFileSync(join(t.memoryRoot, "notes", "core", "old.md"), "utf8");
	assert.match(updated, /seen:\n {2}- other 2026-11-01 abc\n {2}- mc-fel 2026-12-01 5e550000-0000-0000-0000-000000000001\n/);
	assert.match(updated, /updated: 2026-12-02/);
	assert.match(updated, /Old lesson\./);
	assert.match(t.messages(), /Seen again, updated without review: notes\/core\/old\.md\./);
	const fresh = read("2026-12-02-fresh.md");
	assert.deepEqual(fresh.note?.seen, ["mc-fel 2026-12-01 5e550000-0000-0000-0000-000000000001"]);
	assert.equal(fresh.note?.updated, "2026-12-02");
});

test("a support whose note changed while the dream ran is filed for review instead", async () => {
	const support = `---\naction: support\ntarget: notes/core/old.md\n${EVIDENCE}\nrationale: Seen again.\n---\n`;
	const t = setup({ plan: { digest: { sleepMs: 400 }, files: { "support.md": support } } });
	const oldNote = "---\nkind: core\nstatus: active\n---\nOld lesson.\n";
	t.note("notes/core/old.md", oldNote);
	await t.start();
	t.session.respond.push(confirmYes);
	await t.pi.command("dream", "", t.session.ctx);
	await new Promise((r) => setTimeout(r, 150));
	const edited = "---\nkind: core\nstatus: active\n---\nOld lesson, edited on another host.\n";
	t.note("notes/core/old.md", edited);
	await t.dream.settled();
	assert.deepEqual(t.candidates(), ["2026-12-02-support.md"]);
	const parsed = parseCandidate(readFileSync(join(t.memoryRoot, "candidates", "mc-fel", "2026-12-02-support.md"), "utf8"));
	assert.ok(parsed.ok);
	assert.equal(parsed.candidate.targetSha256, sha256(oldNote));
	assert.equal(readFileSync(join(t.memoryRoot, "notes", "core", "old.md"), "utf8"), edited);
	assert.doesNotMatch(t.messages(), /Seen again/);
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

test("a new project note must name only projects of dreamed sessions", async () => {
	const projectNote = (projects: string) => newCandidate(`---\nkind: project\nproject: [${projects}]\nwhen: building\n---\nBuild with make.\n`);
	const files = { "known.md": projectNote("github.com/a/b"), "unknown.md": projectNote("github.com/a/b, github.com/x/y") };
	const t = setup({ plan: { files }, remote: "https://github.com/a/b" });
	await t.start();
	await t.run();
	assert.deepEqual(t.candidates(), ["2026-12-02-known.md"]);
	assert.match(t.messages(), /unknown\.md: .*github\.com\/x\/y is not the project of any dreamed session/);
	const filed = parseCandidate(readFileSync(join(t.memoryRoot, "candidates", "mc-fel", "2026-12-02-known.md"), "utf8"));
	assert.ok(filed.ok);
	assert.equal(filed.candidate.target, "notes/project/known.md");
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
	const seen = (dir: string) => (JSON.parse(readFileSync(join(dir, "fake-invocation.json"), "utf8")) as { transcripts: string[] }).transcripts;
	assert.deepEqual(seen(runDir!), [
		"5e550000-0000-0000-0000-000000000002.md",
		"5e550000-0000-0000-0000-000000000003.md",
	]);

	const small = setup({ sessions: 3, config: { maxDreamBytes: 300 }, plan: {} });
	await small.start();
	await small.run();
	const [smallRun] = small.runDirs();
	assert.deepEqual(seen(smallRun!), ["5e550000-0000-0000-0000-000000000003.md"], "the newest one always fits");
});

test("fix H: a dream that cannot be prepared says why instead of failing silently", async () => {
	const t = setup();
	const agentDreams = join(t.agentDir, "dreams");
	const pi = fakePi();
	const env = { PI_DREAM_MEMORY: agentDreams, PI_DREAM_WORKER_COMMAND: `${process.execPath} ${writePlanWorker(t.root)}` };
	createDreamExtension({ agentDir: t.agentDir, home: t.root, hostname: "mc-fel", env, now: NOW }).extension(pi.api);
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

test("hardening: a worker running past workerTimeoutMinutes is stopped and nothing is filed", async () => {
	const t = setup({ plan: { files: { "good.md": newCandidate() }, sleepMs: 30_000 }, config: { workerTimeoutMinutes: 1 } });
	await t.start();
	const realSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = ((fn: () => void, ms?: number) => realSetTimeout(fn, ms === 60_000 ? 200 : ms)) as typeof setTimeout;
	try {
		await t.run();
	} finally {
		globalThis.setTimeout = realSetTimeout;
	}
	assert.deepEqual(t.candidates(), []);
	assert.match(t.messages(), /ran longer than 1 minutes and was stopped/);
	const [runDir] = t.runDirs();
	assert.equal(JSON.parse(readFileSync(join(runDir!, "run.json"), "utf8")).status, "timeout");
});

test("hardening: at most maxCandidatesPerDream candidates are filed; the rest are dropped with a reason", async () => {
	const files = Object.fromEntries(["a", "b", "c"].map((n) => [`${n}.md`, newCandidate()]));
	const t = setup({ plan: { files }, config: { maxCandidatesPerDream: 2 } });
	await t.start();
	await t.run();
	assert.deepEqual(t.candidates(), ["2026-12-02-a.md", "2026-12-02-b.md"]);
	assert.match(t.messages(), /c\.md: over the limit of 2 candidates per dream/);
	const events = readFileSync(join(t.memoryRoot, "outcomes", "mc-fel.jsonl"), "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as unknown);
	assert.deepEqual(events, [{ date: "2026-12-02", source: "filing", outcome: "dropped", kind: "core", action: "new", subject: "c", reason: "over the limit of 2 candidates per dream" }]);
});

test("hardening: a finished run keeps only its record, and old runs beyond keepRuns are deleted", async () => {
	const t = setup({ sessions: 3, config: { keepRuns: 2, maxSessionsPerDream: 1 }, plan: {} });
	await t.start();
	const runs = join(t.agentDir, "dreams", "runs");
	mkdirSync(join(runs, "20000101-000000-aaaaaa"), { recursive: true });
	mkdirSync(join(runs, "20000102-000000-bbbbbb"), { recursive: true });
	await t.run();
	const names = readdirSync(runs).sort();
	assert.equal(names.length, 2);
	assert.equal(names[0], "20000102-000000-bbbbbb");
	assert.deepEqual(readdirSync(join(runs, names[1]!)).sort(), ["digest-1.log", "digest-1.md", "fake-digests.jsonl", "fake-invocation.json", "out", "prompt.md", "run.json", "tooling.md", "worker.log"]);
});

test("hardening: the snapshot copies only regular .md notes and skips symlinks", async () => {
	const t = setup({ plan: {} });
	t.note("notes/core/real.md", "---\nkind: core\n---\nReal.\n");
	t.note("notes/core/skip.txt", "not a note");
	mkdirSync(join(t.memoryRoot, "notes", "situational"), { recursive: true });
	mkdirSync(join(t.root, "elsewhere"), { recursive: true });
	writeFileSync(join(t.root, "elsewhere", "big.md"), "outside");
	symlinkSync(join(t.root, "elsewhere"), join(t.memoryRoot, "notes", "situational", "loop"));
	symlinkSync(join(t.root, "elsewhere", "big.md"), join(t.memoryRoot, "notes", "core", "link.md"));
	const worker = join(t.root, "list-worker.mjs");
	writeFileSync(worker, `import { readdirSync, writeFileSync } from "node:fs";\nimport { join } from "node:path";\nif (process.argv.includes("--list-models")) { console.log("test model"); process.exit(0); }\nconst run = process.env.PI_DREAM_RUN;\nwriteFileSync(join(run, "seen.json"), JSON.stringify({ core: readdirSync(join(run, "notes/core")).sort(), situational: readdirSync(join(run, "notes/situational")).sort() }));\n`);
	const pi = fakePi();
	const dream = createDreamExtension({ agentDir: t.agentDir, home: t.root, hostname: "mc-fel", env: { PI_DREAM_MEMORY: t.memoryRoot, PI_DREAM_WORKER_COMMAND: `${process.execPath} ${worker}` }, now: NOW });
	dream.extension(pi.api);
	const session = fakeCtx({ cwd: t.root, respond: [confirmYes] });
	await pi.command("dream", "", session.ctx);
	await dream.settled();
	const [runDir] = t.runDirs();
	assert.deepEqual(JSON.parse(readFileSync(join(runDir!, "seen.json"), "utf8")), { core: ["real.md"], situational: [] });
});

test("hardening: a second pi process on the same host cannot start a dream while one runs", async () => {
	const t = setup({ plan: {} });
	await t.start();
	mkdirSync(join(t.agentDir, "dreams"), { recursive: true });
	writeFileSync(join(t.agentDir, "dreams", "dream.lock"), `${process.ppid}\n`);
	await t.run("", []);
	assert.match(t.messages(), new RegExp(`another pi process \\(pid ${process.ppid}\\) is dreaming`));
	assert.equal(t.session.dialogs.length, 0);
	writeFileSync(join(t.agentDir, "dreams", "dream.lock"), "999999999\n");
	await t.run("", [() => false]);
	assert.equal(t.session.dialogs.length, 1, "a lock left by a dead process is taken over");
	assert.ok(!existsSync(join(t.agentDir, "dreams", "dream.lock")), "the lock is released after a declined dream");
});

test("hardening: the preview lists each session with its date, project or cwd, and size", async () => {
	const t = setup({ sessions: 2, plan: {} });
	await t.start();
	await t.run("", [() => false]);
	const dialog = t.session.dialogs[0];
	const message = dialog && "message" in dialog ? dialog.message : "";
	assert.match(message, new RegExp(`^- 2026-12-02 ${t.root.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} \\(\\d+ KB\\)$`, "m"));
	assert.match(message, /^- 2026-12-01 /m);
});

test("model and thinking: a flag beats settings.json, which beats the session; the preview names the source", async () => {
	const t = setup({ plan: {}, config: { model: "config/model", thinking: "low" } });
	await t.start();
	await t.run();
	const argv = () => {
		const [runDir] = t.runDirs();
		return (JSON.parse(readFileSync(join(runDir!, "fake-invocation.json"), "utf8")) as { argv: string[] }).argv;
	};
	let args = argv();
	assert.equal(args[args.indexOf("--model") + 1], "config/model");
	assert.equal(args[args.indexOf("--thinking") + 1], "low");
	const first = t.session.dialogs[0];
	assert.match(first && "message" in first ? first.message : "", /Model: config\/model \(config\)\nThinking: low \(config\)/);

	rmSync(join(t.agentDir, "dreams", "runs"), { recursive: true, force: true });
	writeFileSync(join(t.sessions[0]!), `${readFileSync(t.sessions[0]!, "utf8")}\n`);
	idleSince(t.sessions[0]!, 10);
	await t.run("--model flag/model --thinking xhigh");
	args = argv();
	assert.equal(args[args.indexOf("--model") + 1], "flag/model");
	assert.equal(args[args.indexOf("--thinking") + 1], "xhigh");
});

test("without a flag or config, the worker gets the session model and no thinking flag", async () => {
	const t = setup({ plan: {} });
	await t.start();
	await t.run();
	const [runDir] = t.runDirs();
	const { argv } = JSON.parse(readFileSync(join(runDir!, "fake-invocation.json"), "utf8")) as { argv: string[] };
	assert.equal(argv[argv.indexOf("--model") + 1], "test/model");
	assert.ok(!argv.includes("--thinking"));
	const dialog = t.session.dialogs[0];
	assert.match(dialog && "message" in dialog ? dialog.message : "", /Model: test\/model \(session\)\nThinking: pi's default \(default\)/);
});

test("an unknown --thinking level is refused before anything runs", async () => {
	const t = setup({ plan: {} });
	await t.start();
	await t.run("--thinking max", []);
	assert.match(t.messages(), /--thinking max is not a thinking level/);
	assert.deepEqual(t.runDirs(), []);
});

test("an argument /dream does not know is refused before anything runs, so a typo never starts a dream", async () => {
	const cases = [
		["ideas", "ideas"],
		["--keep-digest", "--keep-digest"],
		["--model a/b extra", "extra"],
		["--model", "--model"],
		["config now", "now"],
		["tidy --keep-digests", "--keep-digests"],
		["tidy now", "now"],
	];
	for (const [args, unknown] of cases) {
		const t = setup({ plan: {} });
		await t.start();
		await t.run(args, []);
		assert.ok(t.messages().includes(`/dream does not understand "${unknown}"; it takes --model provider/model, --thinking level, --keep-digests, tidy, cancel, config or settings.`), args);
		assert.deepEqual(t.session.dialogs, [], args);
		assert.deepEqual(t.runDirs(), [], args);
	}
});

test("the /dream command suggests its arguments, including the session's models", async () => {
	const t = setup({ plan: {} });
	await t.start();
	const command = t.pi.commands.get("dream") as unknown as { getArgumentCompletions: (p: string) => Promise<Array<{ value: string; description?: string }> | null> };
	const items = await command.getArgumentCompletions("--model ");
	assert.deepEqual(items?.map((c) => c.value), ["--model test/model ", "--model anthropic/claude-x "]);
	assert.ok(items?.every((c) => !c.description?.includes("not available")));
});

test("workerExtensions are loaded into the worker, before the guard", async () => {
	const t = setup({ plan: {}, config: { workerExtensions: ["~/ext/provider.js", "/abs/other.ts"] } });
	await t.start();
	await t.run();
	const [runDir] = t.runDirs();
	const { argv } = JSON.parse(readFileSync(join(runDir!, "fake-invocation.json"), "utf8")) as { argv: string[] };
	const e = argv.flatMap((a, i) => (a === "-e" ? [argv[i + 1]!] : []));
	assert.deepEqual(e.slice(0, 2), [join(t.root, "ext", "provider.js"), "/abs/other.ts"]);
	assert.match(e[2]!, /guard\.ts$/);
});

test("a model the worker cannot load stops /dream before any run folder is made", async () => {
	const t = setup({ plan: {}, config: { model: "clickhouse/gpt-x" } });
	await t.start();
	await t.run("", []);
	assert.equal(t.session.dialogs.length, 0);
	assert.deepEqual(t.runDirs(), []);
	assert.match(t.messages(), /model clickhouse\/gpt-x \(config\) is not available to the worker; add the extension that provides it to workerExtensions/);
});

const digestRuns = (runDir: string) =>
	readFileSync(join(runDir, "fake-digests.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { argv: string[]; sessions: string[] });

test("digests: transcripts are split into batches of digestBatchBytes, each read by its own worker before the synthesis", async () => {
	const t = setup({ plan: { files: { "a.md": newCandidate() } }, sessions: 3, config: { digestBatchBytes: 1, digestConcurrency: 2 } });
	await t.start();
	await t.run();
	const [runDir] = t.runDirs();
	const batches = digestRuns(runDir!);
	assert.equal(batches.length, 3);
	assert.deepEqual(batches.map((b) => b.sessions.length), [1, 1, 1]);
	assert.deepEqual(new Set(batches.flatMap((b) => b.sessions)).size, 3);
	for (const b of batches) assert.match(b.argv.join(" "), /--append-system-prompt \S+digest-\d\.md/);
	const { argv } = JSON.parse(readFileSync(join(runDir!, "fake-invocation.json"), "utf8")) as { argv: string[] };
	assert.match(argv.join(" "), /--append-system-prompt \S+prompt\.md/);
	const manifest = JSON.parse(readFileSync(join(runDir!, "run.json"), "utf8")) as { digested: string[]; status: string };
	assert.equal(manifest.status, "finished");
	assert.equal(manifest.digested.length, 3);
	assert.equal(t.candidates().length, 1);
	assert.match(t.messages(), /Digested 3 of 3 sessions\./);
	assert.ok(!existsSync(join(runDir!, "digests")), "digests are scrubbed with the transcripts");
});

test("--keep-digests keeps the digests in the finished run folder; the transcripts still go", async () => {
	const t = setup({ plan: {}, sessions: 2 });
	await t.start();
	await t.run("--keep-digests");
	const dialog = t.session.dialogs[0];
	assert.equal(dialog?.method, "confirm");
	assert.match(dialog.method === "confirm" ? dialog.message : "", /digests are kept in the run folder/);
	const [runDir] = t.runDirs();
	assert.deepEqual(readdirSync(join(runDir!, "digests")).sort(), ["5e550000-0000-0000-0000-000000000001.md", "5e550000-0000-0000-0000-000000000002.md"]);
	for (const gone of ["transcripts", "notes", "candidates", "rejected"]) assert.ok(!existsSync(join(runDir!, gone)), gone);
});

test("digests: a session without a digest stays new for the next dream", async () => {
	const skipped = "5e550000-0000-0000-0000-000000000002";
	const t = setup({ plan: { digest: { skip: [skipped] } }, sessions: 2 });
	await t.start();
	await t.run();
	assert.match(t.messages(), /Digested 1 of 2 sessions; the other 1 stay new for the next dream\./);
	rmSync(join(t.agentDir, "dreams", "runs"), { recursive: true, force: true });
	writeFileSync(t.planFile, JSON.stringify({}));
	await t.run();
	const [runDir] = t.runDirs();
	assert.deepEqual(digestRuns(runDir!).flatMap((b) => b.sessions), [skipped]);
});

test("digests: when no digest is written the dream fails and every session stays new", async () => {
	const t = setup({ plan: { digest: { exitCode: 3 } }, sessions: 2 });
	await t.start();
	await t.run();
	const [runDir] = t.runDirs();
	assert.equal(existsSync(join(runDir!, "fake-invocation.json")), false, "no synthesis without digests");
	assert.equal((JSON.parse(readFileSync(join(runDir!, "run.json"), "utf8")) as { status: string }).status, "failed");
	assert.match(t.messages(), /the dream worker exited with code 3; nothing filed/);
	assert.ok(t.messages().includes(join(runDir!, "digest-1.log")));
	rmSync(join(t.agentDir, "dreams", "runs"), { recursive: true, force: true });
	writeFileSync(t.planFile, JSON.stringify({}));
	await t.run();
	assert.match(t.messages(), /Digested 2 of 2 sessions\./);
});

test("digests: /dream cancel stops the digest workers and files nothing", async () => {
	const t = setup({ plan: { digest: { sleepMs: 5000 }, files: { "a.md": newCandidate() } } });
	await t.start();
	t.session.respond.push(confirmYes);
	await t.pi.command("dream", "", t.session.ctx);
	await new Promise((r) => setTimeout(r, 300));
	await t.pi.command("dream", "cancel", t.session.ctx);
	await t.dream.settled();
	assert.match(t.messages(), /dream cancelled; nothing filed/);
	assert.deepEqual(t.candidates(), []);
	const [runDir] = t.runDirs();
	assert.equal(existsSync(join(runDir!, "fake-invocation.json")), false);
});

test("the user's AGENTS.md is given to the worker as context and scrubbed afterwards", async () => {
	const t = setup({ plan: {} });
	writeFileSync(join(t.agentDir, "AGENTS.md"), "# Rules\nBe brief.\n");
	await t.start();
	await t.run();
	const [runDir] = t.runDirs();
	const { runDir: listed } = JSON.parse(readFileSync(join(runDir!, "fake-invocation.json"), "utf8")) as { runDir: string[] };
	assert.ok(listed.includes("context"));
	assert.match(readFileSync(join(runDir!, "prompt.md"), "utf8"), /context\/AGENTS\.md: the user's standing rules/);
	assert.ok(!existsSync(join(runDir!, "context")));
});

test("coverage: the guard's read log is summed per transcript, overlaps counted once", async () => {
	const root = tempRoot();
	const dir = join(root, "run");
	mkdirSync(join(dir, "transcripts"), { recursive: true });
	const entry = (id: string, lines: number) => ({ session: {} as never, transcript: { sessionId: id, date: "", text: Array.from({ length: lines }, (_, n) => `line ${n}`).join("\n") } as never });
	const plan = { id: "r", dir, outDir: "", digestDir: "", entries: [entry("a", 100), entry("b", 100), entry("c", 100)], batches: [], waiting: 0, bytes: 0 };
	assert.equal(await readCoverage(plan), undefined, "no log, no claim");
	const path = (id: string) => join(realpathSync(dir), "transcripts", `${id}.md`);
	const log = [
		{ path: path("a"), start: 1, lines: 60 },
		{ path: path("a"), start: 41, lines: 60 },
		{ path: path("b"), start: 1, lines: 30 },
		{ path: path("b"), start: 1, lines: 30 },
		{ path: join(dir, "notes", "x.md"), start: 1, lines: 500 },
	];
	writeFileSync(join(dir, "coverage.jsonl"), `${log.map((l) => JSON.stringify(l)).join("\n")}\n{torn`);
	assert.deepEqual(await readCoverage(plan), { full: 1, opened: 2, total: 3, lines: 130 / 300 });
});

test("batches keep order, close before the limit, and give an oversized transcript its own batch", () => {
	assert.deepEqual(batchEntries([3, 3, 3, 10, 1, 1], (n) => n, 6), [[3, 3], [3], [10], [1, 1]]);
	assert.deepEqual(batchEntries([], (n: number) => n, 6), []);
});

test("tooling ideas: the worker gets the tooling inventory and ideas/, an idea it writes is filed, and the inventory stays after the run", async () => {
	const idea = `---\naction: idea\ntarget: skill\nname: writing-tests\nchange: revise\nupstream: "false"\n${EVIDENCE}\nrationale: The same test setup was rebuilt by hand.\n---\n## Problem\nSetup is rebuilt every time.\n## Change\nAdd a fixture section.\n## Check\nNo hand-built setup in later sessions.\n`;
	const t = setup({ plan: { files: { "fixture-section.md": idea } } });
	t.note("ideas/old.md", "---\nstatus: done\ntarget: skill\nname: x\nchange: new\nupstream: \"false\"\n---\nDone already.\n");
	Object.assign(t.pi.api, {
		getCommands: () => [{ name: "skill:writing-tests", description: "Use when writing tests", source: "skill", sourceInfo: { path: join(t.root, "skills", "writing-tests", "SKILL.md"), scope: "user", origin: "top-level" } }],
	});
	await t.start();
	await t.run();
	const [runDir] = t.runDirs();
	const invocation = JSON.parse(readFileSync(join(runDir!, "fake-invocation.json"), "utf8")) as { runDir: string[]; context: Record<string, string> };
	assert.match(invocation.context["tooling.md"] ?? "", /- writing-tests: Use when writing tests \(~\/skills\/writing-tests\/SKILL\.md; yours\)/);
	assert.ok(invocation.runDir.includes("ideas"));
	assert.match(readFileSync(join(runDir!, "prompt.md"), "utf8"), /context\/tooling\.md: the user's skills, prompt templates and extensions/);
	assert.deepEqual(t.candidates(), ["2026-12-02-fixture-section.md"]);
	const parsed = parseCandidate(readFileSync(join(t.memoryRoot, "candidates", "mc-fel", "2026-12-02-fixture-section.md"), "utf8"));
	assert.ok(parsed.ok);
	assert.equal(parsed.candidate.idea?.name, "writing-tests");
	assert.ok(!existsSync(join(runDir!, "ideas")), "the ideas copy is scrubbed");
	assert.ok(!existsSync(join(runDir!, "context")), "the context is scrubbed");
	assert.equal(readFileSync(join(runDir!, "tooling.md"), "utf8"), invocation.context["tooling.md"]);
});

test("outcomes: the worker gets a summary of past outcomes; filing and its reply add new ones", async () => {
	const support = `---\naction: support\ntarget: notes/core/old.md\n${EVIDENCE}\nrationale: Seen again.\n---\n`;
	const files = { "support.md": support, "ghost.md": newCandidate().replace("{sid}", "00000000-dead-beef-0000-000000000000") };
	const reply = "Wrote 1 note.\n\nskipped Bash quoting: one cheap mistake.\n";
	const t = setup({ plan: { files, reply } });
	t.note("notes/core/old.md", "---\nkind: core\nstatus: active\n---\nOld lesson.\n");
	t.note("outcomes/other.jsonl", `${JSON.stringify({ date: "2026-12-01", source: "review", outcome: "rejected", kind: "situational", action: "new", subject: "x", reason: "too niche" })}\n`);
	await t.start();
	await t.run();
	const [runDir] = t.runDirs();
	const invocation = JSON.parse(readFileSync(join(runDir!, "fake-invocation.json"), "utf8")) as { context: Record<string, string> };
	assert.match(invocation.context["outcomes.md"] ?? "", /## Review\n\n- situational\n {2}- 1 rejected: too niche\n/);
	assert.match(readFileSync(join(runDir!, "prompt.md"), "utf8"), /context\/outcomes\.md: how past proposals fared/);
	const events = readFileSync(join(t.memoryRoot, "outcomes", "mc-fel.jsonl"), "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as unknown);
	assert.deepEqual(events, [
		{ date: "2026-12-02", source: "filing", outcome: "dropped", kind: "core", action: "new", subject: "ghost", reason: "evidence cites unknown session 00000000-dead-beef-0000-000000000000" },
		{ date: "2026-12-02", source: "filing", outcome: "seen-again", kind: "core", action: "support", subject: "notes/core/old.md" },
		{ date: "2026-12-02", source: "run", outcome: "skipped", kind: "friction", subject: "Bash quoting", reason: "one cheap mistake." },
	]);
});

test("without any outcomes the worker gets no outcomes summary", async () => {
	const t = setup({ plan: {} });
	await t.start();
	await t.run();
	const [runDir] = t.runDirs();
	const invocation = JSON.parse(readFileSync(join(runDir!, "fake-invocation.json"), "utf8")) as { context: Record<string, string> };
	assert.equal(invocation.context["outcomes.md"], undefined);
	assert.doesNotMatch(readFileSync(join(runDir!, "prompt.md"), "utf8"), /outcomes\.md/);
});

test("idle: a session changed within minIdleMinutes waits, and the preview says so", async () => {
	const t = setup({ plan: {}, sessions: 2, config: { minIdleMinutes: 30 } });
	const recent = NOW().getTime() / 1000 - 10 * 60;
	utimesSync(t.sessions[1]!, recent, recent);
	await t.start();
	await t.run();
	const dialog = t.session.dialogs[0];
	assert.equal(dialog?.method, "confirm");
	assert.match(dialog.method === "confirm" ? dialog.message : "", /1 new session .*; 1 active session \(changed in the last 30 minutes\) wait until idle/);
	const [runDir] = t.runDirs();
	assert.deepEqual(digestRuns(runDir!).flatMap((b) => b.sessions), ["5e550000-0000-0000-0000-000000000001"]);
	rmSync(join(t.agentDir, "dreams", "runs"), { recursive: true, force: true });
	await t.run("", []);
	assert.equal(t.session.dialogs.length, 1, "no second confirmation while the only new session is active");
	assert.match(t.messages(), /no idle sessions to dream over; 1 active session \(changed in the last 30 minutes\) wait until idle\./);
	assert.deepEqual(t.runDirs(), []);
});

const ACTIVE_CORE = (text: string) => `---\nkind: core\nstatus: active\nseen:\n  - mc-fel 2026-12-01 s-1\nupdated: 2026-12-01\n---\n${text}\n`;

test("/dream tidy runs one worker over the memory alone and files its proposals; no session counts as dreamed", async () => {
	const merge = [
		"---",
		"action: merge",
		"sources:",
		"  - notes/core/check-evidence.md",
		"  - notes/core/verify-claims.md",
		"origin: tidy",
		"basis:",
		"  - notes/core/check-evidence.md",
		"  - notes/core/verify-claims.md",
		"rationale: Both say to verify a claim before stating it.",
		"---",
		"---",
		"kind: core",
		"status: active",
		"---",
		"Verify a claim before stating it.",
		"",
	].join("\n");
	const t = setup({ plan: { files: { "merge-claims.md": merge }, reply: "1 proposal" } });
	t.note("notes/core/check-evidence.md", ACTIVE_CORE("Check the evidence before claiming."));
	t.note("notes/core/verify-claims.md", ACTIVE_CORE("Verify a claim before stating it."));
	t.note("notes/core/old.md", ACTIVE_CORE("Old.").replace("status: active", "status: retired"));
	await t.start();
	await t.run("tidy", [
		(d) => {
			assert.equal(d.method === "confirm" ? d.title : "", "Tidy the memory?");
			assert.match(d.method === "confirm" ? d.message : "", /^One worker reads 2 active notes and 0 open ideas, with rejected\/ and the outcomes/);
			return true;
		},
	]);
	assert.deepEqual(t.candidates(), ["2026-12-02-merge-claims.md"]);
	assert.match(t.messages(), /pi-dream: the tidy filed 1 proposal in candidates\/mc-fel\/; review with \/dream-review\./);
	const [runDir] = t.runDirs();
	const invocation = JSON.parse(readFileSync(join(runDir!, "fake-invocation.json"), "utf8")) as { prompt: string; transcripts: string[]; runDir: string[] };
	assert.match(invocation.prompt, /^# You are the tidy worker of pi-dream/);
	assert.deepEqual(invocation.transcripts, []);
	assert.ok(invocation.runDir.includes("notes") && invocation.runDir.includes("ideas"), invocation.runDir.join(", "));
	assert.ok(!existsSync(join(runDir!, "notes")), "the memory copies are scrubbed once the tidy ends");
	assert.ok(!existsSync(join(t.agentDir, "dreams", "state.json")), "a tidy marks no session dreamed");
	assert.equal(JSON.parse(readFileSync(join(runDir!, "run.json"), "utf8")).kind, "tidy");
});

test("/dream tidy with nothing to tidy says so and starts no worker", async () => {
	const t = setup({ plan: {} });
	await t.start();
	await t.run("tidy", []);
	assert.match(t.messages(), /pi-dream: the memory has no active notes or open ideas to tidy\./);
	assert.deepEqual(t.session.dialogs, []);
	assert.deepEqual(t.runDirs(), []);
});

test("a dream over a private session marks its transcript and files its candidate in the private memory", async () => {
	const t = setup({ plan: { files: { "lesson.md": newCandidate() } }, config: { privatePaths: ["~"] } });
	const privateRoot = join(t.agentDir, "dreams", "private-memory");
	t.note("notes/core/shared.md", "---\nkind: core\nstatus: active\n---\nShared.\n");
	mkdirSync(join(privateRoot, "notes", "project"), { recursive: true });
	writeFileSync(join(privateRoot, "notes", "project", "work.md"), "---\nkind: project\nproject: github.com/o/r\nwhen: at work\nstatus: active\n---\nWork.\n");
	await t.start();
	await t.run();
	assert.deepEqual(t.candidates(), [], "nothing from a private session reaches the shared memory");
	assert.deepEqual(readdirSync(join(privateRoot, "candidates", "mc-fel")), ["2026-12-02-lesson.md"]);
	const filed = parseCandidate(readFileSync(join(privateRoot, "candidates", "mc-fel", "2026-12-02-lesson.md"), "utf8"));
	assert.ok(filed.ok && filed.candidate.target === "private/notes/core/lesson.md", JSON.stringify(filed));
	assert.match(t.messages(), /filed 1 candidate in candidates\/mc-fel\/, 1 of them in the private memory, which never syncs; review with \/dream-review\./);
	const [runDir] = t.runDirs();
	const invocation = JSON.parse(readFileSync(join(runDir!, "fake-invocation.json"), "utf8")) as { prompt: string; runDir: string[] };
	assert.ok(invocation.runDir.includes("private"), invocation.runDir.join(", "));
	assert.match(invocation.prompt, /- private\/: the user's private memory, which never leaves this host/);
	assert.match(invocation.prompt, /, private\)/, "the transcript list marks the private session");
	assert.ok(!existsSync(join(runDir!, "private")), "the private copy is scrubbed with the rest");
});

test("without private paths a dream files as before and names no private memory", async () => {
	const t = setup({ plan: { files: { "lesson.md": newCandidate() } } });
	await t.start();
	await t.run();
	assert.deepEqual(t.candidates(), ["2026-12-02-lesson.md"]);
	const [runDir] = t.runDirs();
	const invocation = JSON.parse(readFileSync(join(runDir!, "fake-invocation.json"), "utf8")) as { prompt: string; runDir: string[] };
	assert.ok(!invocation.runDir.includes("private"));
	assert.doesNotMatch(invocation.prompt, /private\//);
});

test("/dream tidy with a model the worker cannot load stops before any run folder is made", async () => {
	const t = setup({ plan: {}, config: { model: "acme/gpt-x" } });
	t.note("notes/core/a.md", ACTIVE_CORE("A."));
	await t.start();
	await t.run("tidy", []);
	assert.equal(t.session.dialogs.length, 0);
	assert.deepEqual(t.runDirs(), []);
	assert.match(t.messages(), /model acme\/gpt-x \(config\) is not available to the worker; add the extension that provides it to workerExtensions/);
	assert.ok(!existsSync(join(t.agentDir, "dreams", "dream.lock")), "the lock is released");
});

test("a declined /dream tidy deletes its run folder and releases the lock for the next one", async () => {
	const t = setup({ plan: {} });
	t.note("notes/core/a.md", ACTIVE_CORE("A."));
	await t.start();
	await t.run("tidy", [() => false]);
	assert.match(t.messages(), /pi-dream: tidy not started\./);
	assert.deepEqual(t.runDirs(), []);
	assert.ok(!existsSync(join(t.agentDir, "dreams", "dream.lock")), "the lock is released");
	await t.run("tidy", [() => false]);
	assert.equal(t.session.dialogs.length, 2, "the next tidy gets its preview");
});

test("a /dream tidy that cannot be prepared says why", async () => {
	const t = setup();
	const pi = fakePi();
	const env = { PI_DREAM_MEMORY: join(t.agentDir, "dreams"), PI_DREAM_WORKER_COMMAND: `${process.execPath} ${writePlanWorker(t.root)}` };
	createDreamExtension({ agentDir: t.agentDir, home: t.root, hostname: "mc-fel", env, now: NOW }).extension(pi.api);
	const session = fakeCtx({ cwd: t.root });
	await pi.command("dream", "tidy", session.ctx);
	assert.match(session.notifications.map((n) => n.message).join("\n"), /could not prepare the tidy: .*memory root/);
	assert.ok(!existsSync(join(t.agentDir, "dreams", "dream.lock")), "the lock is released");
});

test("a /dream tidy worker that exits non-zero files nothing and shows its log path", async () => {
	const t = setup({ plan: { files: { "retire.md": "---\naction: retire\ntarget: notes/core/a.md\norigin: tidy\nbasis:\n  - notes/core/a.md\nrationale: R.\n---\n" }, exitCode: 3 } });
	t.note("notes/core/a.md", ACTIVE_CORE("A."));
	await t.start();
	await t.run("tidy");
	assert.deepEqual(t.candidates(), []);
	const [runDir] = t.runDirs();
	assert.ok(t.messages().includes(`pi-dream: the tidy worker exited with code 3; nothing filed. Log: ${join(runDir!, "worker.log")}`), t.messages());
	assert.equal(JSON.parse(readFileSync(join(runDir!, "run.json"), "utf8")).status, "failed");
	assert.ok(!existsSync(join(runDir!, "notes")), "the memory copies are scrubbed");
	assert.ok(!existsSync(join(t.agentDir, "dreams", "dream.lock")), "the lock is released");
});

test("a /dream tidy worker past workerTimeoutMinutes is stopped, and /dream cancel stops one too; neither files anything", async () => {
	const retire = "---\naction: retire\ntarget: notes/core/a.md\norigin: tidy\nbasis:\n  - notes/core/a.md\nrationale: R.\n---\n";
	const t = setup({ plan: { files: { "retire.md": retire }, sleepMs: 30_000 }, config: { workerTimeoutMinutes: 1 } });
	t.note("notes/core/a.md", ACTIVE_CORE("A."));
	await t.start();
	const realSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = ((fn: () => void, ms?: number) => realSetTimeout(fn, ms === 60_000 ? 200 : ms)) as typeof setTimeout;
	try {
		await t.run("tidy");
	} finally {
		globalThis.setTimeout = realSetTimeout;
	}
	assert.match(t.messages(), /pi-dream: the worker ran longer than 1 minutes and was stopped; nothing filed\./);
	const [timedOut] = t.runDirs();
	assert.equal(JSON.parse(readFileSync(join(timedOut!, "run.json"), "utf8")).status, "timeout");

	rmSync(join(t.agentDir, "dreams", "runs"), { recursive: true, force: true });
	t.session.respond.push(confirmYes);
	await t.pi.command("dream", "tidy", t.session.ctx);
	await new Promise((r) => setTimeout(r, 300));
	await t.pi.command("dream", "cancel", t.session.ctx);
	await t.dream.settled();
	assert.match(t.messages(), /pi-dream: tidy cancelled; nothing filed\./);
	const [cancelled] = t.runDirs();
	assert.equal(JSON.parse(readFileSync(join(cancelled!, "run.json"), "utf8")).status, "cancelled");
	assert.deepEqual(t.candidates(), []);
	assert.ok(!existsSync(join(t.agentDir, "dreams", "dream.lock")), "the lock is released");
});

test("golden: the dream and tidy previews, word for word", async () => {
	const t = setup({ sessions: 2, plan: {} });
	t.note("notes/core/a.md", ACTIVE_CORE("A."));
	t.note("ideas/x.md", "---\nstatus: open\ntarget: skill\nname: x\nchange: revise\nupstream: false\n---\n## Problem\nP.\n");
	await t.start();
	await t.run("--model flag/model --keep-digests", [() => false]);
	await t.run("tidy --thinking high", [() => false]);
	const stable = (text: string) => text.replaceAll(t.root, "<root>").replace(/runs\/\d{8}-\d{6}-[0-9a-f]{6}/g, "runs/<id>");
	const [dream, tidy] = t.session.dialogs.map((d) => stable("message" in d ? d.message : ""));
	assertGolden("previews", sections({ dream: dream ?? "", tidy: tidy ?? "" }));
});
