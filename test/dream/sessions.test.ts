import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eligibleSessions, loadState, markDreamed } from "../../src/dream/sessions.ts";
import { tempRoot } from "../helpers.ts";

function setup() {
	const root = tempRoot();
	const sessionsDir = join(root, "sessions");
	const stateFile = join(root, "dreams", "state.json");
	const session = (rel: string, ageSeconds: number) => {
		const file = join(sessionsDir, rel);
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, `{"type":"session","id":"${rel}"}\n`);
		const t = Date.now() / 1000 - ageSeconds;
		utimesSync(file, t, t);
		return file;
	};
	return { root, sessionsDir, stateFile, session };
}

test("with nothing dreamed yet, every session file except the current one is eligible, newest first", async () => {
	const t = setup();
	const old = t.session("--a--/old.jsonl", 300);
	const current = t.session("--a--/current.jsonl", 10);
	const recent = t.session("--b--/recent.jsonl", 100);
	t.session("--b--/notes.txt", 50);
	const { state } = await loadState(t.stateFile);
	const files = await eligibleSessions(t.sessionsDir, state, current);
	assert.deepEqual(files.map((f) => f.path), [recent, old]);
});

test("sessions a finished dream used are not offered again, unless the file changed since", async () => {
	const t = setup();
	const a = t.session("--a--/a.jsonl", 300);
	const b = t.session("--a--/b.jsonl", 200);
	const { state } = await loadState(t.stateFile);
	await markDreamed(t.stateFile, state, await eligibleSessions(t.sessionsDir, state, undefined), "run-1", new Date());

	const after = (await loadState(t.stateFile)).state;
	assert.deepEqual(await eligibleSessions(t.sessionsDir, after, undefined), []);

	appendFileSync(b, `{"type":"message","id":"new"}\n`);
	assert.deepEqual((await eligibleSessions(t.sessionsDir, after, undefined)).map((f) => f.path), [b]);
	assert.ok(!(await eligibleSessions(t.sessionsDir, after, undefined)).some((f) => f.path === a));
});

test("sessions of a dream that failed or was cancelled stay eligible, since nothing marks them", async () => {
	const t = setup();
	const a = t.session("--a--/a.jsonl", 300);
	const { state } = await loadState(t.stateFile);
	assert.deepEqual((await eligibleSessions(t.sessionsDir, state, undefined)).map((f) => f.path), [a]);
	assert.deepEqual((await eligibleSessions(t.sessionsDir, (await loadState(t.stateFile)).state, undefined)).map((f) => f.path), [a]);
});

test("the state file records each dreamed session and keeps earlier entries", async () => {
	const t = setup();
	const a = t.session("--a--/a.jsonl", 300);
	const { state } = await loadState(t.stateFile);
	await markDreamed(t.stateFile, state, await eligibleSessions(t.sessionsDir, state, undefined), "run-1", new Date("2026-12-02T10:00:00Z"));
	const b = t.session("--a--/b.jsonl", 100);
	const second = (await loadState(t.stateFile)).state;
	await markDreamed(t.stateFile, second, await eligibleSessions(t.sessionsDir, second, undefined), "run-2", new Date("2026-12-03T10:00:00Z"));
	const saved = JSON.parse(readFileSync(t.stateFile, "utf8"));
	assert.equal(saved.sessions[a].runId, "run-1");
	assert.equal(saved.sessions[b].runId, "run-2");
	assert.equal(saved.sessions[b].dreamedAt, "2026-12-03T10:00:00.000Z");
});

test("a missing sessions folder gives no sessions, and a corrupt state file starts empty with a warning", async () => {
	const t = setup();
	mkdirSync(join(t.root, "dreams"), { recursive: true });
	writeFileSync(t.stateFile, "{ broken");
	const { state, warning } = await loadState(t.stateFile);
	assert.deepEqual(state.sessions, {});
	assert.match(warning ?? "", /state\.json/);
	assert.deepEqual(await eligibleSessions(join(t.root, "nowhere"), state, undefined), []);
});

test("subagent child sessions, named by a skipped prefix, are not offered", async () => {
	const t = setup();
	const own = t.session("--a--/own.jsonl", 300);
	const child = t.session("--a--/child.jsonl", 200);
	writeFileSync(child, `{"type":"session","id":"c"}\n{"type":"session_info","id":"i","parentId":null,"name":"agent_team r1/spec-review inline:spec-review"}\n`);
	const named = t.session("--a--/named.jsonl", 100);
	writeFileSync(named, `{"type":"session","id":"n"}\n{"type":"session_info","id":"i","parentId":null,"name":"Refactor auth"}\n`);
	const { state } = await loadState(t.stateFile);
	const files = (await eligibleSessions(t.sessionsDir, state, undefined, ["agent_team "])).map((f) => f.path).sort();
	assert.deepEqual(files, [named, own].sort());
});
