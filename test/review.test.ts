import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createDreamExtension } from "../src/extension.ts";
import { type Candidate, type Note, parseNote, serializeCandidate, serializeNote, sha256 } from "../src/format.ts";
import { choose, confirmYes, type Dialog, fakeCtx, fakePi, type Responder, tempRoot } from "./helpers.ts";

const EV = { date: "2026-12-01", session: "s-1", entry: "e-1", paraphrase: "the user steered toward a simpler fix" };
const note = (body: string, extra: Partial<Note> = {}): Note => ({ kind: "core", status: "active", seen: [], extra: {}, body: `${body}\n`, ...extra });

function setup() {
	const root = tempRoot();
	const agentDir = join(root, "agent");
	const memoryRoot = join(root, "memory");
	const write = (path: string, text: string) => {
		mkdirSync(dirname(join(memoryRoot, path)), { recursive: true });
		writeFileSync(join(memoryRoot, path), text);
		return text;
	};
	const read = (path: string) => readFileSync(join(memoryRoot, path), "utf8");
	const exists = (path: string) => existsSync(join(memoryRoot, path));
	const candidate = (host: string, name: string, c: Omit<Candidate, "evidence"> & { evidence?: Candidate["evidence"] }) =>
		write(`candidates/${host}/${name}`, serializeCandidate({ evidence: [{ host, ...EV }], ...c }));
	const review = async (respond: Responder[]) => {
		const pi = fakePi();
		createDreamExtension({ agentDir, home: root, hostname: "mc-fel", env: { PI_DREAM_MEMORY: memoryRoot }, now: () => new Date("2026-12-03T12:00:00Z") }).extension(pi.api);
		const session = fakeCtx({ cwd: root, respond });
		await pi.command("dream-review", "", session.ctx);
		return session;
	};
	return { root, memoryRoot, write, read, exists, candidate, review };
}

const selects = (dialogs: Dialog[]) => dialogs.filter((d): d is Extract<Dialog, { method: "select" }> => d.method === "select");

test("with no pending candidates, review says so", async () => {
	const t = setup();
	const s = await t.review([]);
	assert.equal(s.dialogs.length, 0);
	assert.match(s.notifications.map((n) => n.message).join("\n"), /no candidates/i);
});

test("candidates from every host are shown, oldest first", async () => {
	const t = setup();
	t.candidate("host-b", "2026-12-02-second.md", { action: "new", target: "notes/core/second.md", created: "2026-12-02T09:00:00.000Z", rationale: "Second.", note: note("Second lesson.") });
	t.candidate("host-a", "2026-12-02-third.md", { action: "new", target: "notes/core/third.md", created: "2026-12-02T10:00:00.000Z", rationale: "Third.", note: note("Third lesson.") });
	t.candidate("host-a", "2026-12-01-first.md", { action: "new", target: "notes/core/first.md", created: "2026-12-01T09:00:00.000Z", rationale: "First.", note: note("First lesson.") });
	const s = await t.review([choose("Skip"), choose("Skip"), choose("Skip")]);
	const titles = selects(s.dialogs).map((d) => d.title);
	assert.equal(titles.length, 3);
	assert.match(titles[0]!, /host-a\/2026-12-01-first\.md[\s\S]*First lesson\./);
	assert.match(titles[1]!, /host-b\/2026-12-02-second\.md/);
	assert.match(titles[2]!, /host-a\/2026-12-02-third\.md/);
	assert.match(titles[0]!, /the user steered toward a simpler fix/);
	assert.match(titles[0]!, /First\./);
});

test("approving a new candidate writes the note and deletes the candidate", async () => {
	const t = setup();
	t.candidate("mc-fel", "2026-12-02-plain.md", { action: "new", target: "notes/core/plain.md", rationale: "r", note: note("Keep it plain.", { seen: ["mc-fel 2026-12-01 s-1"] }) });
	await t.review([choose("Approve")]);
	const written = parseNote(t.read("notes/core/plain.md"));
	assert.ok(written.ok);
	assert.equal(written.note.body, "Keep it plain.\n");
	assert.deepEqual(written.note.seen, ["mc-fel 2026-12-01 s-1"]);
	assert.ok(!t.exists("candidates/mc-fel/2026-12-02-plain.md"));
});

test("approving support adds the evidence's seen lines and today's date and keeps the body", async () => {
	const t = setup();
	const body = "Step back when patches pile up.\n\nWhy: four patches became one invariant.\n";
	const target = t.write("notes/core/step-back.md", serializeNote(note("", { seen: ["host-a 2026-11-30 s-0"], updated: "2026-11-30", body })));
	t.candidate("host-b", "2026-12-02-step-back.md", { action: "support", target: "notes/core/step-back.md", targetSha256: sha256(target), rationale: "Seen again." });
	const s = await t.review([choose("Approve")]);
	const written = parseNote(t.read("notes/core/step-back.md"));
	assert.ok(written.ok);
	assert.equal(written.note.body, body);
	assert.deepEqual(written.note.seen, ["host-a 2026-11-30 s-0", "host-b 2026-12-01 s-1"]);
	assert.equal(written.note.updated, "2026-12-03");
	assert.ok(!t.exists("candidates/host-b/2026-12-02-step-back.md"));
	assert.match(selects(s.dialogs)[0]!.title, /notes\/core\/step-back\.md/);
});

test("approving revise replaces the note and keeps its seen lines; retire marks it retired", async () => {
	const t = setup();
	const a = t.write("notes/core/a.md", serializeNote(note("Old wording.", { seen: ["h 2026-11-01 s-0"] })));
	const b = t.write("notes/core/b.md", serializeNote(note("Outdated lesson.")));
	t.candidate("mc-fel", "2026-12-02-a.md", { action: "revise", target: "notes/core/a.md", targetSha256: sha256(a), rationale: "Sharper.", note: note("New wording.", { seen: ["mc-fel 2026-12-01 s-1"] }) });
	t.candidate("mc-fel", "2026-12-02-b.md", { action: "retire", target: "notes/core/b.md", targetSha256: sha256(b), rationale: "Proved wrong." });
	const s = await t.review([choose("Approve"), choose("Approve")]);
	const revised = parseNote(t.read("notes/core/a.md"));
	assert.ok(revised.ok);
	assert.equal(revised.note.body, "New wording.\n");
	assert.deepEqual(revised.note.seen, ["mc-fel 2026-12-01 s-1", "h 2026-11-01 s-0"]);
	assert.match(selects(s.dialogs)[0]!.title, /-\s*Old wording\.[\s\S]*\+\s*New wording\./);
	const retired = parseNote(t.read("notes/core/b.md"));
	assert.ok(retired.ok);
	assert.equal(retired.note.status, "retired");
	assert.equal(retired.note.body, "Outdated lesson.\n");
	assert.deepEqual(readdirSync(join(t.memoryRoot, "candidates", "mc-fel")), []);
});

test("approving merge writes the merged note at the target and retires the other sources", async () => {
	const t = setup();
	const a = t.write("notes/core/a.md", serializeNote(note("A.", { seen: ["h1 2026-10-01 s1"] })));
	const b = t.write("notes/core/b.md", serializeNote(note("B.", { seen: ["h2 2026-10-02 s2"] })));
	t.candidate("mc-fel", "2026-12-02-ab.md", {
		action: "merge",
		target: "notes/core/a.md",
		sources: [{ path: "notes/core/a.md", sha256: sha256(a) }, { path: "notes/core/b.md", sha256: sha256(b) }],
		rationale: "Same lesson twice.",
		note: note("A and B in one.", { seen: ["h1 2026-10-01 s1", "h2 2026-10-02 s2"] }),
	});
	await t.review([choose("Approve")]);
	const merged = parseNote(t.read("notes/core/a.md"));
	assert.ok(merged.ok);
	assert.equal(merged.note.body, "A and B in one.\n");
	assert.equal(merged.note.status, "active");
	const other = parseNote(t.read("notes/core/b.md"));
	assert.ok(other.ok);
	assert.equal(other.note.status, "retired");
	assert.ok(!t.exists("candidates/mc-fel/2026-12-02-ab.md"));
});

test("a stale candidate is marked, and approving it needs a second confirmation", async () => {
	const t = setup();
	t.write("notes/core/x.md", serializeNote(note("Changed after the dream.")));
	const text = t.candidate("mc-fel", "2026-12-02-x.md", { action: "support", target: "notes/core/x.md", targetSha256: "0".repeat(64), rationale: "r" });
	const declined = await t.review([choose("Approve"), () => false, choose("Skip")]);
	assert.match(selects(declined.dialogs)[0]!.title, /stale/i);
	assert.equal(declined.dialogs[1]?.method, "confirm");
	assert.equal(t.read("candidates/mc-fel/2026-12-02-x.md"), text);
	assert.ok(!parseNote(t.read("notes/core/x.md")).ok || !t.read("notes/core/x.md").includes("s-1"));

	await t.review([choose("Approve"), confirmYes]);
	assert.match(t.read("notes/core/x.md"), /mc-fel 2026-12-01 s-1/);
	assert.ok(!t.exists("candidates/mc-fel/2026-12-02-x.md"));
});

test("when the target is gone, only reject, edit as a new note and skip are offered", async () => {
	const t = setup();
	t.candidate("mc-fel", "2026-12-02-gone.md", { action: "support", target: "notes/core/gone.md", targetSha256: "1".repeat(64), rationale: "Still true." });
	const merge = { action: "merge" as const, target: "notes/core/a.md", sources: [{ path: "notes/core/a.md" }, { path: "notes/core/missing.md" }], rationale: "r", note: note("Merged.") };
	t.write("notes/core/a.md", serializeNote(note("A.")));
	t.candidate("mc-fel", "2026-12-03-merge.md", { ...merge, created: "2026-12-03T00:00:00.000Z" });
	const edited = "---\nkind: core\nstatus: active\n---\nWritten by hand from a stale candidate.\n";
	const s = await t.review([
		(d) => {
			assert.equal(d.method, "select");
			assert.deepEqual((d as { options: string[] }).options.map((o) => o.split(" ")[0]), ["Reject", "Edit", "Skip"]);
			return (d as { options: string[] }).options.find((o) => o.startsWith("Edit"));
		},
		(d) => {
			assert.equal(d.method, "editor");
			return edited;
		},
		(d) => {
			assert.deepEqual((d as { options: string[] }).options.map((o) => o.split(" ")[0]), ["Reject", "Edit", "Skip"]);
			return (d as { options: string[] }).options.find((o) => o.startsWith("Skip"));
		},
	]);
	assert.match(selects(s.dialogs)[0]!.title, /notes\/core\/gone\.md.*(gone|no longer exists)/i);
	assert.equal(t.read("notes/core/gone.md"), edited);
	assert.ok(!t.exists("candidates/mc-fel/2026-12-02-gone.md"));
	assert.ok(t.exists("candidates/mc-fel/2026-12-03-merge.md"));
});

test("edit opens the resulting note in the editor and approves the edited version", async () => {
	const t = setup();
	t.candidate("mc-fel", "2026-12-02-e.md", { action: "new", target: "notes/core/e.md", rationale: "r", note: note("Draft wording.") });
	const s = await t.review([
		choose("Edit"),
		(d) => {
			assert.match((d as { prefill: string }).prefill, /Draft wording\./);
			return (d as { prefill: string }).prefill.replace("Draft wording.", "Final wording.");
		},
	]);
	assert.equal(s.dialogs[1]?.method, "editor");
	assert.match(t.read("notes/core/e.md"), /Final wording\./);
	assert.ok(!t.exists("candidates/mc-fel/2026-12-02-e.md"));
});

test("reject asks for a reason and writes the summary and reason to rejected/", async () => {
	const t = setup();
	t.candidate("host-b", "2026-12-02-english.md", { action: "new", target: "notes/core/english.md", rationale: "One moment suggested it.", note: note("Use English for this user.") });
	const s = await t.review([choose("Reject"), (d) => (assert.equal(d.method, "input"), "English is the work language, not a preference")]);
	assert.equal(s.dialogs[1]?.method, "input");
	const [file] = readdirSync(join(t.memoryRoot, "rejected"));
	assert.equal(file, "2026-12-03-english.md");
	const text = t.read(`rejected/${file}`);
	assert.match(text, /English is the work language, not a preference/);
	assert.match(text, /Use English for this user\./);
	assert.match(text, /One moment suggested it\./);
	assert.match(text, /host-b/);
	assert.ok(!t.exists("candidates/host-b/2026-12-02-english.md"));
});

test("skip leaves the candidate file untouched", async () => {
	const t = setup();
	const text = t.candidate("mc-fel", "2026-12-02-s.md", { action: "new", target: "notes/core/s.md", rationale: "r", note: note("Later.") });
	const before = statSync(join(t.memoryRoot, "candidates/mc-fel/2026-12-02-s.md")).mtimeMs;
	await t.review([choose("Skip")]);
	assert.equal(t.read("candidates/mc-fel/2026-12-02-s.md"), text);
	assert.equal(statSync(join(t.memoryRoot, "candidates/mc-fel/2026-12-02-s.md")).mtimeMs, before);
	assert.ok(!t.exists("notes/core/s.md"));
});

test("a candidate another host already handled is skipped with a notice instead of applied twice", async () => {
	const t = setup();
	t.candidate("mc-fel", "2026-12-02-race.md", { action: "new", target: "notes/core/race.md", rationale: "r", note: note("Race.") });
	const s = await t.review([
		(d) => {
			unlinkSync(join(t.memoryRoot, "candidates/mc-fel/2026-12-02-race.md"));
			return (d as { options: string[] }).options.find((o) => o.startsWith("Approve"));
		},
	]);
	assert.ok(!t.exists("notes/core/race.md"));
	assert.match(s.notifications.map((n) => n.message).join("\n"), /already handled|gone/i);
});

test("an invalid candidate file is named in a warning and the others are still reviewed", async () => {
	const t = setup();
	t.write("candidates/mc-fel/2026-12-01-broken.md", "---\naction: revise\n---\n");
	t.candidate("mc-fel", "2026-12-02-ok.md", { action: "new", target: "notes/core/ok.md", rationale: "r", note: note("OK.") });
	const s = await t.review([choose("Approve")]);
	assert.ok(t.exists("notes/core/ok.md"));
	assert.match(s.notifications.map((n) => n.message).join("\n"), /2026-12-01-broken\.md/);
	assert.ok(t.exists("candidates/mc-fel/2026-12-01-broken.md"));
});

test("dismissing the menu ends the review and leaves the rest pending", async () => {
	const t = setup();
	t.candidate("mc-fel", "2026-12-01-a.md", { action: "new", target: "notes/core/a.md", created: "2026-12-01T00:00:00.000Z", rationale: "r", note: note("A.") });
	t.candidate("mc-fel", "2026-12-02-b.md", { action: "new", target: "notes/core/b.md", created: "2026-12-02T00:00:00.000Z", rationale: "r", note: note("B.") });
	const s = await t.review([() => undefined]);
	assert.equal(selects(s.dialogs).length, 1);
	assert.ok(t.exists("candidates/mc-fel/2026-12-01-a.md"));
	assert.ok(t.exists("candidates/mc-fel/2026-12-02-b.md"));
});
