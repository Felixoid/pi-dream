import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../src/core/config.ts";
import { createRunFolder, findSecret, prepareTranscript, redact } from "../../src/dream/transcripts.ts";
import { gitRepo, tempRoot, writeSession } from "../helpers.ts";

const SID = "01a22dcf-cc89-76e0-9ed5-83a5148f988e";

test("a prepared transcript marks every entry with its session and entry ID and keeps summaries and tool calls", async () => {
	const root = tempRoot();
	const repo = gitRepo(join(root, "repo"), "git@github.com:ClickHouse/ClickHouse.git");
	const file = writeSession(join(root, "s.jsonl"), {
		id: SID,
		cwd: repo,
		timestamp: "2026-11-30T18:55:22.761Z",
		entries: [
			{ id: "e0000001", role: "user", text: "isn't it going too complex?" },
			{ id: "e0000002", role: "assistant", text: "Let me look.", toolCall: { name: "bash", arguments: { command: "git status" } } },
			{ id: "e0000003", role: "toolResult", toolName: "bash", text: "clean" },
			{ id: "e0000004", type: "compaction", summary: "We replaced four patches with one invariant." },
			{ id: "e0000005", type: "branch_summary", summary: "The abandoned branch tried a registry." },
		],
	});
	const t = await prepareTranscript(file, { cap: 2048, home: root });
	assert.equal(t.sessionId, SID);
	assert.equal(t.date, "2026-11-30");
	assert.equal(t.project, "github.com/clickhouse/clickhouse");
	assert.deepEqual([...t.entryIds], ["e0000001", "e0000002", "e0000003", "e0000004", "e0000005"]);
	for (const id of t.entryIds) assert.match(t.text, new RegExp(`^### ${SID} ${id} `, "m"));
	assert.match(t.text, /^project: github\.com\/clickhouse\/clickhouse$/m);
	assert.match(t.text, /isn't it going too complex\?/);
	assert.match(t.text, /\[tool bash\] \{"command":"git status"\}/);
	assert.match(t.text, /We replaced four patches with one invariant\./);
	assert.match(t.text, /The abandoned branch tried a registry\./);
});

test("a session outside Git, in a dot folder of $HOME, is keyed by that folder", async () => {
	const root = tempRoot();
	const cwd = join(root, ".pi");
	mkdirSync(cwd, { recursive: true });
	const file = writeSession(join(root, "s.jsonl"), { id: SID, cwd, timestamp: "2026-11-30T18:55:22.761Z", entries: [{ id: "e1", role: "user", text: "hi" }] });
	const t = await prepareTranscript(file, { cap: 2048, home: root });
	assert.equal(t.project, "home/.pi");
	assert.match(t.text, /^project: home\/\.pi$/m);
});

test("a tool result longer than the cap is truncated with a marker", async () => {
	const root = tempRoot();
	const file = writeSession(join(root, "s.jsonl"), {
		id: SID,
		cwd: root,
		timestamp: "2026-11-30T18:55:22.761Z",
		entries: [{ id: "e1", role: "toolResult", text: "x".repeat(5000) }],
	});
	const t = await prepareTranscript(file, { cap: 2048, home: root });
	assert.ok(!t.text.includes("x".repeat(2049)));
	assert.match(t.text, /x{2048}\n\[truncated: 2952 more bytes\]/);
	assert.equal(t.project, undefined);
});

const SECRETS: Array<[string, string]> = [
	["bearer token", "curl -H 'Bearer abcdefghijklmnop1234'"],
	["Authorization header", "Authorization: Basic dXNlcjpwYXNzd29yZA=="],
	["classic GitHub token", "token is ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"],
	["fine-grained GitHub token", "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz"],
	["sk- key", "OPENAI=sk-proj-abcdefghijklmnop1234567890"],
	["AWS access key ID", "aws id AKIAIOSFODNN7EXAMPLE here"],
	["PEM private key", "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----"],
];

test("secrets are replaced by [REDACTED] and no longer match a secret pattern", () => {
	for (const [name, text] of SECRETS) {
		assert.ok(findSecret(text), `${name} is detected`);
		const clean = redact(text);
		assert.match(clean, /\[REDACTED\]/, name);
		assert.equal(findSecret(clean), undefined, `${name} after redaction: ${clean}`);
	}
	assert.equal(redact("plain words about a password policy"), "plain words about a password policy");
});

test("secrets inside a session are redacted in the transcript, including in tool arguments and results", async () => {
	const root = tempRoot();
	const file = writeSession(join(root, "s.jsonl"), {
		id: SID,
		cwd: root,
		timestamp: "2026-11-30T18:55:22.761Z",
		entries: SECRETS.map(([, text], i) =>
			i % 2 === 0 ? { id: `e${i}`, role: "toolResult" as const, text } : { id: `e${i}`, role: "assistant" as const, toolCall: { name: "bash", arguments: { command: text } } },
		),
	});
	const t = await prepareTranscript(file, { cap: 2048, home: root });
	assert.equal(findSecret(t.text), undefined, t.text);
	assert.equal((t.text.match(/\[REDACTED\]/g) ?? []).length >= SECRETS.length, true);
});

test("a run folder lives in the dream dir and never under the memory root", async () => {
	const root = tempRoot();
	const agentDir = join(root, "agent");
	const ok = loadConfig({ home: root, agentDir, env: {} }).config;
	const run = await createRunFolder(ok, new Date("2026-12-02T12:00:00Z"));
	assert.ok(run.dir.startsWith(join(ok.dreamDir, "runs")));
	assert.ok(!run.dir.startsWith(ok.memoryRoot));

	const memoryIsDreamDir = loadConfig({ home: root, agentDir, env: { PI_DREAM_MEMORY: join(agentDir, "dreams") } }).config;
	await assert.rejects(createRunFolder(memoryIsDreamDir, new Date()), /memory root/);

	mkdirSync(join(root, "elsewhere"), { recursive: true });
	symlinkSync(join(agentDir, "dreams"), join(root, "elsewhere", "link"));
	const viaSymlink = loadConfig({ home: root, agentDir, env: { PI_DREAM_MEMORY: join(root, "elsewhere", "link") } }).config;
	await assert.rejects(createRunFolder(viaSymlink, new Date()), /memory root/);
});

test("fix F: a session header without a timestamp takes the file's date", async () => {
	const root = tempRoot();
	const file = join(root, "s.jsonl");
	writeFileSync(file, `{"type":"session","id":"${SID}","cwd":"${root}"}\n{"type":"message","id":"e1","message":{"role":"user","content":"hi"}}\n`);
	const when = new Date("2026-11-20T10:00:00Z");
	utimesSync(file, when, when);
	const t = await prepareTranscript(file, { cap: 2048, home: root });
	assert.equal(t.date, "2026-11-20");
});
