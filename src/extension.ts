import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type DreamConfig, type Environment, ensureLayout, loadConfig, memoryRootUsable } from "./config.ts";
import {
	acquireDreamLock,
	type DreamPlan,
	discardRun,
	FilingError,
	fileCandidates,
	localDate,
	prepareDream,
	pruneRuns,
	scrubRun,
	startWorker,
	type Worker,
	writeRunManifest,
} from "./dream.ts";
import { readMemory, renderMemory } from "./loader.ts";
import { projectKey } from "./project.ts";
import { runReview } from "./review.ts";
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

function parseDreamArgs(args: string): { cancel: boolean; model?: string } {
	const words = args.trim().split(/\s+/).filter(Boolean);
	if (words[0] === "cancel") return { cancel: true };
	const i = words.indexOf("--model");
	const model = i >= 0 ? words[i + 1] : undefined;
	return model ? { cancel: false, model } : { cancel: false };
}

function preview(plan: DreamPlan, config: DreamConfig, model: string | undefined): string {
	const n = plan.entries.length;
	const count = `${n} new session${n === 1 ? "" : "s"} (${kilobytes(plan.bytes)} of transcripts)`;
	const waiting = plan.waiting > 0 ? `; ${plan.waiting} more wait for the next dream` : "";
	const sessions = plan.entries.map(({ transcript: t }) => `- ${t.date} ${t.project ?? t.cwd ?? t.sessionId} (${kilobytes(Buffer.byteLength(t.text))})`);
	return [
		`${count}${waiting}`,
		...sessions,
		`Model: ${model ?? "pi's default model"}`,
		`Run folder: ${plan.dir}`,
		`Memory: ${config.memoryRoot} (host ${config.host})`,
	].join("\n");
}

export function createDreamExtension(options: DreamExtensionOptions = {}): DreamExtension {
	/** Rendered once per session, so a note synced mid-session waits for the next one. */
	let memoryText: string | undefined;
	let running: { worker: Worker; finished: Promise<void> } | undefined;
	const now = () => (options.now ?? (() => new Date()))();
	const env = options.env ?? process.env;

	const extension = (pi: ExtensionAPI): void => {
		pi.on("session_start", async (_event, ctx) => {
			const { config, warnings } = loadConfig(options);
			memoryText = undefined;
			if (!memoryRootUsable(config)) {
				warnings.push(`memory root ${config.memoryRoot} is unavailable (its parent folder does not exist); no memory loaded`);
			} else if (existsSync(config.memoryRoot)) {
				try {
					const memory = await readMemory(config.memoryRoot, await projectKey(ctx.cwd, config.home));
					const rendered = renderMemory(memory, config.memoryRoot, config.budgetBytes);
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
			if (!running) return;
			running.worker.cancel();
			await running.finished;
		});

		pi.registerCommand("dream", {
			description: "Dream over new local sessions and propose lessons (/dream [--model provider/model] | /dream cancel)",
			handler: async (args, ctx) => {
				const parsed = parseDreamArgs(args);
				if (parsed.cancel) {
					if (!running) return tell(ctx, "pi-dream: no dream is running.");
					running.worker.cancel();
					return tell(ctx, "pi-dream: cancelling the dream.");
				}
				if (running) return tell(ctx, "pi-dream: a dream is already running; /dream cancel stops it.", "warning");
				await startDream(ctx, parsed.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined));
			},
		});

		pi.registerCommand("dream-review", {
			description: "Review pending dream candidates from every host, oldest first",
			handler: async (_args, ctx) => review(ctx),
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
		await runReview({ ctx, memoryRoot: cfg.memoryRoot, today: localDate(now()) });
	}

	async function startDream(ctx: ExtensionContext, model: string | undefined): Promise<void> {
		const cfg = await commandConfig(ctx);
		if (!cfg) return;
		const lock = await acquireDreamLock(cfg.dreamDir);
		if (typeof lock === "number") return tell(ctx, `pi-dream: another pi process (pid ${lock}) is dreaming on this host.`, "warning");
		let started = false;
		try {
			started = await dream(ctx, cfg, model, lock);
		} finally {
			if (!started) await lock();
		}
	}

	/** Returns true once the worker runs in the background; the lock is then released when it finishes. */
	async function dream(ctx: ExtensionContext, cfg: DreamConfig, model: string | undefined, release: () => Promise<void>): Promise<boolean> {
		await pruneRuns(cfg.dreamDir, cfg.keepRuns - 1);
		const stateFile = join(cfg.dreamDir, "state.json");
		const { state, warning } = await loadState(stateFile);
		if (warning) tell(ctx, `pi-dream: ${warning}`, "warning");
		let plan: DreamPlan;
		try {
			const eligible = await eligibleSessions(cfg.sessionsDir, state, ctx.sessionManager.getSessionFile(), cfg.skipSessionNamePrefixes);
			if (eligible.length === 0) {
				tell(ctx, "pi-dream: no new sessions to dream over.");
				return false;
			}
			plan = await prepareDream(cfg, eligible, now());
		} catch (error) {
			tell(ctx, `pi-dream: could not prepare the dream: ${(error as Error).message}`, "error");
			return false;
		}
		const ok = ctx.hasUI && (await ctx.ui.confirm("Start a dream?", preview(plan, cfg, model)));
		if (!ok) {
			await discardRun(plan);
			tell(ctx, "pi-dream: dream not started.");
			return false;
		}
		const timeoutMs = cfg.workerTimeoutMinutes * 60_000;
		const worker = startWorker(plan, model ? { model, env, timeoutMs } : { env, timeoutMs });
		ctx.ui.setStatus("pi-dream", "dreaming");
		const finished = worker.done
			.then(async (result) => {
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
				const sessions = plan.entries.map((e) => e.session);
				await markDreamed(stateFile, (await loadState(stateFile)).state, sessions, plan.id, now());
				await writeRunManifest(plan, { status: "finished", filed: filing.filed, dropped: filing.dropped });
				const lines = [
					`pi-dream: filed ${filing.filed.length} candidate${filing.filed.length === 1 ? "" : "s"} in candidates/${cfg.host}/; review with /dream-review.`,
				];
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

	return { extension, settled: async () => running?.finished };
}

export default function piDream(pi: ExtensionAPI): void {
	createDreamExtension().extension(pi);
}
