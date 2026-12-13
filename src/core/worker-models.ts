import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const LIST_TIMEOUT_MS = 20_000;

/** The worker's executable: `pi`, or PI_DREAM_WORKER_COMMAND split on whitespace (tests use a fake worker). */
export function workerCommand(env: Record<string, string | undefined>): { command: string; prefix: string[] } {
	const parts = (env.PI_DREAM_WORKER_COMMAND?.trim() || "pi").split(/\s+/);
	return { command: parts[0] ?? "pi", prefix: parts.slice(1) };
}

/** The `-e` arguments that give the worker its configured extensions; it loads no others. */
export function extensionArgs(extensions: readonly string[]): string[] {
	return extensions.flatMap((path) => ["-e", path]);
}

/**
 * The models the dream worker can use, as `provider/model`: pi's own providers plus those the
 * configured worker extensions register. Undefined when the list cannot be read, so callers do not block on it.
 */
export async function listWorkerModels(env: Record<string, string | undefined>, extensions: readonly string[]): Promise<Set<string> | undefined> {
	const { command, prefix } = workerCommand(env);
	try {
		const { stdout } = await execFileAsync(command, [...prefix, "--no-session", "--no-extensions", ...extensionArgs(extensions), "--offline", "--list-models"], {
			timeout: LIST_TIMEOUT_MS,
			env: { ...process.env, ...env },
		});
		const models = new Set<string>();
		for (const line of stdout.split("\n")) {
			const [provider, model] = line.trim().split(/\s+/);
			if (provider && model && provider !== "provider") models.add(`${provider}/${model}`);
		}
		return models;
	} catch {
		return undefined;
	}
}

export const UNAVAILABLE_HINT = "not available to the worker; add the extension that provides it to workerExtensions with /dream config";

/** A model or thinking level and where it came from, for a preview. */
export interface Chosen {
	value?: string;
	source: string;
}

/** A flag beats the settings, which beat the fallback. */
export function choose(flag: string | undefined, configured: Chosen, fallback: Chosen): Chosen {
	if (flag) return { value: flag, source: "flag" };
	if (configured.value) return configured;
	return fallback;
}

/** The session's model, or pi's default when the session has none. */
export function sessionModel(model: { provider: string; id: string } | undefined): Chosen {
	return model ? { value: `${model.provider}/${model.id}`, source: "session" } : { source: "pi's default" };
}

/** False only when pi lists the models a worker with these extensions can use, and the chosen one is not among them. */
export async function modelAvailable(model: string | undefined, env: Record<string, string | undefined>, extensions: readonly string[]): Promise<boolean> {
	if (!model) return true;
	const available = await listWorkerModels(env, extensions);
	return !available || available.has(model);
}
