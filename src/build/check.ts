import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { realPath } from "../core/paths.ts";
import type { BuildTarget } from "./targets.ts";

/** How long a stopped check gets to exit after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 5000;

/**
 * The command that checks a build: the `builder.checks` entry for the target's folder, then for its
 * repository, then the checkout's npm `check` or `test` script; undefined when there is none.
 */
export function resolveCheck(checks: Readonly<Record<string, string>>, target: BuildTarget, checkout: string): string | undefined {
	const configured = (path: string | undefined) => (path ? Object.entries(checks).find(([root]) => realPath(root) === path)?.[1] : undefined);
	const folder = statSync(target.unit).isDirectory() ? target.unit : undefined;
	const command = configured(folder) ?? configured(target.repo);
	if (command) return command;
	const manifest = join(checkout, "package.json");
	if (!existsSync(manifest)) return undefined;
	try {
		const scripts = (JSON.parse(readFileSync(manifest, "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {};
		if (typeof scripts.check === "string") return "npm run check";
		if (typeof scripts.test === "string") return "npm test";
	} catch {
		// A broken package.json has no scripts to run.
	}
	return undefined;
}

export interface CheckRun {
	done: Promise<{ passed: boolean; cancelled: boolean }>;
	cancel(): void;
}

/** Runs the check with `sh -c` in the checkout, its output in the log; a check past the time limit fails. */
export function runCheck(request: { command: string; cwd: string; log: string; env: Record<string, string | undefined>; timeoutMs: number }): CheckRun {
	const fd = openSync(request.log, "w", 0o600);
	// Its own process group, so stopping it also stops what it started, such as npm's node.
	const child = spawn("sh", ["-c", request.command], { cwd: request.cwd, stdio: ["ignore", fd, fd], env: { ...process.env, ...request.env }, detached: true });
	let cancelled = false;
	let timedOut = false;
	let killTimer: NodeJS.Timeout | undefined;
	const kill = (signal: NodeJS.Signals) => {
		try {
			if (child.pid) process.kill(-child.pid, signal);
		} catch {
			// The group is gone already.
		}
	};
	const stop = () => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		kill("SIGTERM");
		killTimer = setTimeout(() => kill("SIGKILL"), KILL_GRACE_MS);
		killTimer.unref();
	};
	const timeout = setTimeout(() => {
		timedOut = true;
		stop();
	}, request.timeoutMs);
	timeout.unref();
	const done = new Promise<{ passed: boolean; cancelled: boolean }>((resolve) => {
		let spawnError: string | undefined;
		child.on("error", (error) => {
			spawnError = error.message;
		});
		child.on("close", (code) => {
			clearTimeout(timeout);
			if (killTimer) clearTimeout(killTimer);
			closeSync(fd);
			if (spawnError) appendFileSync(request.log, `\npi-dream: could not run the check: ${spawnError}\n`);
			if (timedOut) appendFileSync(request.log, `\npi-dream: the check ran longer than ${Math.round(request.timeoutMs / 60_000)} minutes and was stopped\n`);
			resolve({ passed: code === 0 && !spawnError && !timedOut, cancelled });
		});
	});
	return {
		done,
		cancel: () => {
			cancelled = true;
			stop();
		},
	};
}
