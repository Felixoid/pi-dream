import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { extensionArgs, workerCommand } from "./worker-models.ts";

/** How long a cancelled worker gets to exit after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 5000;

export interface WorkerResult {
	code: number | null;
	signal: NodeJS.Signals | null;
	cancelled: boolean;
	timedOut: boolean;
	error?: string;
	log: string;
}

export interface Worker {
	done: Promise<WorkerResult>;
	cancel(): void;
}

/** What the user chose for a worker: its extensions, model, environment and time limit. */
export interface WorkerOptions {
	/** Loaded with `-e` before the guard. */
	extensions: readonly string[];
	model?: string;
	thinking?: string;
	env: Record<string, string | undefined>;
	timeoutMs: number;
}

/** What pi-dream fixes for one kind of worker: where it runs, what it may use, its prompt, task and log. */
export interface PiLaunch {
	cwd: string;
	/** `--tools`: the tools pi declares to the model. */
	tools: string;
	/** `--exclude-tools`, which pi applies after `--tools`. */
	excludeTools?: readonly string[];
	/** The guard extension, loaded last. */
	guard: string;
	/** A file appended to the system prompt. */
	prompt: string;
	task: string;
	log: string;
	/** Added to the environment, for the guard. */
	env: Record<string, string>;
}

/** One headless pi process without the user's extensions, skills, templates or context files; its output goes to the log. */
export function spawnPi(launch: PiLaunch, options: WorkerOptions): Worker {
	const { command, prefix } = workerCommand(options.env);
	const args = [
		...prefix,
		"--no-session",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-context-files",
		"--tools",
		launch.tools,
		...(launch.excludeTools?.length ? ["--exclude-tools", launch.excludeTools.join(",")] : []),
		...extensionArgs(options.extensions),
		"-e",
		launch.guard,
		"--append-system-prompt",
		launch.prompt,
		...(options.model ? ["--model", options.model] : []),
		...(options.thinking ? ["--thinking", options.thinking] : []),
		"--print",
		launch.task,
	];
	const log = launch.log;
	const logStream = createWriteStream(log, { mode: 0o600 });
	let cancelled = false;
	let timedOut = false;
	let child: ChildProcess | undefined;
	let killTimer: NodeJS.Timeout | undefined;
	const stop = () => {
		if (!child || child.exitCode !== null || cancelled) return;
		cancelled = true;
		child.kill("SIGTERM");
		killTimer = setTimeout(() => child?.kill("SIGKILL"), KILL_GRACE_MS);
		killTimer.unref();
	};
	const timeout = setTimeout(() => {
		timedOut = true;
		stop();
	}, options.timeoutMs);
	timeout.unref();
	const done = new Promise<WorkerResult>((resolve) => {
		let spawnError: string | undefined;
		child = spawn(command, args, {
			cwd: launch.cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, ...options.env, ...launch.env },
		});
		child.stdout?.pipe(logStream, { end: false });
		child.stderr?.pipe(logStream, { end: false });
		child.on("error", (error) => {
			spawnError = error.message;
		});
		child.on("close", (code, signal) => {
			clearTimeout(timeout);
			if (killTimer) clearTimeout(killTimer);
			logStream.end(() => {
				const result: WorkerResult = { code, signal, cancelled, timedOut, log };
				if (spawnError) result.error = spawnError;
				resolve(result);
			});
		});
	});
	return { done, cancel: stop };
}
