import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { piInstallers } from "./build/extensions.ts";
import { type BuildCommandDeps, buildSlugs, openReview, parseBuildArgs, type RunningBuild, runBuildCommand, updateBuilderExtensions } from "./build/command.ts";
import { type DreamConfig, type Environment, ensureLayout, loadConfig, migrateSettingsFile, resolveDirs } from "./core/config.ts";
import { discoverExtensions, siblingCheckouts } from "./core/discover.ts";
import { sessionMemory } from "./core/loader.ts";
import { memoriesOf } from "./core/memory.ts";
import { isThinkingLevel } from "./core/settings-schema.ts";
import { localDate } from "./core/text.ts";
import { localPackageRoots, toolingInventory } from "./core/tooling.ts";
import { listWorkerModels } from "./core/worker-models.ts";
import { parseDreamArgs, startWorker } from "./dream/command.ts";
import { runIdeas } from "./ideas/command.ts";
import { finishIdea } from "./ideas/store.ts";
import { type Job, JobSlot, settled, stopAll } from "./jobs.ts";
import { runReview } from "./review/command.ts";
import { buildCompletions, dreamCompletions, type ModelChoice } from "./ui/completions.ts";
import { runSettings } from "./ui/settings.ts";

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

export function createDreamExtension(options: DreamExtensionOptions = {}): DreamExtension {
	/** Rendered once per session, so a note synced mid-session waits for the next one. */
	let memoryText: string | undefined;
	const dreams = new JobSlot<Job>();
	const builds = new JobSlot<RunningBuild>();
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
			const memory = await sessionMemory(config, ctx.cwd);
			memoryText = memory.text;
			warn(ctx, [...warnings, ...memory.warnings]);
		});

		pi.on("before_agent_start", (event) => {
			if (memoryText) event.systemPromptOptions.sections[SECTION] = memoryText;
		});

		pi.on("session_shutdown", async () => stopAll([dreams, builds]));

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
					if (!dreams.current) return tell(ctx, "pi-dream: no dream is running.");
					dreams.current.cancel();
					return tell(ctx, "pi-dream: cancelling the dream.");
				}
				if (parsed.thinking && !isThinkingLevel(parsed.thinking)) {
					return tell(ctx, `pi-dream: --thinking ${parsed.thinking} is not a thinking level.`, "error");
				}
				if (dreams.current) return tell(ctx, "pi-dream: a dream is already running; /dream cancel stops it.", "warning");
				const tooling = await gatherTooling(ctx.cwd);
				parsed.tooling = toolingInventory(tooling.commands, tooling.tools, loadConfig(options).config.home, { extensions: tooling.extensions, cwd: ctx.cwd, checkouts: tooling.checkouts });
				const cfg = await commandConfig(ctx);
				if (!cfg) return;
				await startWorker(ctx, parsed, { config: cfg, env, now, tell: (message, level) => tell(ctx, message, level), slot: dreams });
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
					if (!builds.current) return tell(ctx, "pi-dream: no build is running.");
					builds.current.cancel();
					return tell(ctx, "pi-dream: cancelling the build.");
				}
				const cfg = await commandConfig(ctx);
				if (!cfg) return;
				const deps = buildDeps(ctx, cfg);
				if (parsed.subcommand === "update") {
					if (builds.current) return tell(ctx, "pi-dream: a build is running; update after it finishes.", "warning");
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
			slot: builds,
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

	return {
		extension,
		settled: () => settled([dreams, builds]),
	};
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
