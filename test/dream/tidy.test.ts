import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "../../src/core/config.ts";
import { fileCandidates } from "../../src/dream/filing.ts";
import type { DreamPlan } from "../../src/dream/run-folder.ts";
import { createDreamExtension } from "../../src/extension.ts";
import { parseCandidate, serializeCandidate } from "../../src/core/candidate.ts";
import { sha256 } from "../../src/core/files.ts";
import { type Idea, parseIdeaFile, serializeIdeaFile } from "../../src/core/idea-file.ts";
import { type Dialog, fakeCtx, fakePi, type Responder, tempRoot } from "../helpers.ts";

const IDEA: Idea = { target: "extension", name: "pi-lens", change: "revise", upstream: true, body: "## Problem\nReads widen.\n## Change\nStop it.\n## Check\nFewer reads.\n" };
const CORE_A = "---\nkind: core\nstatus: active\nseen:\n  - mc-fel 2026-12-01 s-1\nupdated: 2026-12-01\n---\nCheck the evidence before claiming.\n";
const CORE_B = "---\nkind: core\nstatus: active\nseen:\n  - mc-fel 2026-12-02 s-2\nupdated: 2026-12-02\n---\nVerify a claim before stating it.\n";

/** A run folder as a tidy run leaves it: the memory snapshot, and the worker's proposals in out/. */
function setup(out: Record<string, string>) {
	const root = tempRoot();
	const runDir = join(root, "run");
	const write = (path: string, text: string) => {
		mkdirSync(dirname(join(runDir, path)), { recursive: true });
		writeFileSync(join(runDir, path), text);
		return text;
	};
	const files = {
		a: write("notes/core/check-evidence.md", CORE_A),
		b: write("notes/core/verify-claims.md", CORE_B),
		read: write("ideas/pi-lens-read-widening.md", serializeIdeaFile({ status: "open", idea: IDEA, seen: ["mc-fel 2026-12-03 s-3"] })),
		hash: write("ideas/pi-lens-hash-context.md", serializeIdeaFile({ status: "open", idea: IDEA, seen: ["mc-fel 2026-12-04 s-4"] })),
		built: write("ideas/pi-lens-built.md", serializeIdeaFile({ status: "built", idea: IDEA, seen: [], build: { kind: "copy", folder: "/b", checkout: "/b/checkout", target: "/live", check: "none", landed: false, date: "2026-12-05" } })),
	};
	for (const [name, text] of Object.entries(out)) write(`out/${name}`, text);
	const memoryRoot = join(root, "memory");
	const { config } = loadConfig({ agentDir: join(root, "agent"), home: root, hostname: "mc-fel", env: { PI_DREAM_DIR: join(root, "dreams"), PI_DREAM_MEMORY: memoryRoot } });
	const plan: DreamPlan = { id: "tidy-1", dir: runDir, outDir: join(runDir, "out"), digestDir: join(runDir, "digests"), entries: [], batches: [], waiting: 0, bytes: 0 };
	const filed = (name: string) => {
		const parsed = parseCandidate(readFileSync(join(memoryRoot, "candidates", "mc-fel", name), "utf8"));
		assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
		return parsed.candidate;
	};
	const file = () => fileCandidates(plan, config, new Date("2026-12-11T12:00:00"));
	return { files, file, filed, memoryRoot };
}

const tidy = (lines: string[], body = "") => `---\n${lines.join("\n")}\norigin: tidy\nrationale: R.\n---\n${body}`;

test("tidy candidates are filed with the hashes of the notes and ideas they change", async () => {
	const t = setup({
		"merge-claims.md": tidy(["action: merge", "sources:", "  - notes/core/check-evidence.md", "  - notes/core/verify-claims.md", "basis:", "  - notes/core/check-evidence.md", "  - notes/core/verify-claims.md"], CORE_A),
		"merge-pi-lens.md": tidy(
			["action: idea-revise", "file: ideas/pi-lens-read-widening.md", "absorbs:", "  - ideas/pi-lens-hash-context.md", "target: extension", "name: pi-lens", "change: revise", 'upstream: "true"', "basis:", "  - ideas/pi-lens-read-widening.md", "  - ideas/pi-lens-hash-context.md"],
			IDEA.body,
		),
		"close-hash.md": tidy(["action: idea-close", "file: ideas/pi-lens-hash-context.md", "close: done", "basis:", "  - ideas/pi-lens-hash-context.md"]),
	});
	const result = await t.file();
	assert.deepEqual(result.dropped, []);
	assert.deepEqual(result.filed, ["candidates/mc-fel/2026-12-11-close-hash.md", "candidates/mc-fel/2026-12-11-merge-claims.md", "candidates/mc-fel/2026-12-11-merge-pi-lens.md"]);
	assert.deepEqual(t.filed("2026-12-11-merge-claims.md").sources, [
		{ path: "notes/core/check-evidence.md", sha256: sha256(t.files.a) },
		{ path: "notes/core/verify-claims.md", sha256: sha256(t.files.b) },
	]);
	const revise = t.filed("2026-12-11-merge-pi-lens.md");
	assert.equal(revise.fileSha256, sha256(t.files.read));
	assert.deepEqual(revise.absorbs, [{ path: "ideas/pi-lens-hash-context.md", sha256: sha256(t.files.hash) }]);
	assert.equal(t.filed("2026-12-11-close-hash.md").fileSha256, sha256(t.files.hash));
});

test("a note split off by tidy starts with its basis notes' seen lines; a revise may move a note to another kind", async () => {
	const situational = "---\nkind: situational\nwhen: before stating a claim\nstatus: active\nupdated: 2026-12-11\n---\nVerify it first.\n";
	const t = setup({
		"split-claims.md": tidy(["action: new", "basis:", "  - notes/core/verify-claims.md"], situational),
		"move-evidence.md": tidy(["action: revise", "target: notes/core/check-evidence.md", "basis:", "  - notes/core/check-evidence.md"], situational),
	});
	const result = await t.file();
	assert.deepEqual(result.dropped, []);
	assert.deepEqual(t.filed("2026-12-11-split-claims.md").note?.seen, ["mc-fel 2026-12-02 s-2"]);
	const moved = t.filed("2026-12-11-move-evidence.md");
	assert.equal(moved.target, "notes/core/check-evidence.md");
	assert.equal(moved.note?.kind, "situational");
	assert.deepEqual(moved.note?.seen, ["mc-fel 2026-12-01 s-1"], "a tidy revise keeps the note's own lines and adds none");
});

test("tidy candidates whose basis or idea does not hold are dropped with the reason", async () => {
	const t = setup({
		"ghost-basis.md": tidy(["action: retire", "target: notes/core/check-evidence.md", "basis:", "  - notes/core/gone.md"]),
		"absorb-built.md": tidy(
			["action: idea-revise", "file: ideas/pi-lens-read-widening.md", "absorbs:", "  - ideas/pi-lens-built.md", "target: extension", "name: pi-lens", "change: revise", 'upstream: "true"', "basis:", "  - ideas/pi-lens-built.md"],
			IDEA.body,
		),
		"close-missing.md": tidy(["action: idea-close", "file: ideas/missing.md", "close: dropped", "basis:", "  - ideas/pi-lens-read-widening.md"]),
	});
	const result = await t.file();
	assert.deepEqual(
		result.dropped.map((d) => [d.file, d.reason]),
		[
			["absorb-built.md", "ideas/pi-lens-built.md is built; only open ideas can be revised, absorbed or closed"],
			["close-missing.md", "ideas/missing.md does not exist"],
			["ghost-basis.md", "basis cites notes/core/gone.md, which the memory does not have"],
		],
	);
	assert.deepEqual(result.filed, []);
});

test("a revise that would move a note onto an existing one is dropped", async () => {
	const asSituationalVerify = "---\nkind: situational\nwhen: before stating a claim\nstatus: active\nupdated: 2026-12-11\n---\nVerify.\n";
	const t = setup({ "onto.md": tidy(["action: revise", "target: notes/core/verify-claims.md", "basis:", "  - notes/core/verify-claims.md"], asSituationalVerify) });
	mkdirSync(join(dirname(t.memoryRoot), "run", "notes", "situational"), { recursive: true });
	writeFileSync(join(dirname(t.memoryRoot), "run", "notes", "situational", "verify-claims.md"), asSituationalVerify);
	const result = await t.file();
	assert.deepEqual(result.dropped.map((d) => d.reason), ["notes/situational/verify-claims.md already exists; propose a merge instead"]);
});

/** A memory root with the ideas and notes a tidy candidate touches, and /dream-review over it. */
function reviewSetup() {
	const root = tempRoot();
	const memoryRoot = join(root, "memory");
	const write = (path: string, text: string) => {
		mkdirSync(dirname(join(memoryRoot, path)), { recursive: true });
		writeFileSync(join(memoryRoot, path), text);
		return text;
	};
	const read = (path: string) => readFileSync(join(memoryRoot, path), "utf8");
	const review = async (respond: Responder[]) => {
		const pi = fakePi();
		createDreamExtension({ agentDir: join(root, "agent"), home: root, hostname: "mc-fel", env: { PI_DREAM_MEMORY: memoryRoot }, now: () => new Date("2026-12-11T12:00:00Z") }).extension(pi.api);
		const session = fakeCtx({ cwd: root, respond });
		await pi.command("dream-review", "", session.ctx);
		return session;
	};
	const outcomes = () => read("outcomes/mc-fel.jsonl").trim().split("\n").map((l) => JSON.parse(l));
	return { write, read, review, outcomes };
}

const READ_IDEA = serializeIdeaFile({ status: "open", idea: IDEA, seen: ["mc-fel 2026-12-03 s-3"], created: "2026-12-03" });
const HASH_IDEA = serializeIdeaFile({ status: "open", idea: { ...IDEA, body: "## Problem\nHashes go stale.\n" }, seen: ["mc-fel 2026-12-04 s-4"] });
const MERGED: Idea = { ...IDEA, body: "## Problem\nReads widen and hashes go stale.\n## Change\nOne fix.\n## Check\nBoth gone.\n" };
const titleOf = (d: Dialog) => (d.method === "select" ? d.title : "");

test("approving an idea-revise rewrites the idea, merges seen lines and closes the ideas it absorbs", async () => {
	const t = reviewSetup();
	t.write("ideas/pi-lens-read-widening.md", READ_IDEA);
	t.write("ideas/pi-lens-hash-context.md", HASH_IDEA);
	t.write(
		"candidates/mc-fel/2026-12-11-merge-pi-lens.md",
		serializeCandidate({
			action: "idea-revise",
			file: "ideas/pi-lens-read-widening.md",
			fileSha256: sha256(READ_IDEA),
			absorbs: [{ path: "ideas/pi-lens-hash-context.md", sha256: sha256(HASH_IDEA) }],
			idea: MERGED,
			origin: "tidy",
			basis: ["ideas/pi-lens-read-widening.md", "ideas/pi-lens-hash-context.md"],
			evidence: [],
			rationale: "One pi-lens change settles both.",
		}),
	);
	const s = await t.review([
		(d) => {
			assert.deepEqual(d.method === "select" ? d.options : [], ["Approve", "Edit", "Reject", "Skip"]);
			assert.match(titleOf(d), /idea-revise ideas\/pi-lens-read-widening\.md\nRationale: One pi-lens change settles both\.\nBasis \(tidy, from the memory itself\):\n- ideas\/pi-lens-read-widening\.md\n- ideas\/pi-lens-hash-context\.md/);
			assert.match(titleOf(d), /Diff against ideas\/pi-lens-read-widening\.md:[\s\S]*- Reads widen\.\n\+ Reads widen and hashes go stale\./);
			assert.match(titleOf(d), /Absorbs, each closed as merged into ideas\/pi-lens-read-widening\.md:\n- ideas\/pi-lens-hash-context\.md: revise extension pi-lens \(upstream\)\n {4}## Problem\n {4}Hashes go stale\./);
			return "Approve";
		},
	]);
	assert.deepEqual(parseIdeaFile(t.read("ideas/pi-lens-read-widening.md")), {
		ok: true,
		file: { status: "open", idea: MERGED, seen: ["mc-fel 2026-12-03 s-3", "mc-fel 2026-12-04 s-4"], created: "2026-12-03", updated: "2026-12-11" },
	});
	const absorbed = parseIdeaFile(t.read("ideas/pi-lens-hash-context.md"));
	assert.ok(absorbed.ok && absorbed.file.status === "dropped" && absorbed.file.reason === "merged into ideas/pi-lens-read-widening.md");
	assert.deepEqual(t.outcomes(), [
		{ date: "2026-12-11", source: "ideas", outcome: "dropped", kind: "idea", action: "idea", subject: "pi-lens-hash-context", reason: "merged into ideas/pi-lens-read-widening.md", by: "user" },
		{ date: "2026-12-11", source: "review", outcome: "approved", kind: "idea", action: "idea-revise", subject: "merge-pi-lens" },
	]);
	assert.match(s.notifications.map((n) => n.message).join("\n"), /revised ideas\/pi-lens-read-widening\.md; closed ideas\/pi-lens-hash-context\.md as merged into it\./);
});

test("approving an idea-close closes it with the rationale; an idea no longer open can only be rejected or skipped", async () => {
	const t = reviewSetup();
	t.write("ideas/pi-lens-hash-context.md", HASH_IDEA);
	const close = (name: string, file: string) =>
		t.write(`candidates/mc-fel/${name}`, serializeCandidate({ action: "idea-close", file, close: "done", origin: "tidy", basis: [file], evidence: [], rationale: "The read fix covers it." }));
	close("2026-12-11-close-hash.md", "ideas/pi-lens-hash-context.md");
	close("2026-12-11-close-gone.md", "ideas/gone.md");
	await t.review([
		(d) => {
			assert.match(titleOf(d), /ideas\/gone\.md \[gone: ideas\/gone\.md is missing or no longer open\]/);
			assert.deepEqual(d.method === "select" ? d.options : [], ["Reject", "Skip"]);
			return "Skip";
		},
		(d) => {
			assert.match(titleOf(d), /Closes ideas\/pi-lens-hash-context\.md as done, with the rationale as the reason:\nrevise extension pi-lens \(upstream\)\n\n## Problem\nHashes go stale\./);
			assert.deepEqual(d.method === "select" ? d.options : [], ["Approve", "Reject", "Skip"]);
			return "Approve";
		},
	]);
	const closed = parseIdeaFile(t.read("ideas/pi-lens-hash-context.md"));
	assert.ok(closed.ok && closed.file.status === "done" && closed.file.reason === "The read fix covers it.");
});

test("approving a revise that changes a note's kind writes it at the new path and retires the old one", async () => {
	const t = reviewSetup();
	t.write("notes/core/check-evidence.md", CORE_A);
	const moved = { kind: "situational" as const, when: "before stating a claim", status: "active" as const, seen: ["mc-fel 2026-12-01 s-1"], extra: {}, body: "Check the evidence before claiming.\n" };
	t.write(
		"candidates/mc-fel/2026-12-11-move-evidence.md",
		serializeCandidate({ action: "revise", target: "notes/core/check-evidence.md", targetSha256: sha256(CORE_A), note: moved, origin: "tidy", basis: ["notes/core/check-evidence.md"], evidence: [], rationale: "It applies only before claims." }),
	);
	await t.review([
		(d) => {
			assert.match(titleOf(d), /revise notes\/core\/check-evidence\.md \(moves to notes\/situational\/check-evidence\.md; the old note is retired\)/);
			return "Approve";
		},
	]);
	assert.match(t.read("notes/situational/check-evidence.md"), /^---\nkind: situational\nwhen: before stating a claim\nstatus: active\n/);
	assert.match(t.read("notes/core/check-evidence.md"), /status: retired/);
});

test("an idea split off by tidy starts with the seen lines of the ideas in its basis", async () => {
	const t = reviewSetup();
	t.write("ideas/pi-lens-read-widening.md", READ_IDEA);
	t.write(
		"candidates/mc-fel/2026-12-11-split-read.md",
		serializeCandidate({ action: "idea", idea: { ...IDEA, body: "## Problem\nThe split part.\n" }, origin: "tidy", basis: ["ideas/pi-lens-read-widening.md"], evidence: [], rationale: "Split from the read idea." }),
	);
	await t.review([() => "Approve"]);
	const split = parseIdeaFile(t.read("ideas/split-read.md"));
	assert.ok(split.ok);
	assert.deepEqual(split.file.seen, ["mc-fel 2026-12-03 s-3"]);
});

/** The idea-revise candidate that merges the two pi-lens ideas, as filing leaves it. */
function mergeCandidate(t: ReturnType<typeof reviewSetup>, name: string): void {
	t.write(
		`candidates/mc-fel/${name}`,
		serializeCandidate({
			action: "idea-revise",
			file: "ideas/pi-lens-read-widening.md",
			fileSha256: sha256(READ_IDEA),
			absorbs: [{ path: "ideas/pi-lens-hash-context.md", sha256: sha256(HASH_IDEA) }],
			idea: MERGED,
			origin: "tidy",
			basis: ["ideas/pi-lens-read-widening.md", "ideas/pi-lens-hash-context.md"],
			evidence: [],
			rationale: "One pi-lens change settles both.",
		}),
	);
}

const editor = (answer: (prefill: string) => string | undefined): Responder => (d) => {
	assert.equal(d.method, "editor");
	return answer((d as { prefill: string }).prefill);
};

test("editing an idea-revise: a cancelled or invalid edit shows the candidate again; a valid one approves the edited idea", async () => {
	const t = reviewSetup();
	t.write("ideas/pi-lens-read-widening.md", READ_IDEA);
	t.write("ideas/pi-lens-hash-context.md", HASH_IDEA);
	mergeCandidate(t, "2026-12-11-merge-pi-lens.md");
	const s = await t.review([
		() => "Edit",
		editor(() => undefined),
		() => "Edit",
		editor(() => "not an idea"),
		() => "Edit",
		editor((prefill) => prefill.replace("One fix.", "One careful fix.")),
	]);
	assert.match(s.notifications.map((n) => n.message).join("\n"), /the edited idea is invalid \(frontmatter: missing --- block at the start\); nothing written\./);
	const revised = parseIdeaFile(t.read("ideas/pi-lens-read-widening.md"));
	assert.ok(revised.ok && revised.file.idea.body === "## Problem\nReads widen and hashes go stale.\n## Change\nOne careful fix.\n## Check\nBoth gone.\n", t.read("ideas/pi-lens-read-widening.md"));
	assert.deepEqual(t.outcomes().at(-1), { date: "2026-12-11", source: "review", outcome: "approved", kind: "idea", action: "idea-revise", subject: "merge-pi-lens", edits: ["body reworded"] });
});

test("an idea-revise can be skipped, which keeps it pending, or rejected, which files it in rejected/ and changes no idea", async () => {
	const t = reviewSetup();
	t.write("ideas/pi-lens-read-widening.md", READ_IDEA);
	t.write("ideas/pi-lens-hash-context.md", HASH_IDEA);
	mergeCandidate(t, "2026-12-11-merge-pi-lens.md");
	await t.review([() => "Skip"]);
	assert.ok(t.read("candidates/mc-fel/2026-12-11-merge-pi-lens.md"));
	await t.review([() => "Reject", () => "duplicate"]);
	assert.match(t.read("rejected/2026-12-11-merge-pi-lens.md"), /^---\naction: idea-revise\n[\s\S]*reason: duplicate\n/);
	assert.equal(t.read("ideas/pi-lens-read-widening.md"), READ_IDEA);
	assert.equal(t.read("ideas/pi-lens-hash-context.md"), HASH_IDEA);
	assert.deepEqual(
		t.outcomes().map((e) => [e.outcome, e.reason]),
		[
			["skipped", undefined],
			["rejected", "duplicate"],
		],
	);
});

test("a revise that would move a note onto one written since the dream is refused; nothing changes", async () => {
	const t = reviewSetup();
	t.write("notes/core/check-evidence.md", CORE_A);
	const taken = t.write("notes/situational/check-evidence.md", "---\nkind: situational\nwhen: before a claim\nstatus: active\n---\nAlready here.\n");
	const moved = { kind: "situational" as const, when: "before stating a claim", status: "active" as const, seen: [], extra: {}, body: "Check the evidence before claiming.\n" };
	t.write(
		"candidates/mc-fel/2026-12-11-move-evidence.md",
		serializeCandidate({ action: "revise", target: "notes/core/check-evidence.md", targetSha256: sha256(CORE_A), note: moved, origin: "tidy", basis: ["notes/core/check-evidence.md"], evidence: [], rationale: "It applies only before claims." }),
	);
	const s = await t.review([() => "Approve"]);
	assert.match(s.notifications.map((n) => n.message).join("\n"), /notes\/situational\/check-evidence\.md exists already; nothing written\./);
	assert.equal(t.read("notes/situational/check-evidence.md"), taken);
	assert.equal(t.read("notes/core/check-evidence.md"), CORE_A);
	assert.ok(t.read("candidates/mc-fel/2026-12-11-move-evidence.md"));
});
