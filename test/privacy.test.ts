import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureLayout, loadConfig } from "../src/core/config.ts";
import { createDreamExtension } from "../src/extension.ts";
import { ideaRel } from "../src/ideas/store.ts";
import { serializeCandidate } from "../src/core/candidate.ts";
import { sha256 } from "../src/core/files.ts";
import { inMemory, memoriesOf, memoryFile, notePathBeside, pathKind, privacyOrder, rootFor, rootOf, validBasisPath, validIdeaPath, validNotePath } from "../src/core/memory.ts";
import { sessionPrivacy } from "../src/core/privacy.ts";
import { type Dialog, fakeCtx, fakePi, type Responder, tempRoot } from "./helpers.ts";

test("a session is private inside a private path unless a public path at least as specific holds it", () => {
	const root = realpathSync(tempRoot());
	const work = join(root, "github", "work");
	for (const dir of ["oss", "internal", "skills/pi-progress"]) mkdirSync(join(work, dir), { recursive: true });
	mkdirSync(join(root, "github", "Felixoid", "pi-dream"), { recursive: true });
	symlinkSync(join(work, "internal"), join(root, "linked-private"));
	const config = { privatePaths: [work], publicPaths: [join(work, "oss")] };
	const cases: Array<[string | undefined, string]> = [
		[join(work, "internal"), "private"],
		[join(work, "skills", "pi-progress"), "private"],
		[work, "private"],
		[join(work, "oss"), "shared"],
		[join(work, "oss", "src", "lib"), "shared"],
		[join(root, "github", "Felixoid", "pi-dream"), "shared"],
		[join(root, "linked-private"), "private"],
		[undefined, "shared"],
	];
	for (const [cwd, expected] of cases) assert.equal(sessionPrivacy(cwd, config), expected, cwd ?? "no cwd");
	assert.equal(sessionPrivacy(join(work, "oss"), { privatePaths: [work, join(work, "oss")], publicPaths: [join(work, "oss")] }), "shared", "the same folder in both lists is public");
	assert.equal(sessionPrivacy(join(work, "oss", "x"), { privatePaths: [join(work, "oss", "x")], publicPaths: [join(work, "oss")] }), "private", "a deeper private path wins over a shallower public one");
	assert.equal(sessionPrivacy(join(work, "oss"), { privatePaths: [], publicPaths: [] }), "shared");
});

function settings(values: Record<string, unknown>, env: Record<string, string> = {}) {
	const root = realpathSync(tempRoot());
	const dreamDir = join(root, "dreams");
	mkdirSync(dreamDir, { recursive: true });
	writeFileSync(join(dreamDir, "settings.json"), JSON.stringify(values));
	return { root, dreamDir, ...loadConfig({ agentDir: join(root, "agent"), home: root, hostname: "mc-fel", env: { PI_DREAM_DIR: dreamDir, ...env } }) };
}

test("privatePaths, publicPaths and privateMemory come from the settings, with ~ expanded; PI_DREAM_PRIVATE_MEMORY overrides", () => {
	const t = settings({ privatePaths: ["~/github/work"], publicPaths: ["~/github/work/oss"], privateMemory: "~/private-memory" });
	assert.deepEqual(t.warnings, []);
	assert.deepEqual(t.config.privatePaths, [join(t.root, "github", "work")]);
	assert.deepEqual(t.config.publicPaths, [join(t.root, "github", "work", "oss")]);
	assert.equal(t.config.privateMemoryRoot, join(t.root, "private-memory"));
	const env = settings({ privateMemory: "~/private-memory" }, { PI_DREAM_PRIVATE_MEMORY: "/elsewhere/private" });
	assert.equal(env.config.privateMemoryRoot, "/elsewhere/private");
	const plain = settings({});
	assert.equal(plain.config.privateMemoryRoot, join(plain.dreamDir, "private-memory"));
	assert.deepEqual([plain.config.privatePaths, plain.config.publicPaths], [[], []]);
});

test("a bad path list warns and gives none", () => {
	const t = settings({ privatePaths: "~/github", publicPaths: ["", "~/x"] });
	assert.deepEqual(t.config.privatePaths, []);
	assert.deepEqual(t.config.publicPaths, []);
	assert.deepEqual(t.warnings, [`${t.dreamDir}/settings.json: privatePaths must be a list of folders, using none`, `${t.dreamDir}/settings.json: publicPaths must be a list of folders, using none`]);
});

test("the private memory gets its layout once private paths are set, and never inside the shared memory or around it", async () => {
	const none = settings({});
	await ensureLayout(none.config);
	assert.ok(!existsSync(none.config.privateMemoryRoot), "without private paths there is no private memory");
	const t = settings({ privatePaths: ["~/github/work"] });
	await ensureLayout(t.config);
	for (const dir of ["notes/core", "notes/project", "candidates/mc-fel", "rejected", "ideas"]) assert.ok(existsSync(join(t.config.privateMemoryRoot, dir)), dir);
	const inside = settings({ privatePaths: ["~/w"] }, { PI_DREAM_MEMORY: "~/shared", PI_DREAM_PRIVATE_MEMORY: "~/shared/private" });
	await assert.rejects(ensureLayout(inside.config), /private memory \S+\/shared\/private is inside the shared memory \S+\/shared, which syncs; move it out with privateMemory or PI_DREAM_PRIVATE_MEMORY/);
	const around = settings({ privatePaths: ["~/w"] }, { PI_DREAM_MEMORY: "~/private/shared", PI_DREAM_PRIVATE_MEMORY: "~/private" });
	mkdirSync(join(around.root, "private"));
	await assert.rejects(ensureLayout(around.config), /the shared memory \S+\/private\/shared is inside the private memory \S+\/private; keep them apart/);
});

test("a private/ path names the same file in the private memory, and keeps its kind", () => {
	const memories = { shared: "/shared", private: "/priv" };
	assert.equal(memoryFile(memories, "notes/core/a.md"), "/shared/notes/core/a.md");
	assert.equal(memoryFile(memories, "private/notes/project/a.md"), "/priv/notes/project/a.md");
	assert.throws(() => memoryFile({ shared: "/shared" }, "private/ideas/x.md"), /private\/ideas\/x\.md is in the private memory, but no privatePaths are set/);
	assert.ok(validNotePath("private/notes/project/a.md") && validIdeaPath("private/ideas/x.md") && validBasisPath("private/rejected/r.md"));
	assert.ok(!validNotePath("private/../notes/a.md") && !validNotePath("private/private/notes/a.md"));
	assert.equal(pathKind("private/notes/situational/a.md"), "situational");
	assert.equal(notePathBeside({ kind: "project" }, "private/notes/core/a.md"), "private/notes/project/a.md");
	assert.equal(notePathBeside({ kind: "core" }, "notes/situational/a.md"), "notes/core/a.md");
	assert.equal(inMemory("private/ideas/x.md", false), "ideas/x.md");
	assert.equal(inMemory("ideas/x.md", true), "private/ideas/x.md");
	assert.deepEqual(memoriesOf({ memoryRoot: "/s", privateMemoryRoot: "/p", privatePaths: [] }), { shared: "/s" });
	assert.deepEqual(memoriesOf({ memoryRoot: "/s", privateMemoryRoot: "/p", privatePaths: ["/w"] }), { shared: "/s", private: "/p" });
});

/** /dream-review and /dream-ideas over a shared and a private memory, with private paths set. */
function memoriesSetup() {
	const root = realpathSync(tempRoot());
	const shared = join(root, "memory");
	const own = join(root, "private-memory");
	const agentDir = join(root, "agent");
	mkdirSync(join(agentDir, "dreams"), { recursive: true });
	writeFileSync(join(agentDir, "dreams", "settings.json"), JSON.stringify({ privatePaths: ["~/work"] }));
	const write = (base: string, path: string, text: string) => {
		mkdirSync(dirname(join(base, path)), { recursive: true });
		writeFileSync(join(base, path), text);
	};
	const command = async (name: string, respond: Responder[]) => {
		const pi = fakePi();
		createDreamExtension({ agentDir, home: root, hostname: "mc-fel", env: { PI_DREAM_MEMORY: shared, PI_DREAM_PRIVATE_MEMORY: own }, now: () => new Date("2026-12-11T12:00:00Z") }).extension(pi.api);
		const session = fakeCtx({ cwd: root, respond });
		await pi.command(name, "", session.ctx);
		return session;
	};
	const events = (base: string) => (existsSync(join(base, "outcomes", "mc-fel.jsonl")) ? readFileSync(join(base, "outcomes", "mc-fel.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
	return { root, shared, own, write, command, events };
}

const LESSON = { kind: "core" as const, status: "active" as const, seen: ["mc-fel 2026-12-10 5e550000-0000-0000-0000-000000000001"], extra: {}, body: "A lesson from work.\n" };
const EV = [{ host: "mc-fel", date: "2026-12-10", session: "5e550000-0000-0000-0000-000000000001", entry: "u1", paraphrase: "the user redirected the dry run" }];
const optionsOf = (d: Dialog) => (d.method === "select" ? d.options : []);

test("a private candidate says so in review; Approve writes into the private memory and logs there", async () => {
	const t = memoriesSetup();
	t.write(t.own, "candidates/mc-fel/2026-12-11-lesson.md", serializeCandidate({ action: "new", target: "private/notes/core/lesson.md", note: LESSON, evidence: EV, rationale: "Seen at work." }));
	await t.command("dream-review", [
		(d) => {
			assert.match(d.method === "select" ? d.title : "", /^Review 1 of 1: private\/candidates\/mc-fel\/2026-12-11-lesson\.md\nPrivate: it rests on private sessions or files/);
			assert.deepEqual(optionsOf(d), ["Approve to shared", "Approve", "Edit", "Reject", "Skip"], "a general lesson offers the shared memory first");
			return "Approve";
		},
	]);
	assert.match(readFileSync(join(t.own, "notes", "core", "lesson.md"), "utf8"), /A lesson from work\./);
	assert.ok(!existsSync(join(t.shared, "notes", "core", "lesson.md")));
	assert.deepEqual(t.events(t.own).map((e) => [e.outcome, e.subject]), [["approved", "lesson"]]);
	assert.deepEqual(t.events(t.shared), []);
});

test("a private project note offers Approve, which keeps it private, first", async () => {
	const t = memoriesSetup();
	const projectNote = { ...LESSON, kind: "project" as const, projects: ["github.com/o/r"], when: "at work" };
	t.write(t.own, "candidates/mc-fel/2026-12-11-work.md", serializeCandidate({ action: "new", target: "private/notes/project/work.md", note: projectNote, evidence: EV, rationale: "Seen at work." }));
	await t.command("dream-review", [
		(d) => {
			assert.deepEqual(optionsOf(d), ["Approve", "Approve to shared", "Edit", "Reject", "Skip"]);
			return "Skip";
		},
	]);
});

test("Approve to shared writes a private lesson into the shared memory, without its evidence", async () => {
	const t = memoriesSetup();
	t.write(t.own, "candidates/mc-fel/2026-12-11-lesson.md", serializeCandidate({ action: "new", target: "private/notes/core/lesson.md", note: LESSON, evidence: EV, rationale: "Seen at work." }));
	await t.command("dream-review", [() => "Approve to shared"]);
	const note = readFileSync(join(t.shared, "notes", "core", "lesson.md"), "utf8");
	assert.match(note, /A lesson from work\./);
	assert.doesNotMatch(note, /redirected the dry run/, "the paraphrased evidence stays private");
	assert.ok(!existsSync(join(t.own, "notes", "core", "lesson.md")));
	assert.ok(!existsSync(join(t.own, "candidates", "mc-fel", "2026-12-11-lesson.md")));
	assert.deepEqual(t.events(t.own).map((e) => [e.outcome, e.reason]), [["approved", "approved to shared"]]);
});

test("a private candidate that rewrites a shared note asks first; rejecting files it in the private rejected/", async () => {
	const t = memoriesSetup();
	const sharedNote = "---\nkind: core\nstatus: active\n---\nShared lesson.\n";
	t.write(t.shared, "notes/core/shared.md", sharedNote);
	t.write(t.own, "candidates/mc-fel/2026-12-11-revise.md", serializeCandidate({ action: "revise", target: "notes/core/shared.md", targetSha256: sha256(sharedNote), note: { ...LESSON, body: "Rewritten from work.\n" }, evidence: EV, rationale: "Work shows more." }));
	await t.command("dream-review", [
		() => "Approve",
		(d) => {
			assert.equal(d.method === "confirm" ? d.title : "", "Change a shared note?");
			assert.match(d.method === "confirm" ? d.message : "", /rewrites notes\/core\/shared\.md in the shared memory, which syncs/);
			return false;
		},
		() => "Reject",
		() => "wrong",
	]);
	assert.equal(readFileSync(join(t.shared, "notes", "core", "shared.md"), "utf8"), sharedNote);
	assert.deepEqual(readdirSync(join(t.own, "rejected")), ["2026-12-11-revise.md"]);
	assert.deepEqual(readdirSync(join(t.shared, "rejected")), []);
});

test("a private idea lands in the private ideas/, and /dream-ideas lists it by its private path", async () => {
	const t = memoriesSetup();
	const idea = { target: "skill" as const, name: "work-logs", change: "revise" as const, upstream: true, body: "## Problem\nSchema unknown.\n" };
	t.write(t.own, "candidates/mc-fel/2026-12-11-work-logs.md", serializeCandidate({ action: "idea", idea, evidence: EV, rationale: "Seen at work." }));
	await t.command("dream-review", [() => "Approve"]);
	assert.deepEqual(readdirSync(join(t.own, "ideas")), ["work-logs.md"]);
	assert.ok(!existsSync(join(t.shared, "ideas", "work-logs.md")));
	await t.command("dream-ideas", [
		(d) => {
			assert.deepEqual(optionsOf(d), ["revise skill work-logs (upstream) (private/ideas/work-logs.md)"]);
			return undefined;
		},
	]);
});

test("an agent can name a private idea by its full path, its private/ path or its slug", () => {
	const root = realpathSync(tempRoot());
	const memories = { shared: join(root, "memory"), private: join(root, "private-memory") };
	mkdirSync(join(memories.shared, "ideas"), { recursive: true });
	mkdirSync(join(memories.private, "ideas"), { recursive: true });
	writeFileSync(join(memories.shared, "ideas", "shared.md"), "x");
	writeFileSync(join(memories.private, "ideas", "work-logs.md"), "x");
	assert.equal(ideaRel(memories, join(memories.private, "ideas", "work-logs.md")), "private/ideas/work-logs.md");
	assert.equal(ideaRel(memories, "private/ideas/work-logs.md"), "private/ideas/work-logs.md");
	assert.equal(ideaRel(memories, "work-logs"), "private/ideas/work-logs.md");
	assert.equal(ideaRel(memories, "shared"), "ideas/shared.md");
	assert.equal(ideaRel(memories, join(memories.shared, "ideas", "shared.md")), "ideas/shared.md");
	assert.equal(ideaRel(memories, join(root, "elsewhere", "x.md")), undefined);
	assert.equal(ideaRel({ shared: memories.shared }, "private/ideas/work-logs.md"), "private/ideas/work-logs.md", "the caller then finds no private memory");
});

test("both memories are walked shared first; a private result falls back to the shared memory when there is no private one", () => {
	const both = { shared: "/mem", private: "/own" };
	const sharedOnly = { shared: "/mem" };
	assert.deepEqual(privacyOrder(both), [false, true]);
	assert.deepEqual(privacyOrder(sharedOnly), [false]);
	assert.equal(rootFor(both, true), "/own");
	assert.equal(rootFor(both, false), "/mem");
	assert.equal(rootFor(sharedOnly, true), "/mem");
	assert.equal(rootOf(both, "private/ideas/x.md"), "/own");
	assert.equal(rootOf(both, "ideas/x.md"), "/mem");
	assert.equal(rootOf(sharedOnly, "private/ideas/x.md"), "/mem");
});

test("Approve to shared refuses a lesson whose note exists in the shared memory already; the candidate stays", async () => {
	const t = memoriesSetup();
	t.write(t.own, "candidates/mc-fel/2026-12-11-lesson.md", serializeCandidate({ action: "new", target: "private/notes/core/lesson.md", note: LESSON, evidence: EV, rationale: "Seen at work." }));
	t.write(t.shared, "notes/core/lesson.md", "---\nkind: core\nstatus: active\n---\nThe shared lesson.\n");
	const s = await t.command("dream-review", [() => "Approve to shared"]);
	assert.match(s.notifications.map((n) => n.message).join("\n"), /notes\/core\/lesson\.md exists in the shared memory already; nothing written\./);
	assert.equal(readFileSync(join(t.shared, "notes", "core", "lesson.md"), "utf8"), "---\nkind: core\nstatus: active\n---\nThe shared lesson.\n");
	assert.ok(existsSync(join(t.own, "candidates", "mc-fel", "2026-12-11-lesson.md")));
	assert.deepEqual(t.events(t.own), []);
});
