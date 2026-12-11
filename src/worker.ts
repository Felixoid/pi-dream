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
	/** In JSON mode: the text of the last assistant message. */
	reply?: string;
}

/** One record of pi's `--mode json` stream (docs/json.md). */
export type PiEvent = Record<string, unknown> & { type?: unknown };

/** pi's `--mode json` instead of `--print`: events go to the log, stderr apart, each event to the callback. */
export interface JsonOutput {
	stderrLog: string;
	onEvent?: (event: PiEvent) => void;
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
	json?: JsonOutput;
}

/** The text of an assistant `message_end`, or undefined for any other event. */
function assistantText(event: PiEvent): string | undefined {
	if (event.type !== "message_end") return undefined;
	const message = event.message as { role?: unknown; content?: unknown } | undefined;
	if (message?.role !== "assistant" || !Array.isArray(message.content)) return undefined;
	return message.content
		.filter((block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("");
}

/** Splits stdout into JSONL records on LF only, as docs/json.md requires; readline would also split on U+2028. */
function readEvents(stream: NodeJS.ReadableStream, onEvent: (event: PiEvent) => void): void {
	let buffer = "";
	stream.setEncoding("utf8");
	stream.on("data", (chunk: string) => {
		buffer += chunk;
		let newline = buffer.indexOf("\n");
		while (newline >= 0) {
			const line = buffer.slice(0, newline).replace(/\r$/, "");
			buffer = buffer.slice(newline + 1);
			if (line.trim()) {
				try {
					onEvent(JSON.parse(line) as PiEvent);
				} catch {
					// Not a record; the raw log still has it.
				}
			}
			newline = buffer.indexOf("\n");
		}
	});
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
		...(launch.json ? ["--mode", "json"] : ["--print"]),
		launch.task,
	];
	const log = launch.log;
	const logStream = createWriteStream(log, { mode: 0o600 });
	const stderrStream = launch.json ? createWriteStream(launch.json.stderrLog, { mode: 0o600 }) : logStream;
	let reply: string | undefined;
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
		child.stderr?.pipe(stderrStream, { end: false });
		if (launch.json && child.stdout) {
			const onEvent = launch.json.onEvent;
			readEvents(child.stdout, (event) => {
				reply = assistantText(event) ?? reply;
				onEvent?.(event);
			});
		}
		child.on("error", (error) => {
			spawnError = error.message;
		});
		child.on("close", (code, signal) => {
			clearTimeout(timeout);
			if (killTimer) clearTimeout(killTimer);
			if (stderrStream !== logStream) stderrStream.end();
			logStream.end(() => {
				const result: WorkerResult = { code, signal, cancelled, timedOut, log };
				if (spawnError) result.error = spawnError;
				if (reply !== undefined) result.reply = reply;
				resolve(result);
			});
		});
	});
	return { done, cancel: stop };
}
