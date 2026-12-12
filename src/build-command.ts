import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { buildInstallers, cacheUpdates, type Installers, updateCache } from "./builder-extensions.ts";
import { builtFolders, pruneBuilds } from "./build-folders.ts";
import { resolveCheck } from "./build-check.ts";
import { showProgress, type ProgressView } from "./build-progress.ts";
import { reviewBuild, type ReviewOptions } from "./build-review.ts";
import { type BuildResult, type BuildRun, reviseBuild, startBuild } from "./build.ts";
import { freeBranch, useCheckout } from "./checkout.ts";
import { type DreamConfig, isPackageSource, isThinkingLevel } from "./config.ts";
import { type IdeaEntry, type IdeaStore, listIdeas, openIdea, relatedIdeas } from "./ideas.ts";
import { localDate } from "./dream.ts";
import { acquireBuildLock } from "./lock.ts";
import { type Memories, memoriesOf } from "./memory.ts";
import { git } from "./project.ts";
import { searchableSelect } from "./pick.ts";
import { ideaTitle } from "./review.ts";
import { type BuildTarget, resolveTarget, type TargetSources } from "./targets.ts";
import { listWorkerModels } from "./worker-models.ts";

/** Long enough for npm to answer, short enough that the dialog never waits on it. */
const UPDATE_CHECK_MS = 10_000;
const STATUS = "pi-dream-build";

export interface BuildArgs {
	subcommand?: "cancel" | "update";
	slug?: string;
	in?: string;
	base?: string;
	model?: string;
	thinking?: string;
	/** Why the arguments are refused; a typo must not start a build with defaults. */
	error?: string;
}

const USAGE = "it takes an idea slug, --in <dir>, --base <ref>, --model provider/model, --thinking level, cancel or update";

export function parseBuildArgs(args: string): BuildArgs {
	const words = args.trim().split(/\s+/).filter(Boolean);
	if (words[0] === "cancel" || words[0] === "update") {
		if (words.length > 1) return { error: `/dream-build ${words[0]} takes nothing after it, not "${words[1]}"` };
		return { subcommand: words[0] };
	}
	const parsed: BuildArgs = {};
	const valued = { "--in": "in", "--base": "base", "--model": "model", "--thinking": "thinking" } as const;
	for (let i = 0; i < words.length; i++) {
		const word = words[i] ?? "";
		const value = words[i + 1];
		if (word in valued && value && !value.startsWith("--")) {
			parsed[valued[word as keyof typeof valued]] = value;
			i++;
		} else if (!word.startsWith("-") && parsed.slug === undefined) {
			parsed.slug = word;
		} else {
			return { error: `/dream-build does not understand "${word}"; ${USAGE}` };
		}
	}
	if (parsed.in && parsed.base) return { error: "--in builds on the HEAD of your checkout; it does not take --base" };
	if (parsed.thinking && !isThinkingLevel(parsed.thinking)) return { error: `--thinking ${parsed.thinking} is not a thinking level` };
	return parsed;
}

export function ideaSlug(entry: IdeaEntry): string {
	return basename(entry.rel, ".md");
}

/** The cheap filter completions use: open ideas for the user's own tooling that change a file. */
export async function buildSlugs(memories: Memories): Promise<string[]> {
	const { ideas } = await listIdeas(memories);
	return ideas.filter((i) => i.file.status === "open" && !i.file.idea.upstream && i.file.idea.change !== "new").map(ideaSlug);
}

export interface Buildable {
	entry: IdeaEntry;
	target: BuildTarget;
}

/** Every open idea, split into those whose target resolves and those that cannot be built, with why. */
async function sortIdeas(open: readonly IdeaEntry[], sources: TargetSources): Promise<{ buildable: Buildable[]; refused: Array<{ entry: IdeaEntry; reason: string }> }> {
	const buildable: Buildable[] = [];
	const refused: Array<{ entry: IdeaEntry; reason: string }> = [];
	for (const entry of open) {
		const result = await resolveTarget(entry.file.idea, sources);
		if (result.ok) buildable.push({ entry, target: result.target });
		else refused.push({ entry, reason: result.reason });
	}
	return { buildable, refused };
}

function where(b: Buildable): string {
	return b.target.repo ? `worktree of ${b.target.repo}` : `copy of ${b.target.unit}`;
}

/** A setting's value and where it came from, for the dialog. */
export interface Chosen {
	value?: string;
	source: string;
}

function choose(flag: string | undefined, configured: string | undefined, fallback: Chosen): Chosen {
	if (flag) return { value: flag, source: "flag" };
	if (configured) return { value: configured, source: "builder settings" };
	return fallback;
}

/** Where the build will work, as the dialog says it; throws what would stop the build from starting. */
async function checkoutLine(b: Buildable, args: BuildArgs): Promise<{ line: string; checkDir: string }> {
	if (args.in) {
		if (!b.target.repo) throw new Error(`--in needs a target in a git repository; ${b.target.unit} is not in one`);
		const tree = await useCheckout(args.in, relative(b.target.repo, b.target.path));
		return { line: `your checkout ${tree.checkout} on branch ${tree.branch}`, checkDir: tree.checkout };
	}
	if (!b.target.repo) {
		if (args.base) throw new Error(`--base needs a target in a git repository; ${b.target.unit} is not in one`);
		return { line: `a copy of ${b.target.unit} in the build folder`, checkDir: b.target.unit };
	}
	const ref = args.base ?? "HEAD";
	const base = await git(b.target.repo, "rev-parse", "--verify", "--quiet", "--short", `${ref}^{commit}`);
	if (!base) throw new Error(`${ref} is not a commit in ${b.target.repo}`);
	const branch = await freeBranch(b.target.repo, ideaSlug(b.entry));
	return { line: `a new worktree of ${b.target.repo} on branch ${branch} from ${ref} (${base})`, checkDir: b.target.repo };
}

function onOff(value: boolean): string {
	return value ? "on" : "off";
}

export interface PreviewInput {
	buildable: Buildable;
	checkout: string;
	check?: string;
	builder: DreamConfig["builder"];
	extensions: readonly string[];
	model: Chosen;
	thinking: Chosen;
	related: number;
	updates?: readonly string[];
	/** Something the user should know before the build starts, such as uncommitted edits to the target. */
	warning?: string;
}

/** The confirm dialog's text: what the build will do, and with what. */
export function buildPreview(p: PreviewInput): string {
	const finish = p.builder.finish === "commit" ? "commit after a passing check" : "leave the change for your review";
	const change = changeLine(p.buildable.entry.file.idea.body);
	return [
		`${ideaTitle(p.buildable.entry.file.idea)} (${p.buildable.entry.rel})`,
		...(change ? [`Change: ${change}`] : []),
		"",
		`Target: ${p.buildable.target.path}`,
		...(p.warning ? [`Note: ${p.warning}`] : []),
		`Checkout: ${p.checkout}`,
		`Check: ${p.check ?? "none"}`,
		`Finish: ${finish}`,
		`Builder: bash ${onOff(p.builder.bash)}, git ${p.builder.git}, gh ${onOff(p.builder.gh)}`,
		`Extensions: ${p.extensions.length > 0 ? p.extensions.join(", ") : "none"}`,
		`Model: ${p.model.value ?? "pi's default model"} (${p.model.source})`,
		`Thinking: ${p.thinking.value ?? "pi's default"} (${p.thinking.source})`,
		...(p.related > 0 ? [`Related open ideas: ${p.related}; the builder sees them too`] : []),
		...(p.updates?.length ? [`Builder extension updates available: ${p.updates.join(", ")}; /dream-build update installs them`] : []),
	].join("\n");
}

const CHANGE_LINE = 200;

/** The first line under the idea's "## Change" heading, cut to fit the dialog; undefined without one. */
export function changeLine(body: string): string | undefined {
	const lines = body.split("\n");
	const heading = lines.findIndex((l) => /^#{1,6}\s*Change\s*$/i.test(l.trim()));
	if (heading < 0) return undefined;
	const first = lines.slice(heading + 1).find((l) => l.trim() !== "");
	if (!first || /^#{1,6}\s/.test(first.trim())) return undefined;
	const line = first.trim();
	return line.length > CHANGE_LINE ? `${line.slice(0, CHANGE_LINE - 1)}…` : line;
}

/** The idea as the builder gets it, for the read-only viewer: its body, then the related ideas. */
function ideaText(entry: IdeaEntry, related: readonly IdeaEntry[]): string {
	const others = related.length ? ["", "Related open ideas, which the builder sees too:", ...related.map((r) => `- ${ideaTitle(r.file.idea)} (${r.rel})`)] : [];
	return [entry.file.idea.body.trimEnd(), ...others].join("\n");
}

const BUILD_IT = "Build it";
const SHOW_IDEA = "Show the idea";
const NOT_NOW = "Cancel";

/** The dialog before a build: build it, read the whole idea first, or cancel. */
async function confirmBuild(ctx: ExtensionContext, text: string, entry: IdeaEntry, related: readonly IdeaEntry[]): Promise<boolean> {
	for (;;) {
		const choice = await ctx.ui.select(`Build this idea?\n\n${text}`, [BUILD_IT, SHOW_IDEA, NOT_NOW]);
		if (choice === BUILD_IT) return true;
		if (choice !== SHOW_IDEA) return false;
		// The editor dialog is the viewer; whatever is typed into it is ignored.
		await ctx.ui.editor(`Idea: ${ideaTitle(entry.file.idea)} (read only)`, ideaText(entry, related));
	}
}

/** What the builder loads that is on disk already: worker extensions, then builder extensions that need no install. */
function knownExtensions(config: DreamConfig, installers: Installers): string[] {
	const found = config.builder.extensions.flatMap((entry) => {
		if (entry.startsWith("builtin:") || !isPackageSource(entry)) return [entry];
		const path = installers.user.getInstalledPath(entry, "user") ?? installers.cache.getInstalledPath(entry, "user");
		return path ? [path] : [];
	});
	return [...new Set([...config.workerExtensions, ...found])];
}

export interface BuildCommandDeps {
	config: DreamConfig;
	env: Record<string, string | undefined>;
	now: Date;
	/** pi's view of the user's tooling, gathered by the caller, which has the pi API. */
	sources: () => Promise<TargetSources>;
	tell: (message: string, level?: "info" | "warning" | "error") => void;
	/** The build running in this session, if any. */
	running: () => RunningBuild | undefined;
	/** Keeps a build started here until it settles, for cancel and the list. */
	track: (build: RunningBuild) => void;
}

export interface RunningBuild {
	slug: string;
	run: BuildRun;
	progress: ProgressView;
	finished: Promise<void>;
}

function storeOf(deps: BuildCommandDeps): IdeaStore {
	return { memories: memoriesOf(deps.config), host: deps.config.host, today: localDate(deps.now) };
}

function reviewOptions(ctx: ExtensionContext, deps: BuildCommandDeps): ReviewOptions {
	return { revise: (entry, note) => startRevise(ctx, entry, note, deps) };
}

/** The review of an idea's build, for /dream-ideas too. */
export function openReview(ctx: ExtensionContext, entry: IdeaEntry, deps: BuildCommandDeps): Promise<void> {
	return reviewBuild(ctx, storeOf(deps), entry, reviewOptions(ctx, deps));
}

/** The cache's update check, started early so the dialog can show it; it never blocks. */
function watchUpdates(dreamDir: string): () => string[] | undefined {
	let updates: string[] | undefined;
	void cacheUpdates(dreamDir, UPDATE_CHECK_MS).then((found) => {
		updates = found;
	});
	return () => updates;
}

/** `/dream-build [<slug>]`: a slug opens that idea's build, or starts one for an open idea; without one, the list of builds. */
export async function runBuildCommand(ctx: ExtensionContext, args: BuildArgs, deps: BuildCommandDeps): Promise<void> {
	const updates = watchUpdates(deps.config.dreamDir);
	const { ideas, warnings } = await listIdeas(memoriesOf(deps.config));
	if (warnings.length > 0) deps.tell(["pi-dream:", ...warnings].join("\n"), "warning");
	if (!args.slug) return showBuilds(ctx, args, deps, ideas, updates);
	const entry = ideas.find((i) => ideaSlug(i) === args.slug);
	if (entry?.file.build && entry.file.status !== "open") {
		if (ctx.hasUI) await openReview(ctx, entry, deps);
		return;
	}
	const open = ideas.filter((i) => i.file.status === "open");
	if (!entry || entry.file.status !== "open") return deps.tell(`pi-dream: cannot build ${args.slug}: there is no open idea by that name.`, "error");
	const { buildable, refused } = await sortIdeas([entry], await deps.sources());
	const picked = buildable[0];
	if (!picked) return deps.tell(`pi-dream: cannot build ${args.slug}: ${refused[0]?.reason ?? "its target does not resolve"}.`, "error");
	await startNew(ctx, args, deps, picked, open, updates);
}

interface ListItem {
	label: string;
	/** True when the list should not come back afterwards, because a build started. */
	open: () => Promise<boolean>;
}

const backToList = (action: () => Promise<void>) => async () => {
	await action();
	return false;
};

/** What the user can do with an open idea the builder does not build. */
function refusedLabel(entry: IdeaEntry, reason: string): string {
	const title = `${ideaTitle(entry.file.idea)} (${entry.rel})`;
	return entry.file.idea.upstream ? `◌ upstream: ${title}: draft an issue or PR` : `◌ cannot build: ${title}: ${reason}`;
}

/** The list's title: how many ideas are in each group, groups without any left out. */
function listTitle(counts: Array<[number, string]>): string {
	const parts = counts.filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`);
	return `pi-dream builds: ${parts.join(", ")}`;
}

/**
 * Every idea a build touches: the running build, built ideas waiting for review, ideas the builder can
 * build, open ideas it does not build with what to do instead, and closed builds still on disk.
 */
async function showBuilds(ctx: ExtensionContext, args: BuildArgs, deps: BuildCommandDeps, ideas: IdeaEntry[], updates: () => string[] | undefined): Promise<void> {
	const open = ideas.filter((i) => i.file.status === "open");
	const { buildable, refused } = await sortIdeas(open, await deps.sources());
	for (;;) {
		const { ideas: current } = await listIdeas(memoriesOf(deps.config));
		const built = current.filter((i) => i.file.status === "built" && i.file.build);
		const done = current.filter((i) => i.file.status === "done" && i.file.build && existsSync(i.file.build.folder));
		const currentOpen = new Map(current.filter((i) => i.file.status === "open").map((i) => [i.rel, i]));
		const toBuild = buildable.filter((b) => currentOpen.has(b.entry.rel));
		const notBuilt = refused.flatMap((r) => {
			const entry = currentOpen.get(r.entry.rel);
			return entry ? [{ entry, reason: r.reason }] : [];
		});
		const upstream = notBuilt.filter((r) => r.entry.file.idea.upstream).length;
		const running = deps.running();
		const items: ListItem[] = [
			...(running ? [{ label: `▶ building ${running.progress.line()}`, open: backToList(() => runningMenu(ctx, running)) }] : []),
			...built.map((e) => ({ label: `● built: ${ideaTitle(e.file.idea)} (${e.rel}), check ${e.file.build?.check}`, open: backToList(() => openReview(ctx, e, deps)) })),
			...toBuild.map((b) => ({ label: `○ build: ${ideaTitle(b.entry.file.idea)} (${b.entry.rel}) → ${where(b)}`, open: async () => startNew(ctx, args, deps, b, open, updates) })),
			...notBuilt.map(({ entry, reason }) => ({
				label: refusedLabel(entry, reason),
				open: async () => (await openIdea(ctx, storeOf(deps), entry, relatedIdeas(entry, [...currentOpen.values()]))) === "in editor",
			})),
			...done.map((e) => ({ label: `✓ done: ${ideaTitle(e.file.idea)} (${e.rel})`, open: backToList(() => openReview(ctx, e, deps)) })),
		];
		if (items.length === 0) return deps.tell("pi-dream: no ideas to build or review; approved tooling ideas from /dream-review land here.");
		if (!ctx.hasUI) return;
		const title = listTitle([
			[built.length, "to review"],
			[toBuild.length, "to build"],
			[upstream, "upstream"],
			[notBuilt.length - upstream, "cannot be built"],
			[done.length, "done"],
		]);
		const labels = items.map((i) => i.label);
		const choice = await searchableSelect(ctx, title, labels);
		const item = choice === undefined ? undefined : items[labels.indexOf(choice)];
		if (!item || (await item.open())) return;
	}
}

const CANCEL = "Cancel the build";

async function runningMenu(ctx: ExtensionContext, running: RunningBuild): Promise<void> {
	const action = await ctx.ui.select(`Building ${running.progress.line()}`, [CANCEL, "Back"]);
	if (action !== CANCEL) return;
	running.run.cancel();
	ctx.ui.notify("pi-dream: cancelling the build.");
}

/** The build lock, or undefined after saying who holds it. */
async function takeLock(deps: BuildCommandDeps): Promise<(() => Promise<void>) | undefined> {
	if (deps.running()) {
		deps.tell("pi-dream: a build is already running; /dream-build cancel stops it.", "warning");
		return undefined;
	}
	const lock = await acquireBuildLock(deps.config.dreamDir);
	if (typeof lock !== "number") return lock;
	deps.tell(lock === process.pid ? "pi-dream: a build is already starting in this session." : `pi-dream: another pi process (pid ${lock}) is building on this host.`, "warning");
	return undefined;
}

/** Shows the dialog for a buildable idea and starts its build; true once it runs. */
async function startNew(ctx: ExtensionContext, args: BuildArgs, deps: BuildCommandDeps, picked: Buildable, open: readonly IdeaEntry[], updates: () => string[] | undefined): Promise<boolean> {
	const lock = await takeLock(deps);
	if (!lock) return false;
	let started = false;
	try {
		started = await confirmAndStart(ctx, args, deps, picked, open, updates, lock);
		return started;
	} finally {
		if (!started) await lock();
	}
}

async function confirmAndStart(
	ctx: ExtensionContext,
	args: BuildArgs,
	deps: BuildCommandDeps,
	picked: Buildable,
	open: readonly IdeaEntry[],
	updates: () => string[] | undefined,
	release: () => Promise<void>,
): Promise<boolean> {
	const { config, env, tell } = deps;
	let checkout: { line: string; checkDir: string };
	try {
		checkout = await checkoutLine(picked, args);
	} catch (error) {
		tell(`pi-dream: the build cannot start: ${(error as Error).message}.`, "error");
		return false;
	}
	const installersFor = (log: string) => buildInstallers({ agentDir: config.agentDir, dreamDir: config.dreamDir, cwd: ctx.cwd }, env, log);
	const extensions = knownExtensions(config, installersFor(join(config.dreamDir, "extensions", "install.log")));
	const session: Chosen = ctx.model ? { value: `${ctx.model.provider}/${ctx.model.id}`, source: "session" } : { source: "pi's default" };
	const model = choose(args.model, config.builder.model, session);
	const thinking = choose(args.thinking, config.builder.thinking, { source: "default" });
	if (model.value) {
		const available = await listWorkerModels(env, extensions);
		if (available && !available.has(model.value)) {
			tell(`pi-dream: model ${model.value} (${model.source}) is not available to the builder; add the extension that provides it to builder.extensions or workerExtensions with /dream config.`, "error");
			return false;
		}
	}
	const warning = await dirtyTarget(picked.target, args);
	const related = relatedIdeas(picked.entry, open);
	const check = resolveCheck(config.builder.checks, picked.target, checkout.checkDir);
	const text = buildPreview({
		buildable: picked,
		checkout: checkout.line,
		...(check ? { check } : {}),
		builder: config.builder,
		extensions: [...config.workerExtensions, ...config.builder.extensions],
		model,
		thinking,
		related: related.length,
		...(updates() ? { updates: updates() } : {}),
		...(warning ? { warning } : {}),
	});
	if (!ctx.hasUI || !(await confirmBuild(ctx, text, picked.entry, related))) {
		tell("pi-dream: build not started.");
		return false;
	}

	await pruneBuilds(config.dreamDir, config.builder.keepBuilds - 1, await builtFolders(memoriesOf(config)));
	const slug = ideaSlug(picked.entry);
	const progress = showProgress(ctx, slug);
	const run = startBuild({
		entry: picked.entry,
		target: picked.target,
		related,
		config,
		now: deps.now,
		...(args.in ? { in: args.in } : {}),
		...(args.base ? { base: args.base } : {}),
		...(model.value ? { model: model.value } : {}),
		...(thinking.value ? { thinking: thinking.value } : {}),
		installers: installersFor,
		env,
		onProgress: (p) => progress.update(p),
	});
	launch(ctx, deps, { slug, rel: picked.entry.rel, kind: "build", run, progress, release });
	return true;
}

/** The confirm dialog's warning when the user's checkout has uncommitted edits to the target the build will not see. */
async function dirtyTarget(target: BuildTarget, args: BuildArgs): Promise<string | undefined> {
	if (!target.repo || args.in) return undefined;
	const status = await git(target.repo, "status", "--porcelain", "--", relative(target.repo, target.unit) || ".");
	if (!status) return undefined;
	return `Your checkout has uncommitted changes there; the build starts from ${args.base ?? "HEAD"} without them, and landing merges the two later.`;
}

/** Another builder round on a built idea, with the user's note; true once it runs. */
async function startRevise(ctx: ExtensionContext, entry: IdeaEntry, note: string, deps: BuildCommandDeps): Promise<boolean> {
	const release = await takeLock(deps);
	if (!release) return false;
	const slug = ideaSlug(entry);
	const progress = showProgress(ctx, slug);
	const run = reviseBuild({ entry, note, config: deps.config, now: deps.now, env: deps.env, onProgress: (p) => progress.update(p) });
	launch(ctx, deps, { slug, rel: entry.rel, kind: "revise", run, progress, release });
	return true;
}

interface Launch {
	slug: string;
	rel: string;
	kind: "build" | "revise";
	run: BuildRun;
	progress: ProgressView;
	release: () => Promise<void>;
}

/**
 * Tracks a running build until it settles: reports the result, releases the lock, and when the
 * build succeeded and the session is idle, opens its review right away.
 */
function launch(ctx: ExtensionContext, deps: BuildCommandDeps, l: Launch): void {
	const finished = l.run.done
		.then(async (result) => {
			l.progress.stop();
			report(result, l, deps.tell);
			await l.release().catch(() => undefined);
			if (result.status === "built" && result.recorded) await reviewWhenIdle(ctx, l.rel, deps);
		})
		.catch(async (error: unknown) => {
			l.progress.stop();
			deps.tell(`pi-dream: the build of ${l.rel} failed: ${(error as Error).message}.`, "error");
			await l.release().catch(() => undefined);
		});
	deps.track({ slug: l.slug, run: l.run, progress: l.progress, finished });
}

/** Opens the review of a finished build, unless the session is busy or gone; then the notice says how. */
async function reviewWhenIdle(ctx: ExtensionContext, rel: string, deps: BuildCommandDeps): Promise<void> {
	try {
		if (!ctx.hasUI || ctx.isIdle?.() !== true) return;
		const entry = (await listIdeas(memoriesOf(deps.config))).ideas.find((i) => i.rel === rel);
		if (entry) await openReview(ctx, entry, deps);
	} catch {
		// The session is gone; /dream-build opens the review later.
	}
}

const NOT_RECORDED = (rel: string) => ` ${rel} changed during the build, so it does not record this result.`;

function report(result: BuildResult, l: Launch, tell: BuildCommandDeps["tell"]): void {
	if (result.status === "not-started") return tell(`pi-dream: the build did not start: ${result.error}.`, "error");
	if (result.status === "failed") {
		if (l.kind === "revise") return tell(`pi-dream: the extra round on ${l.rel} failed: ${result.reason}. The build is as it was.`, "warning");
		const note = result.recorded ? ` ${l.rel} stays open with the reason.` : NOT_RECORDED(l.rel);
		return tell(`pi-dream: the build of ${l.rel} failed: ${result.reason}.${note} Build folder: ${result.folder}`, "warning");
	}
	const note = result.recorded ? ` /dream-build ${l.slug} reviews it.` : NOT_RECORDED(l.rel);
	const verb = l.kind === "revise" ? "revised" : "built";
	tell(`pi-dream: ${verb} ${l.rel}: ${result.summary}.${note}`, result.recorded ? "info" : "warning");
}

/** `/dream-build update`: updates the cached builder extensions under the build lock. */
export async function updateBuilderExtensions(ctx: ExtensionContext, deps: BuildCommandDeps): Promise<void> {
	const { config, env, tell } = deps;
	const lock = await acquireBuildLock(config.dreamDir);
	if (typeof lock === "number") return tell(`pi-dream: another pi process (pid ${lock}) is building on this host; update after it finishes.`, "warning");
	const log = join(config.dreamDir, "extensions", "update.log");
	ctx.ui.setStatus(STATUS, "updating builder extensions");
	try {
		await updateCache(config.dreamDir, env, log);
		tell(`pi-dream: updated the builder's cached extensions. Log: ${log}`);
	} catch (error) {
		tell(`pi-dream: could not update the builder's extensions: ${(error as Error).message}`, "error");
	} finally {
		ctx.ui.setStatus(STATUS, undefined);
		await lock();
	}
}
