import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "../../src/core/config.ts";
import { parseCandidate, serializeCandidate } from "../../src/core/candidate.ts";
import { movesIn, planMove, runMove } from "../../src/ui/migrate.ts";
import { fakeCtx, tempRoot } from "../helpers.ts";

const PRIVATE_SESSION = "5e550000-0000-0000-0000-00000000000a";
const SHARED_SESSION = "5e550000-0000-0000-0000-00000000000b";
const OTHER_HOST_SESSION = "5e550000-0000-0000-0000-00000000000c";
const seen = (...ids: string[]) => `seen:\n${ids.map((id) => `  - mc-fel 2026-12-10 ${id}`).join("\n")}\n`;
const note = (kind: string, ids: string[]) => `---\nkind: ${kind}\n${kind === "core" ? "" : "when: at work\n"}${kind === "project" ? "project: github.com/o/r\n" : ""}status: active\n${seen(...ids)}---\nA lesson.\n`;

/** A shared memory with files citing a private session, a shared one, both, and one this host never saw. */
function setup() {
	const root = realpathSync(tempRoot());
	const shared = join(root, "memory");
	const own = join(root, "private-memory");
	const dreamDir = join(root, "dreams");
	const write = (path: string, text: string) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	};
	const session = (id: string, cwd: string) => write(join(root, "sessions", "--w--", `2026-12-10_${id}.jsonl`), `${JSON.stringify({ type: "session", id, cwd })}\n`);
	session(PRIVATE_SESSION, join(root, "work", "repo"));
	session(SHARED_SESSION, join(root, "github", "oss"));
	write(join(dreamDir, "settings.json"), JSON.stringify({ privatePaths: ["~/work"] }));
	write(join(shared, "notes/project/work-ci.md"), note("project", [PRIVATE_SESSION]));
	write(join(shared, "notes/core/mixed.md"), note("core", [PRIVATE_SESSION, SHARED_SESSION]));
	write(join(shared, "notes/core/elsewhere.md"), note("core", [OTHER_HOST_SESSION]));
	write(join(shared, "notes/core/plain.md"), note("core", [SHARED_SESSION]));
	write(join(shared, "ideas/work-logs.md"), `---\nstatus: open\ntarget: skill\nname: work-logs\nchange: revise\nupstream: "true"\n${seen(PRIVATE_SESSION)}---\n## Problem\nP.\n`);
	const ev = [{ host: "mc-fel", date: "2026-12-10", session: PRIVATE_SESSION, entry: "u1", paraphrase: "the user redirected" }];
	const newNote = { kind: "core" as const, status: "active" as const, seen: [], extra: {}, body: "New.\n" };
	write(join(shared, "candidates/mc-fel/2026-12-11-pending.md"), serializeCandidate({ action: "new", target: "notes/core/pending.md", note: newNote, evidence: ev, rationale: "R." }));
	write(join(shared, "rejected/2026-12-11-dry-run.md"), "---\naction: new\nreason: belongs to a project\n---\nRationale: R.\n");
	write(join(dreamDir, "runs/20261211-100000-abc/out/dry-run.md"), serializeCandidate({ action: "new", note: newNote, evidence: ev, rationale: "R." }));
	write(join(shared, "outcomes/mc-fel.jsonl"), [
		JSON.stringify({ date: "2026-12-10", source: "review", outcome: "approved", kind: "project", action: "new", subject: "work-ci" }),
		JSON.stringify({ date: "2026-12-10", source: "review", outcome: "approved", kind: "core", action: "new", subject: "plain" }),
		JSON.stringify({ date: "2026-12-11", source: "review", outcome: "rejected", kind: "core", action: "new", subject: "dry-run", reason: "belongs to a project" }),
		"",
	].join("\n"));
	const env = { PI_DREAM_DIR: dreamDir, PI_DREAM_MEMORY: shared, PI_DREAM_PRIVATE_MEMORY: own, PI_CODING_AGENT_SESSION_DIR: join(root, "sessions") };
	const { config } = loadConfig({ agentDir: join(root, "agent"), home: root, hostname: "mc-fel", env });
	return { root, shared, own, config };
}

test("the move plan takes evidence and private project notes, and suggests keeping general notes and ideas shared", async () => {
	const t = setup();
	const plan = await planMove(t.config);
	assert.deepEqual(plan.auto.map((i) => i.rel), ["notes/project/work-ci.md", "candidates/mc-fel/2026-12-11-pending.md", "rejected/2026-12-11-dry-run.md"]);
	assert.deepEqual(plan.ask, [
		{ rel: "notes/core/mixed.md", private: 1, shared: 1, unknown: 0, suggest: "keep" },
		{ rel: "ideas/work-logs.md", private: 1, shared: 0, unknown: 0, suggest: "keep" },
	]);
	assert.deepEqual(plan.unknown.map((i) => i.rel), ["notes/core/elsewhere.md"]);
});

test("only lines saved as move count, and only for files in the list", () => {
	const items = [
		{ rel: "ideas/work-logs.md", private: 1, shared: 0, unknown: 0 },
		{ rel: "notes/core/mixed.md", private: 1, shared: 1, unknown: 0 },
	];
	const text = "# help\nmove ideas/work-logs.md  (1 private session)\nkeep notes/core/mixed.md\nmove notes/core/not-listed.md\n  move   notes/core/mixed.md\n";
	assert.deepEqual(movesIn(text, items), ["ideas/work-logs.md", "notes/core/mixed.md"]);
});

test("the move takes the private files, asks about mixed ones, and carries this host's outcome events along", async () => {
	const t = setup();
	const s = fakeCtx({
		cwd: t.root,
		respond: [
			(d) => (assert.equal(d.method, "confirm"), true),
			(d) => {
				const prefill = d.method === "editor" ? d.prefill : "";
				assert.match(prefill, /^keep notes\/core\/mixed\.md {2}\(1 private, 1 shared sessions\)$/m);
				assert.match(prefill, /^keep ideas\/work-logs\.md {2}\(1 private session\)$/m);
				return prefill.replace("keep notes/core/mixed.md", "move notes/core/mixed.md").replace("keep ideas/work-logs.md", "move ideas/work-logs.md");
			},
		],
	});
	await runMove(s.ctx, t.config);
	for (const rel of ["notes/project/work-ci.md", "notes/core/mixed.md", "ideas/work-logs.md", "rejected/2026-12-11-dry-run.md"]) {
		assert.ok(existsSync(join(t.own, rel)) && !existsSync(join(t.shared, rel)), rel);
	}
	for (const rel of ["notes/core/plain.md", "notes/core/elsewhere.md"]) assert.ok(existsSync(join(t.shared, rel)), rel);
	const pending = parseCandidate(readFileSync(join(t.own, "candidates/mc-fel/2026-12-11-pending.md"), "utf8"));
	assert.ok(pending.ok && pending.candidate.target === "private/notes/core/pending.md", "a moved pending note will be written privately");
	const subjects = (base: string) => readFileSync(join(base, "outcomes", "mc-fel.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).subject);
	assert.deepEqual(subjects(t.own), ["work-ci", "dry-run"]);
	assert.deepEqual(subjects(t.shared), ["plain"]);
	assert.match(s.notifications.map((n) => n.message).join("\n"), /moved 5 files and 2 outcome events to the private memory\.\nNextcloud and similar services keep old versions and a trash: purge the moved files there by hand\./);
});

test("without private paths the move refuses and moves nothing", async () => {
	const t = setup();
	const s = fakeCtx({ cwd: t.root, respond: [] });
	await runMove(s.ctx, { ...t.config, privatePaths: [] });
	assert.match(s.notifications.map((n) => n.message).join("\n"), /set privatePaths and save the settings first/);
	assert.ok(existsSync(join(t.shared, "notes/project/work-ci.md")));
});
