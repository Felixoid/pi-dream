import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type Installers, resolveBuilderExtensions } from "./builder-extensions.ts";
import { resolveCheck, runCheck } from "./build-check.ts";
import { type DreamConfig, rulesFile } from "./config.ts";
import { applyCopy, prepareCopy, writeChangeDiff } from "./copy.ts";
import { localDate } from "./dream.ts";
import { prepareCheckout, useCheckout, type Worktree } from "./checkout.ts";
import type { BuildCheck, IdeaBuild } from "./format.ts";
import { type IdeaEntry, markBuildFailed, markBuilt, markRevised } from "./ideas.ts";
import { memoriesOf } from "./memory.ts";
import { git } from "./project.ts";
import { builderPrompt, builderRetryTask, builderReviseTask, builderTask, type InlinedFile } from "./prompt.ts";
import { ideaTitle } from "./review.ts";
import type { BuildTarget } from "./targets.ts";
import { type PiEvent, spawnPi, type Worker } from "./worker.ts";

const execFileAsync = promisify(execFile);
const GUARD = fileURLToPath(new URL("./builder-guard.ts", import.meta.url));
const ROUNDS = 2;
/** How much of a failing check's output the second round gets in its task; the full log is a file away. */
const TAIL_LINES = 100;
const COMMIT_TIMEOUT_MS = 60_000;
const CANCELLED = "the build was cancelled";
const LEGACY_UNSET = new Set(["none", "pi's default"]);

export interface BuildRequest {
	entry: IdeaEntry;
	target: BuildTarget;
	/** Other open ideas for the same target and name. */
	related: readonly IdeaEntry[];
	config: DreamConfig;
	now: Date;
	/** `--in`: a checkout the user prepared, instead of a new worktree. */
	in?: string;
	/** `--base`: the commit a new worktree starts from; HEAD by default. */
	base?: string;
	model?: string;
	thinking?: string;
	/** pi's package installers; the cache writes its output to the log it gets. */
	installers: (log: string) => Installers;
	env: Record<string, string | undefined>;
	onProgress?: (progress: BuildProgress) => void;
}

/** What a running build is doing, for the widget and the status line. */
export interface BuildProgress {
	phase: "preparing" | "building" | "checking" | "landing";
	round?: number;
	/** The builder's latest tool call, such as `edit AGENTS.md`. */
	tool?: string;
}

const TOOL_LINE = 80;

/** A tool call as one short line: its name and the path or command it works on. */
export function toolLine(event: PiEvent): string | undefined {
	if (event.type !== "tool_execution_start" || typeof event.toolName !== "string") return undefined;
	const args = (event.args ?? {}) as { path?: unknown; command?: unknown; pattern?: unknown };
	const subject = [args.path, args.command, args.pattern].find((v): v is string => typeof v === "string") ?? "";
	const line = `${event.toolName} ${subject.replace(/\s+/g, " ")}`.trim();
	return line.length > TOOL_LINE ? `${line.slice(0, TOOL_LINE - 1)}…` : line;
}

export type BuildResult =
	/** Nothing ran and the idea is untouched: a bad base, a missing context file, an extension that would not install. */
	| { status: "not-started"; error: string }
	/** `recorded` is false when the idea file changed during the build and was left as it is. */
	| { status: "built"; folder: string; build: IdeaBuild; rounds: number; summary: string; recorded: boolean }
	| { status: "failed"; folder: string; reason: string; recorded: boolean };

export interface BuildRun {
	done: Promise<BuildResult>;
	cancel(): void;
}

/** Where the build works: a worktree of the target's repository, or a copy of its unit. */
type Checkout = { kind: "worktree"; worktree: Worktree } | { kind: "copy"; checkout: string };

const checkoutDir = (c: Checkout) => (c.kind === "worktree" ? c.worktree.checkout : c.checkout);

class NotStarted extends Error {}

function buildId(now: Date, slug: string): string {
	return `${now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}-${slug}`;
}

async function writeManifest(folder: string, fields: Record<string, unknown>): Promise<void> {
	const file = join(folder, "run.json");
	const previous = existsSync(file) ? (JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>) : {};
	await writeFile(file, `${JSON.stringify({ ...previous, ...fields }, null, 2)}\n`);
}

/** The target file as the prompt names it: relative to the checkout root. */
function targetInCheckout(target: BuildTarget): string {
	if (target.repo) return relative(target.repo, target.path);
	if (!statSync(target.unit).isDirectory()) return basename(target.unit);
	return relative(target.unit, target.path) || ".";
}

async function makeCheckout(request: BuildRequest, folder: string, slug: string): Promise<Checkout> {
	const { target } = request;
	try {
		if (request.in) {
			if (!target.repo) throw new Error(`--in needs a target in a git repository; ${target.unit} is not in one`);
			return { kind: "worktree", worktree: await useCheckout(request.in, relative(target.repo, target.path)) };
		}
		if (target.repo) return { kind: "worktree", worktree: await prepareCheckout({ repo: target.repo, slug, folder, ...(request.base ? { base: request.base } : {}) }) };
		if (request.base) throw new Error(`--base needs a target in a git repository; ${target.unit} is not in one`);
		return { kind: "copy", checkout: (await prepareCopy({ unit: target.unit, folder })).checkout };
	} catch (error) {
		throw new NotStarted((error as Error).message);
	}
}

async function readContextFiles(paths: readonly string[]): Promise<InlinedFile[]> {
	const files: InlinedFile[] = [];
	for (const file of paths) {
		const text = await readFile(file, "utf8").catch(() => undefined);
		if (text === undefined) throw new NotStarted(`builder context file ${file} cannot be read`);
		files.push({ file, text });
	}
	return files;
}

/** The checkout root's own rules; a copied single file is the user's AGENTS.md itself, never the repository's. */
async function repoRules(checkout: Checkout, target: BuildTarget): Promise<InlinedFile | undefined> {
	if (checkout.kind === "copy" && !statSync(target.unit).isDirectory()) return undefined;
	const file = rulesFile(checkoutDir(checkout));
	return file ? { file: basename(file), text: await readFile(file, "utf8") } : undefined;
}

/** Whether the build changed anything, and for a worktree whether it is all committed. */
async function changeState(checkout: Checkout, folder: string): Promise<{ changed: boolean; committed: boolean; dirty: boolean }> {
	if (checkout.kind === "copy") return { changed: (await writeChangeDiff(folder)).length > 0, committed: false, dirty: false };
	const { checkout: dir, base } = checkout.worktree;
	const committed = (await git(dir, "rev-parse", "HEAD")) !== base;
	const dirty = (await git(dir, "status", "--porcelain")) !== undefined;
	return { changed: committed || dirty, committed, dirty };
}

/** The text after the reply's last "## Commit message" heading, without code fences. */
export function commitMessage(reply: string): string | undefined {
	const headings = [...reply.matchAll(/^#{1,6}\s*Commit message\s*$/gim)];
	const last = headings.at(-1);
	if (last?.index === undefined) return undefined;
	const text = reply
		.slice(last.index + last[0].length)
		.split("\n")
		.filter((line) => !line.trim().startsWith("```"))
		.join("\n")
		.trim();
	return text || undefined;
}

/** Commits what the worker left, with the user's git config; the reason when git refuses. */
async function commitLeftovers(dir: string, message: string, folder: string, env: Record<string, string | undefined>): Promise<string | undefined> {
	const file = join(folder, "commit-message.txt");
	await writeFile(file, `${message}\n`);
	const options = { timeout: COMMIT_TIMEOUT_MS, env: { ...process.env, ...env } };
	try {
		await execFileAsync("git", ["-C", dir, "add", "-A"], options);
		await execFileAsync("git", ["-C", dir, "commit", "-q", "-F", file], options);
		return undefined;
	} catch (error) {
		const stderr = (error as { stderr?: string }).stderr?.trim();
		return `pi-dream could not commit: ${stderr || (error as Error).message}`;
	}
}

/** What the rounds and the finish need, for a new build or for another round of a built one. */
interface Session {
	folder: string;
	checkout: Checkout;
	extensions: string[];
	prompt: string;
	check?: string;
	/** For a copy: the live file or folder Apply writes. */
	unit: string;
	title: string;
	builder: DreamConfig["builder"];
	env: Record<string, string | undefined>;
	model?: string;
	thinking?: string;
	onProgress?: (progress: BuildProgress) => void;
	control: { cancelled: boolean; stop?: () => void };
}

/**
 * Lands the change when `builder.finish` is commit and the check did not fail: commits what the
 * worker left in a worktree, or applies a copy. A worktree counts as landed when everything is
 * committed, by the worker or by pi-dream.
 */
async function finish(session: Session, summary: string, check: BuildCheck): Promise<{ landed: boolean; note?: string }> {
	const { checkout, folder } = session;
	const lands = session.builder.finish === "commit" && check !== "failed";
	if (checkout.kind === "copy") {
		if (!lands) return { landed: false };
		try {
			await applyCopy(session.unit, folder);
			return { landed: true };
		} catch (error) {
			return { landed: false, note: `pi-dream could not apply the change: ${(error as Error).message}` };
		}
	}
	const before = await changeState(checkout, folder);
	const message = commitMessage(summary) ?? session.title;
	const note = lands && before.dirty ? await commitLeftovers(checkout.worktree.checkout, message, folder, session.env) : undefined;
	const after = await changeState(checkout, folder);
	return { landed: after.committed && !after.dirty, ...(note ? { note } : {}) };
}

function ideaBuild(session: Session, check: BuildCheck, landed: boolean, date: string): IdeaBuild {
	const common = { folder: session.folder, checkout: checkoutDir(session.checkout), check, landed, date };
	if (session.checkout.kind === "copy") return { kind: "copy", ...common, target: session.unit };
	const { repo, branch, base } = session.checkout.worktree;
	return { kind: "worktree", ...common, repo, branch, base };
}

function landedWords(build: IdeaBuild): string {
	if (build.kind === "copy") return build.landed ? "applied" : "not applied";
	return build.landed ? "committed" : "not committed";
}

/** The build folder, the extensions, the checkout and the prompt; a NotStarted error leaves the idea untouched. */
async function prepare(request: BuildRequest, slug: string): Promise<Omit<Session, "control"> | { error: string }> {
	const { config, entry } = request;
	const builder = config.builder;
	const folder = join(config.dreamDir, "builds", buildId(request.now, slug));
	await mkdir(join(config.dreamDir, "builds"), { recursive: true, mode: 0o700 });
	await mkdir(folder, { mode: 0o700 });
	let checkout: Checkout;
	let extensions: string[];
	let context: { repoRules?: InlinedFile; contextFiles: InlinedFile[] };
	try {
		const resolved = await resolveBuilderExtensions(builder.extensions, request.installers(join(folder, "install.log")));
		if (!resolved.ok) throw new NotStarted(resolved.error);
		extensions = [...new Set([...config.workerExtensions, ...resolved.paths])];
		const contextFiles = await readContextFiles(builder.contextFiles);
		checkout = await makeCheckout(request, folder, slug);
		const rules = await repoRules(checkout, request.target);
		context = { contextFiles, ...(rules ? { repoRules: rules } : {}) };
	} catch (error) {
		if (!(error instanceof NotStarted)) throw error;
		// An install log is worth keeping; an empty folder is not.
		if (!existsSync(join(folder, "install.log"))) await rm(folder, { recursive: true, force: true });
		return { error: error.message };
	}
	const dir = checkoutDir(checkout);
	const check = resolveCheck(builder.checks, request.target, dir);
	const prompt = join(folder, "prompt.md");
	await writeFile(
		prompt,
		builderPrompt({
			title: ideaTitle(entry.file.idea),
			body: entry.file.idea.body,
			checkout: dir,
			kind: checkout.kind,
			target: targetInCheckout(request.target),
			...(check ? { check } : {}),
			bash: builder.bash,
			git: builder.git,
			gh: builder.gh,
			finish: builder.finish,
			...context,
			related: request.related.map((r) => ({ title: ideaTitle(r.file.idea), body: r.file.idea.body })),
		}),
	);
	await writeManifest(folder, {
		idea: entry.rel,
		created: request.now.toISOString(),
		host: config.host,
		kind: checkout.kind,
		checkout: dir,
		...(checkout.kind === "worktree" ? { repo: checkout.worktree.repo, branch: checkout.worktree.branch, base: checkout.worktree.base } : {}),
		target: request.target.unit,
		...(check ? { check } : {}),
		...(request.model ? { model: request.model } : {}),
		...(request.thinking ? { thinking: request.thinking } : {}),
		extensions,
		status: "running",
	});
	return {
		folder,
		checkout,
		extensions,
		prompt,
		...(check ? { check } : {}),
		unit: request.target.unit,
		title: ideaTitle(entry.file.idea),
		builder,
		env: request.env,
		...(request.model ? { model: request.model } : {}),
		...(request.thinking ? { thinking: request.thinking } : {}),
		...(request.onProgress ? { onProgress: request.onProgress } : {}),
	};
}

/** The guard's limits, set either way so an inherited value can never lift one. */
function guardEnv(builder: DreamConfig["builder"], checkout: string): Record<string, string> {
	return {
		PI_DREAM_BUILD_CHECKOUT: checkout,
		PI_DREAM_BUILD_BASH: builder.bash ? "1" : "0",
		PI_DREAM_BUILD_GIT: builder.git,
		PI_DREAM_BUILD_GH: builder.gh ? "1" : "0",
	};
}

type Rounds = { ok: false; reason: string } | { ok: true; check: BuildCheck; reply: string; ran: number };

/**
 * Runs the builder and the check, starting from `firstRound` with `task`: a failing check gives the
 * builder its output once more, two rounds at most. Each round's record goes into run.json.
 */
async function runRounds(session: Session, task: string, firstRound: number): Promise<Rounds> {
	const { builder, control, folder } = session;
	const dir = checkoutDir(session.checkout);
	const timeoutMs = builder.timeoutMinutes * 60_000;
	const run = JSON.parse(await readFile(join(folder, "run.json"), "utf8")) as { rounds?: Array<Record<string, unknown>> };
	const records = run.rounds ?? [];
	let check: BuildCheck = "none";
	let reply = "";
	for (let round = firstRound; round < firstRound + ROUNDS; round++) {
		if (control.cancelled) return { ok: false, reason: CANCELLED };
		session.onProgress?.({ phase: "building", round });
		const log = join(folder, `worker-${round}.jsonl`);
		const onEvent = (event: PiEvent) => {
			const tool = toolLine(event);
			if (tool) session.onProgress?.({ phase: "building", round, tool });
		};
		const worker: Worker = spawnPi(
			{ cwd: dir, tools: "*", ...(builder.bash ? {} : { excludeTools: ["bash"] }), guard: GUARD, prompt: session.prompt, task, log, env: guardEnv(builder, dir), json: { stderrLog: join(folder, `worker-${round}.stderr.log`), onEvent } },
			{ extensions: session.extensions, env: session.env, timeoutMs, ...(session.model ? { model: session.model } : {}), ...(session.thinking ? { thinking: session.thinking } : {}) },
		);
		control.stop = worker.cancel;
		const ran = await worker.done;
		control.stop = undefined;
		const record: Record<string, unknown> = { worker: { code: ran.code, signal: ran.signal, log } };
		records.push(record);
		await writeManifest(folder, { rounds: records });
		if (ran.timedOut) return { ok: false, reason: `the builder ran longer than ${builder.timeoutMinutes} minutes and was stopped; log ${log}` };
		if (ran.cancelled || control.cancelled) return { ok: false, reason: CANCELLED };
		if (ran.code !== 0 || ran.error) return { ok: false, reason: `the builder ${ran.error ?? `exited with code ${ran.code ?? ran.signal}`}; log ${log}` };
		reply = ran.reply ?? "";
		if (!session.check) break;
		session.onProgress?.({ phase: "checking", round });
		const checkLog = join(folder, `check-${round}.log`);
		const checking = runCheck({ command: session.check, cwd: dir, log: checkLog, env: session.env, timeoutMs });
		control.stop = checking.cancel;
		const checked = await checking.done;
		control.stop = undefined;
		if (checked.cancelled || control.cancelled) return { ok: false, reason: CANCELLED };
		check = checked.passed ? "passed" : "failed";
		record.check = { result: check, log: checkLog };
		await writeManifest(folder, { rounds: records });
		if (checked.passed) break;
		const tail = (await readFile(checkLog, "utf8")).split("\n").slice(-TAIL_LINES).join("\n");
		task = builderRetryTask(session.check, tail, checkLog);
	}
	await writeFile(join(folder, "summary.md"), reply ? `${reply.trimEnd()}\n` : "");
	return { ok: true, check, reply, ran: records.length - (firstRound - 1) };
}

/** Lands the change if the settings say so and describes the result in one line. */
async function settle(session: Session, rounds: { check: BuildCheck; reply: string; ran: number }, date: string): Promise<{ build: IdeaBuild; words: string }> {
	session.onProgress?.({ phase: "landing" });
	const { landed, note } = await finish(session, rounds.reply, rounds.check);
	const build = ideaBuild(session, rounds.check, landed, date);
	const words = `check ${rounds.check} after ${rounds.ran} round${rounds.ran === 1 ? "" : "s"}, ${landedWords(build)}${note ? `; ${note}` : ""}`;
	await writeManifest(session.folder, { status: "built", landed, summary: words });
	return { build, words };
}

function runWithControl(control: Session["control"], done: Promise<BuildResult>): BuildRun {
	return {
		done,
		cancel: () => {
			control.cancelled = true;
			control.stop?.();
		},
	};
}

/**
 * Builds one open idea: makes the checkout, runs the builder worker and the check up to two rounds,
 * lands the change when `builder.finish` says so, and records the result in the idea file.
 * The caller holds the build lock.
 */
export function startBuild(request: BuildRequest): BuildRun {
	const { config, entry } = request;
	const today = localDate(request.now);
	const store = { memories: memoriesOf(config), host: config.host, today };
	const control: Session["control"] = { cancelled: false };

	const done = (async (): Promise<BuildResult> => {
		if (entry.file.status !== "open") return { status: "not-started", error: `${entry.rel} is ${entry.file.status}, not open` };
		request.onProgress?.({ phase: "preparing" });
		const prepared = await prepare(request, basename(entry.rel, ".md"));
		if ("error" in prepared) return { status: "not-started", error: prepared.error };
		const session: Session = { ...prepared, control };
		const fail = async (reason: string): Promise<BuildResult> => {
			await writeManifest(session.folder, { status: "failed", reason });
			return { status: "failed", folder: session.folder, reason, recorded: await markBuildFailed(store, entry, reason) };
		};
		try {
			const rounds = await runRounds(session, builderTask(), 1);
			if (!rounds.ok) return fail(rounds.reason);
			if (!(await changeState(session.checkout, session.folder)).changed) return fail("the builder changed nothing");
			const { build, words } = await settle(session, rounds, today);
			return { status: "built", folder: session.folder, build, rounds: rounds.ran, summary: words, recorded: await markBuilt(store, entry, build, words) };
		} catch (error) {
			await writeManifest(session.folder, { status: "error", error: (error as Error).message }).catch(() => undefined);
			throw error;
		}
	})();
	return runWithControl(control, done);
}

export interface ReviseRequest {
	/** A built idea; its build folder holds the checkout and run.json. */
	entry: IdeaEntry;
	/** What the user wants changed. */
	note: string;
	config: DreamConfig;
	now: Date;
	env: Record<string, string | undefined>;
	onProgress?: (progress: BuildProgress) => void;
}

/** The session of a finished build, from its run.json; undefined when the folder or its checkout is gone. */
async function loadSession(request: ReviseRequest, build: IdeaBuild, control: Session["control"]): Promise<Session | undefined> {
	const run = JSON.parse(await readFile(join(build.folder, "run.json"), "utf8").catch(() => "{}")) as Record<string, unknown>;
	// Builds made before 2026-12-12 wrote "none" and "pi's default" for settings left unset.
	const text = (key: string) => (typeof run[key] === "string" && !LEGACY_UNSET.has(run[key] as string) ? (run[key] as string) : undefined);
	if (!existsSync(build.checkout)) return undefined;
	const checkout: Checkout =
		build.kind === "worktree"
			? { kind: "worktree", worktree: { checkout: build.checkout, repo: build.repo ?? "", branch: build.branch ?? "", base: build.base ?? "" } }
			: { kind: "copy", checkout: build.checkout };
	const extensions = Array.isArray(run.extensions) ? run.extensions.filter((e): e is string => typeof e === "string") : [];
	const check = text("check");
	const model = text("model");
	const thinking = text("thinking");
	return {
		folder: build.folder,
		checkout,
		extensions,
		prompt: join(build.folder, "prompt.md"),
		...(check ? { check } : {}),
		unit: build.target ?? text("target") ?? "",
		title: ideaTitle(request.entry.file.idea),
		builder: request.config.builder,
		env: request.env,
		...(model ? { model } : {}),
		...(thinking ? { thinking } : {}),
		...(request.onProgress ? { onProgress: request.onProgress } : {}),
		control,
	};
}

/**
 * Another round on a built idea: the builder gets the user's note in the same checkout, then the
 * check runs as before. The idea stays built with the new result; a failed round leaves it as it was.
 */
export function reviseBuild(request: ReviseRequest): BuildRun {
	const { config, entry } = request;
	const today = localDate(request.now);
	const store = { memories: memoriesOf(config), host: config.host, today };
	const control: Session["control"] = { cancelled: false };
	const done = (async (): Promise<BuildResult> => {
		const build = entry.file.build;
		if (entry.file.status !== "built" || !build) return { status: "not-started", error: `${entry.rel} is ${entry.file.status}, not built` };
		const session = await loadSession(request, build, control);
		if (!session) return { status: "not-started", error: `the checkout ${build.checkout} is gone` };
		const run = JSON.parse(await readFile(join(build.folder, "run.json"), "utf8")) as { rounds?: unknown[] };
		const rounds = await runRounds(session, builderReviseTask(request.note), (run.rounds?.length ?? 0) + 1);
		if (!rounds.ok) {
			await writeManifest(session.folder, { status: "built", lastRevision: { note: request.note, failed: rounds.reason } });
			return { status: "failed", folder: session.folder, reason: rounds.reason, recorded: false };
		}
		const settled = await settle(session, rounds, today);
		const recorded = await markRevised(store, entry, settled.build, request.note);
		return { status: "built", folder: session.folder, build: settled.build, rounds: rounds.ran, summary: settled.words, recorded };
	})();
	return runWithControl(control, done);
}
