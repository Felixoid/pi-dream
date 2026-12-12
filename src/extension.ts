import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { buildCompletions, type ModelChoice, dreamCompletions } from "./completions.ts";
import { type DreamConfig, type Environment, ensureLayout, isThinkingLevel, loadConfig, memoryRootUsable, migrateSettingsFile, resolveDirs } from "./config.ts";
import { piInstallers } from "./builder-extensions.ts";
import { type BuildCommandDeps, buildSlugs, openReview, parseBuildArgs, type RunningBuild, runBuildCommand, updateBuilderExtensions } from "./build-command.ts";
import { discoverExtensions, siblingCheckouts } from "./discover.ts";
import {
	type DreamPlan,
	discardRun,
	FilingError,
	fileCandidates,
	localDate,
	prepareDream,
	prepareTidy,
	pruneRuns,
	runTidy,
	type TidyScope,
	type Coverage,
	type DreamWorker,
	readCoverage,
	runDream,
	scrubRun,
	writeRunManifest,
} from "./dream.ts";
import { readMemory, renderMemory } from "./loader.ts";
import { memoriesOf } from "./memory.ts";
import { isPrivatePath } from "./format.ts";
import type { WorkerResult } from "./worker.ts";
import { acquireDreamLock } from "./lock.ts";
import { projectKey } from "./project.ts";
import { runReview } from "./review.ts";
import { finishIdea, runIdeas } from "./ideas.ts";
import { recordSkippedFriction } from "./outcomes.ts";
import { runSettings } from "./settings.ts";
import { localPackageRoots, toolingInventory } from "./tooling.ts";
import { listWorkerModels, UNAVAILABLE_HINT } from "./worker-models.ts";
import { eligibleSessions, loadState, markDreamed } from "./sessions.ts";

const SECTION = "dream_memory";

export interface DreamExtensionOptions extends Environment {
	now?: () => Date;
}

export interface DreamExtension {
	extension: (pi: ExtensionAPI) => void;
	settled: () => Promise<void>;
}

function warn(ctx: ExtensionContext, lines: string[]): void {
	if (lines.length === 0 || !ctx.hasUI) return;
	ctx.ui.notify(["pi-dream:", ...lines].join("\n"), "warning");
}

/** Notifications from a finished background dream may arrive after the session was replaced. */
function tell(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info"): void {
	try {
		if (ctx.hasUI) ctx.ui.notify(message, level);
	} catch {
		// The context belongs to a session that is gone; the run folder keeps the record.
	}
}

function kilobytes(bytes: number): string {
	return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

interface DreamArgs {
	subcommand?: "cancel" | "config" | "tidy";
	model?: string;
	thinking?: string;
	keepDigests?: boolean;
	/** The user's tooling as the worker sees it; filled by the command handler, which has the pi API. */
	tooling?: string;
	/** The first word the parser could not read; a typo must not start a dream with defaults. */
	unknown?: string;
}

function parseDreamArgs(args: string): DreamArgs {
	const words = args.trim().split(/\s+/).filter(Boolean);
	if (words[0] === "cancel" || words[0] === "config" || words[0] === "settings") {
		if (words.length > 1) return { unknown: words[1] };
		return { subcommand: words[0] === "cancel" ? "cancel" : "config" };
	}
	const parsed: DreamArgs = {};
	// A tidy reads no transcripts, so it has no digests to keep.
	const tidy = words[0] === "tidy";
	if (tidy) parsed.subcommand = "tidy";
	for (let i = tidy ? 1 : 0; i < words.length; i++) {
		const word = words[i];
		const value = words[i + 1];
		if (word === "--keep-digests" && !tidy) {
			parsed.keepDigests = true;
		} else if (word === "--model" && value) {
			parsed.model = value;
			i++;
		} else if (word === "--thinking" && value) {
			parsed.thinking = value;
			i++;
		} else {
			return { unknown: word };
		}
	}
	return parsed;
}

/** A setting's value and where it came from, for the preview. */
interface Chosen {
	value?: string;
	source: string;
}

function choose(flag: string | undefined, configured: string | undefined, fallback: Chosen): Chosen {
	if (flag) return { value: flag, source: "flag" };
	if (configured) return { value: configured, source: "config" };
	return fallback;
}

/** Sessions changed within `minIdleMinutes` are probably still in use. */
function activeLine(active: number, config: DreamConfig): string {
	return `${active} active session${active === 1 ? "" : "s"} (changed in the last ${config.minIdleMinutes} minutes) wait until idle`;
}

function preview(plan: DreamPlan, config: DreamConfig, model: Chosen, thinking: Chosen, keepDigests: boolean, active: number): string {
	const n = plan.entries.length;
	const count = `${n} new session${n === 1 ? "" : "s"} (${kilobytes(plan.bytes)} of transcripts)`;
	const waiting = (plan.waiting > 0 ? `; ${plan.waiting} more wait for the next dream` : "") + (active > 0 ? `; ${activeLine(active, config)}` : "");
	const sessions = plan.entries.map(({ transcript: t }) => `- ${t.date} ${t.project ?? t.cwd ?? t.sessionId} (${kilobytes(Buffer.byteLength(t.text))})`);
	return [
		`${count}${waiting}`,
		...sessions,
		`Digests: ${plan.batches.length} worker${plan.batches.length === 1 ? "" : "s"}, up to ${config.digestConcurrency} at a time, then one synthesis worker${keepDigests ? "; digests are kept in the run folder" : ""}`,
		`Model: ${model.value ?? "pi's default model"} (${model.source})`,
		`Thinking: ${thinking.value ?? "pi's default"} (${thinking.source})`,
		`Run folder: ${plan.dir}`,
		`Memory: ${config.memoryRoot} (host ${config.host})`,
	].join("\n");
}

function tidyPreview(plan: DreamPlan, scope: TidyScope, config: DreamConfig, model: Chosen, thinking: Chosen): string {
	return [
		`One worker reads ${scope.notes} active note${scope.notes === 1 ? "" : "s"} and ${scope.ideas} open idea${scope.ideas === 1 ? "" : "s"}, with rejected/ and the outcomes, and proposes merges, splits, moves, retirements and closed ideas.`,
		"No sessions are read or marked dreamed; the proposals go to /dream-review.",
		`Model: ${model.value ?? "pi's default model"} (${model.source})`,
		`Thinking: ${thinking.value ?? "pi's default"} (${thinking.source})`,
		`Run folder: ${plan.dir}`,
		`Memory: ${config.memoryRoot} (host ${config.host})`,
	].join("\n");
}

export function createDreamExtension(options: DreamExtensionOptions = {}): DreamExtension {
	/** Rendered once per session, so a note synced mid-session waits for the next one. */
	let memoryText: string | undefined;
	let running: { worker: DreamWorker; finished: Promise<void> } | undefined;
	let building: RunningBuild | undefined;
	/** Captured at session start, since argument completion gets no context. */
	let models: ModelChoice[] = [];
	/** The worker's model list per extension set; listing spawns pi, so it is done once per session. */
	const workerModelCache = new Map<string, Promise<Set<string> | undefined>>();
	const workerModelsFor = (extensions: readonly string[]): Promise<Set<string> | undefined> => {
		const key = JSON.stringify(extensions);
		let cached = workerModelCache.get(key);
		if (!cached) {
			cached = listWorkerModels(env, extensions);
			workerModelCache.set(key, cached);
		}
		return cached;
	};
	const now = () => (options.now ?? (() => new Date()))();
	const env = options.env ?? process.env;

	const extension = (pi: ExtensionAPI): void => {
		pi.on("session_start", async (_event, ctx) => {
			const moved = migrateSettingsFile(resolveDirs(options));
			const { config, warnings } = loadConfig(options);
			if (moved) warnings.unshift(moved);
			models = availableModels(ctx);
			memoryText = undefined;
			if (!memoryRootUsable(config)) {
				warnings.push(`memory root ${config.memoryRoot} is unavailable (its parent folder does not exist); no memory loaded`);
			} else if (existsSync(config.memoryRoot)) {
				try {
					const memories = memoriesOf(config);
					const memory = await readMemory(memories, await projectKey(ctx.cwd, config.home));
					const rendered = renderMemory(memory, memories, config.budgetBytes);
					memoryText = rendered.text;
					warnings.push(...memory.warnings, ...rendered.warnings);
				} catch (error) {
					warnings.push(`could not read memory: ${(error as Error).message}`);
				}
			}
			warn(ctx, warnings);
		});

		pi.on("before_agent_start", (event) => {
			if (memoryText) event.systemPromptOptions.sections[SECTION] = memoryText;
		});

		pi.on("session_shutdown", async () => {
			running?.worker.cancel();
			building?.run.cancel();
			await Promise.all([running?.finished, building?.finished]);
		});

		/** Extensions on this host, including hook-only ones that register no command or tool. */
		const findExtensions = (cwd: string) =>
			discoverExtensions({
				agentDir: resolveDirs(options).agentDir,
				cwd,
				settingsExtensions: extensionSettings(pi),
				sourcePaths: [...pi.getCommands(), ...pi.getAllTools()].map((item) => item.sourceInfo.path),
			});

		/** The user's tooling as pi reports it, with discovered extensions and the checkouts of their own packages. */
		const gatherTooling = async (cwd: string) => {
			const extensions = await findExtensions(cwd);
			const sources = [...pi.getCommands(), ...pi.getAllTools()].map((item) => item.sourceInfo);
			const checkouts = await siblingCheckouts(localPackageRoots(sources));
			return { commands: pi.getCommands(), tools: pi.getAllTools(), extensions, checkouts };
		};

		pi.registerCommand("dream", {
			description: "Dream over new local sessions and propose lessons (/dream [--model provider/model] [--thinking level] [--keep-digests] | tidy [--model provider/model] [--thinking level] | cancel | config | settings)",
			getArgumentCompletions: async (prefix) => dreamCompletions(prefix, models, await workerModelsFor(loadConfig(options).config.workerExtensions)),
			handler: async (args, ctx) => {
				const parsed = parseDreamArgs(args);
				if (parsed.unknown !== undefined) {
					return tell(ctx, `pi-dream: /dream does not understand "${parsed.unknown}"; it takes --model provider/model, --thinking level, --keep-digests, tidy, cancel, config or settings.`, "error");
				}
				if (parsed.subcommand === "config") {
					if (!ctx.hasUI) return;
					const extensions = await findExtensions(ctx.cwd);
					const { user } = piInstallers({ ...resolveDirs(options), cwd: ctx.cwd });
					const installedPath = (source: string) => user.getInstalledPath(source, "user");
					return runSettings(ctx, options, { models: availableModels(ctx), workerModelsFor, extensions, packages: packageSettings(pi), installedPath });
				}
				if (parsed.subcommand === "cancel") {
					if (!running) return tell(ctx, "pi-dream: no dream is running.");
					running.worker.cancel();
					return tell(ctx, "pi-dream: cancelling the dream.");
				}
				if (parsed.thinking && !isThinkingLevel(parsed.thinking)) {
					return tell(ctx, `pi-dream: --thinking ${parsed.thinking} is not a thinking level.`, "error");
				}
				if (running) return tell(ctx, "pi-dream: a dream is already running; /dream cancel stops it.", "warning");
				const tooling = await gatherTooling(ctx.cwd);
				parsed.tooling = toolingInventory(tooling.commands, tooling.tools, loadConfig(options).config.home, { extensions: tooling.extensions, cwd: ctx.cwd, checkouts: tooling.checkouts });
				await (parsed.subcommand === "tidy" ? startTidy(ctx, parsed) : startDream(ctx, parsed));
			},
		});

		pi.registerCommand("dream-review", {
			description: "Review pending dream candidates from every host, oldest first",
			handler: async (_args, ctx) => review(ctx),
		});

		pi.registerCommand("dream-build", {
			description: "Build an approved tooling idea in its own checkout (/dream-build [<slug>] [--in <dir>] [--base <ref>] [--model provider/model] [--thinking level] | cancel | update)",
			getArgumentCompletions: async (prefix) => {
				const { config } = loadConfig(options);
				return buildCompletions(prefix, await buildSlugs(memoriesOf(config)), models, await workerModelsFor(config.workerExtensions));
			},
			handler: async (args, ctx) => {
				const parsed = parseBuildArgs(args);
				if (parsed.error) return tell(ctx, `pi-dream: ${parsed.error}.`, "error");
				if (parsed.subcommand === "cancel") {
					if (!building) return tell(ctx, "pi-dream: no build is running.");
					building.run.cancel();
					return tell(ctx, "pi-dream: cancelling the build.");
				}
				const cfg = await commandConfig(ctx);
				if (!cfg) return;
				const deps = buildDeps(ctx, cfg);
				if (parsed.subcommand === "update") {
					if (building) return tell(ctx, "pi-dream: a build is running; update after it finishes.", "warning");
					return updateBuilderExtensions(ctx, deps);
				}
				await runBuildCommand(ctx, parsed, deps);
			},
		});

		/** What /dream-build and the build review need from this session. */
		const buildDeps = (ctx: ExtensionContext, cfg: DreamConfig): BuildCommandDeps => ({
			config: cfg,
			env,
			now: now(),
			sources: async () => ({ agentDir: cfg.agentDir, home: cfg.home, ...(await gatherTooling(ctx.cwd)) }),
			tell: (message, level) => tell(ctx, message, level),
			running: () => building,
			track: (started) => {
				building = started;
				void started.finished.finally(() => {
					if (building === started) building = undefined;
				});
			},
		});

		pi.registerCommand("dream-ideas", {
			description: "Act on approved tooling ideas: work on one, mark it done or drop it, or review a built one",
			handler: async (_args, ctx) => {
				if (!ctx.hasUI) return;
				const cfg = await commandConfig(ctx);
				if (!cfg) return;
				const deps = buildDeps(ctx, cfg);
				await runIdeas(ctx, memoriesOf(cfg), localDate(now()), cfg.host, (c, _store, entry) => openReview(c, entry, deps));
			},
		});

		pi.registerTool({
			name: "dream_idea_done",
			label: "Dream idea done",
			description: "Mark an open pi-dream tooling idea done once its change is made, with one line on what changed; this also records the outcome for later dreams.",
			promptGuidelines: ["Use dream_idea_done when you have made the change a pi-dream tooling idea asks for, not before; name every open idea the same change settles."],
			parameters: Type.Object({
				idea: Type.String({ description: "The idea file: its full path, ideas/<slug>.md, or <slug>" }),
				summary: Type.String({ description: "One line: what changed and where" }),
			}),
			async execute(_toolCallId, params) {
				const { config } = loadConfig(options);
				const text = await finishIdea({ memories: memoriesOf(config), host: config.host, today: localDate(now()) }, params.idea, params.summary);
				return { content: [{ type: "text", text }], details: {} };
			},
		});
	};

	/** Loads the config for a command and shows its warnings; undefined when the memory root cannot be used. */
	async function commandConfig(ctx: ExtensionContext): Promise<DreamConfig | undefined> {
		const { config, warnings } = loadConfig(options);
		warn(ctx, warnings);
		try {
			await ensureLayout(config);
			return config;
		} catch (error) {
			tell(ctx, `pi-dream: ${(error as Error).message}`, "error");
			return undefined;
		}
	}

	async function review(ctx: ExtensionContext): Promise<void> {
		if (!ctx.hasUI) return;
		const cfg = await commandConfig(ctx);
		if (!cfg) return;
		await runReview({ ctx, memories: memoriesOf(cfg), today: localDate(now()), host: cfg.host });
	}

	async function startDream(ctx: ExtensionContext, args: DreamArgs): Promise<void> {
		const cfg = await commandConfig(ctx);
		if (!cfg) return;
		const lock = await acquireDreamLock(cfg.dreamDir);
		if (typeof lock === "number") return tell(ctx, `pi-dream: another pi process (pid ${lock}) is dreaming on this host.`, "warning");
		let started = false;
		try {
			const session: Chosen = ctx.model ? { value: `${ctx.model.provider}/${ctx.model.id}`, source: "session" } : { source: "pi's default" };
			const model = choose(args.model, cfg.model, session);
			const thinking = choose(args.thinking, cfg.thinking, { source: "default" });
			started = await dream(ctx, cfg, model, thinking, args, lock);
		} finally {
			if (!started) await lock();
		}
	}

	/** /dream tidy: same lock and model choice as a dream, one worker over the memory. */
	async function startTidy(ctx: ExtensionContext, args: DreamArgs): Promise<void> {
		const cfg = await commandConfig(ctx);
		if (!cfg) return;
		const lock = await acquireDreamLock(cfg.dreamDir);
		if (typeof lock === "number") return tell(ctx, `pi-dream: another pi process (pid ${lock}) is dreaming on this host.`, "warning");
		let started = false;
		try {
			const session: Chosen = ctx.model ? { value: `${ctx.model.provider}/${ctx.model.id}`, source: "session" } : { source: "pi's default" };
			const model = choose(args.model, cfg.model, session);
			const thinking = choose(args.thinking, cfg.thinking, { source: "default" });
			started = await tidy(ctx, cfg, model, thinking, args, lock);
		} finally {
			if (!started) await lock();
		}
	}

	/** Files a finished tidy's proposals, or says why there is nothing to file. */
	async function fileTidy(ctx: ExtensionContext, cfg: DreamConfig, plan: DreamPlan, result: WorkerResult): Promise<void> {
		if (result.cancelled) {
			await writeRunManifest(plan, { status: result.timedOut ? "timeout" : "cancelled" });
			const why = result.timedOut ? `the worker ran longer than ${cfg.workerTimeoutMinutes} minutes and was stopped` : "tidy cancelled";
			return tell(ctx, `pi-dream: ${why}; nothing filed. Log: ${result.log}`, "warning");
		}
		if (result.code !== 0 || result.error) {
			await writeRunManifest(plan, { status: "failed", code: result.code, signal: result.signal, error: result.error });
			return tell(ctx, `pi-dream: the tidy worker ${result.error ?? `exited with code ${result.code ?? result.signal}`}; nothing filed. Log: ${result.log}`, "error");
		}
		const filing = await fileCandidates(plan, cfg, now());
		await writeRunManifest(plan, { status: "finished", filed: filing.filed, dropped: filing.dropped });
		const lines = [`pi-dream: the tidy filed ${filing.filed.length} proposal${filing.filed.length === 1 ? "" : "s"} in candidates/${cfg.host}/${privateCount(filing.filed)}; review with /dream-review.`];
		if (filing.dropped.length > 0) lines.push(`Dropped ${filing.dropped.length}:`, ...filing.dropped.map((d) => `- ${d.file}: ${d.reason}`));
		lines.push(`Run folder: ${plan.dir}`);
		tell(ctx, lines.join("\n"), filing.dropped.length > 0 ? "warning" : "info");
	}

	/** Returns true once the tidy worker runs in the background; the lock is released when it finishes. */
	async function tidy(ctx: ExtensionContext, cfg: DreamConfig, model: Chosen, thinking: Chosen, args: DreamArgs, release: () => Promise<void>): Promise<boolean> {
		if (model.value) {
			const workerModels = await listWorkerModels(env, cfg.workerExtensions);
			if (workerModels && !workerModels.has(model.value)) {
				tell(ctx, `pi-dream: model ${model.value} (${model.source}) is ${UNAVAILABLE_HINT}.`, "error");
				return false;
			}
		}
		await pruneRuns(cfg.dreamDir, cfg.keepRuns - 1);
		let prepared: Awaited<ReturnType<typeof prepareTidy>>;
		try {
			prepared = await prepareTidy(cfg, now(), args.tooling ? { tooling: args.tooling } : {});
		} catch (error) {
			tell(ctx, `pi-dream: could not prepare the tidy: ${(error as Error).message}`, "error");
			return false;
		}
		const { plan, scope } = prepared;
		if (scope.notes + scope.ideas === 0) {
			await discardRun(plan);
			tell(ctx, "pi-dream: the memory has no active notes or open ideas to tidy.");
			return false;
		}
		if (!ctx.hasUI || !(await ctx.ui.confirm("Tidy the memory?", tidyPreview(plan, scope, cfg, model, thinking)))) {
			await discardRun(plan);
			tell(ctx, "pi-dream: tidy not started.");
			return false;
		}
		const worker = runTidy(plan, { extensions: cfg.workerExtensions, env, timeoutMs: cfg.workerTimeoutMinutes * 60_000, ...(model.value ? { model: model.value } : {}), ...(thinking.value ? { thinking: thinking.value } : {}) });
		ctx.ui.setStatus("pi-dream", "tidying");
		const finished = worker.done
			.then((result) => fileTidy(ctx, cfg, plan, result))
			.catch(async (error: unknown) => {
				const filed = error instanceof FilingError ? error.partial.filed : [];
				await writeRunManifest(plan, { status: "failed", error: (error as Error).message, filed }).catch(() => undefined);
				tell(ctx, `pi-dream: the tidy failed: ${(error as Error).message}. Run folder: ${plan.dir}`, "error");
			})
			.finally(async () => {
				running = undefined;
				await scrubRun(plan).catch(() => undefined);
				await release().catch(() => undefined);
				try {
					ctx.ui.setStatus("pi-dream", undefined);
				} catch {
					// Session already gone.
				}
			});
		running = { worker, finished };
		return true;
	}

	/** Returns true once the worker runs in the background; the lock is then released when it finishes. */
	async function dream(
		ctx: ExtensionContext,
		cfg: DreamConfig,
		model: Chosen,
		thinking: Chosen,
		args: DreamArgs,
		release: () => Promise<void>,
	): Promise<boolean> {
		const keepDigests = args.keepDigests === true;
		if (model.value) {
			const workerModels = await listWorkerModels(env, cfg.workerExtensions);
			if (workerModels && !workerModels.has(model.value)) {
				tell(ctx, `pi-dream: model ${model.value} (${model.source}) is ${UNAVAILABLE_HINT}.`, "error");
				return false;
			}
		}
		await pruneRuns(cfg.dreamDir, cfg.keepRuns - 1);
		const stateFile = join(cfg.dreamDir, "state.json");
		const { state, warning } = await loadState(stateFile);
		if (warning) tell(ctx, `pi-dream: ${warning}`, "warning");
		let plan: DreamPlan;
		let active = 0;
		try {
			const eligible = await eligibleSessions(cfg.sessionsDir, state, ctx.sessionManager.getSessionFile(), cfg.skipSessionNamePrefixes);
			const cutoff = now().getTime() - cfg.minIdleMinutes * 60_000;
			const idle = eligible.filter((s) => s.mtimeMs <= cutoff);
			active = eligible.length - idle.length;
			if (idle.length === 0) {
				tell(ctx, active > 0 ? `pi-dream: no idle sessions to dream over; ${activeLine(active, cfg)}.` : "pi-dream: no new sessions to dream over.");
				return false;
			}
			plan = await prepareDream(cfg, idle, now(), args.tooling ? { tooling: args.tooling } : {});
		} catch (error) {
			tell(ctx, `pi-dream: could not prepare the dream: ${(error as Error).message}`, "error");
			return false;
		}
		const ok = ctx.hasUI && (await ctx.ui.confirm("Start a dream?", preview(plan, cfg, model, thinking, keepDigests, active)));
		if (!ok) {
			await discardRun(plan);
			tell(ctx, "pi-dream: dream not started.");
			return false;
		}
		const timeoutMs = cfg.workerTimeoutMinutes * 60_000;
		const worker = runDream(plan, {
			extensions: cfg.workerExtensions,
			env,
			timeoutMs,
			concurrency: cfg.digestConcurrency,
			...(model.value ? { model: model.value } : {}),
			...(thinking.value ? { thinking: thinking.value } : {}),
		});
		ctx.ui.setStatus("pi-dream", "dreaming");
		const finished = worker.done
			.then(async (result) => {
				const coverage = await readCoverage(plan);
				await writeRunManifest(plan, { digested: result.digested, failedBatches: result.failedBatches, ...(coverage ? { coverage } : {}) });
				if (result.cancelled) {
					await writeRunManifest(plan, { status: result.timedOut ? "timeout" : "cancelled" });
					const why = result.timedOut ? `the worker ran longer than ${cfg.workerTimeoutMinutes} minutes and was stopped` : "dream cancelled";
					return tell(ctx, `pi-dream: ${why}; nothing filed. Log: ${result.log}`, "warning");
				}
				if (result.code !== 0 || result.error) {
					await writeRunManifest(plan, { status: "failed", code: result.code, signal: result.signal, error: result.error });
					const why = result.error ?? `exited with code ${result.code ?? result.signal}`;
					return tell(ctx, `pi-dream: the dream worker ${why}; nothing filed. Log: ${result.log}`, "error");
				}
				const filing = await fileCandidates(plan, cfg, now());
				const reply = await readFile(join(plan.dir, "worker.log"), "utf8").catch(() => "");
				// Friction groups name tools; after a private session they may name internal ones.
				const ownMemory = memoriesOf(cfg).private;
				const frictionRoot = ownMemory && plan.entries.some((e) => e.transcript.private) ? ownMemory : cfg.memoryRoot;
				await recordSkippedFriction(frictionRoot, cfg.host, localDate(now()), reply);
				const digested = new Set(result.digested);
				const sessions = plan.entries.filter((e) => digested.has(e.transcript.sessionId)).map((e) => e.session);
				const { state: latest } = await loadState(stateFile);
				await markDreamed(stateFile, latest, sessions, plan.id, now());
				await writeRunManifest(plan, { status: "finished", filed: filing.filed, dropped: filing.dropped, seenAgain: filing.seenAgain });
				const lines = [
					`pi-dream: filed ${filing.filed.length} candidate${filing.filed.length === 1 ? "" : "s"} in candidates/${cfg.host}/${privateCount(filing.filed)}; review with /dream-review.`,
				];
				if (filing.seenAgain.length > 0) lines.push(`Seen again, updated without review: ${filing.seenAgain.join(", ")}.`);
				lines.push(readingLine(plan.entries.length, sessions.length, coverage));
				if (filing.dropped.length > 0) {
					lines.push(`Dropped ${filing.dropped.length}:`, ...filing.dropped.map((d) => `- ${d.file}: ${d.reason}`));
				}
				lines.push(`Run folder: ${plan.dir}`);
				tell(ctx, lines.join("\n"), filing.dropped.length > 0 ? "warning" : "info");
			})
			.catch(async (error: unknown) => {
				const filed = error instanceof FilingError ? error.partial.filed : [];
				await writeRunManifest(plan, { status: "failed", error: (error as Error).message, filed }).catch(() => undefined);
				const partly = filed.length > 0 ? ` ${filed.length} candidate(s) were filed before it stopped: ${filed.join(", ")}.` : "";
				tell(ctx, `pi-dream: the dream failed: ${(error as Error).message}.${partly} Run folder: ${plan.dir}`, "error");
			})
			.finally(async () => {
				running = undefined;
				await scrubRun(plan, { keepDigests }).catch(() => undefined);
				await release().catch(() => undefined);
				try {
					ctx.ui.setStatus("pi-dream", undefined);
				} catch {
					// Session already gone.
				}
			});
		running = { worker, finished };
		return true;
	}

	return {
		extension,
		settled: async () => {
			await Promise.all([running?.finished, building?.finished]);
		},
	};
}

/** The part of filed candidates that went to the private memory, said only when there is one. */
function privateCount(filed: readonly string[]): string {
	const n = filed.filter(isPrivatePath).length;
	return n > 0 ? `, ${n} of them in the private memory, which never syncs` : "";
}

/** How much of the transcripts the workers saw; sessions without a digest stay new for the next dream. */
function readingLine(total: number, digested: number, coverage: Coverage | undefined): string {
	const read = coverage ? `Read ${coverage.full} of ${total} transcripts in full (${Math.round(coverage.lines * 100)}% of lines). ` : "";
	const left = total - digested;
	return `${read}Digested ${digested} of ${total} sessions${left > 0 ? `; the other ${left} stay new for the next dream` : ""}.`;
}

function extensionSettings(pi: ExtensionAPI): string[] {
	try {
		const value = (pi.getSettings() as { extensions?: unknown }).extensions;
		return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
	} catch {
		return [];
	}
}

/** The package sources in pi's settings; an entry is a source or an object with one. */
function packageSettings(pi: ExtensionAPI): string[] {
	try {
		const value = (pi.getSettings() as { packages?: unknown }).packages;
		if (!Array.isArray(value)) return [];
		return value.map((p: unknown) => (typeof p === "string" ? p : (p as { source?: unknown } | null)?.source)).filter((s): s is string => typeof s === "string");
	} catch {
		return [];
	}
}

function availableModels(ctx: ExtensionContext): ModelChoice[] {
	try {
		const list = ctx.scopedModels.length > 0 ? ctx.scopedModels.map((s) => s.model) : ctx.modelRegistry.getAvailable();
		return list.map((m) => ({ provider: m.provider, id: m.id, name: m.name }));
	} catch {
		return [];
	}
}

export default function piDream(pi: ExtensionAPI): void {
	createDreamExtension().extension(pi);
}
