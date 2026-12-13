import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { isPackageSource } from "../core/settings-schema.ts";
import { workerCommand } from "../core/worker-models.ts";

const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** Shared by every build, under the dream dir, so pi's own settings never change. */
export const EXTENSION_CACHE = "extensions";

/** What resolution needs from pi's package manager; tests pass a stand-in. */
export interface PackageInstaller {
	getInstalledPath(source: string, scope: "user"): string | undefined;
	install(source: string): Promise<void>;
}

export interface Installers {
	/** pi's packages in the user's agent dir. */
	user: PackageInstaller;
	/** pi-dream's cache for packages the user has not installed. */
	cache: PackageInstaller;
}

/** pi's package managers: one over the user's agent dir and settings, one over the cache with in-memory settings. */
export function piInstallers(dirs: { agentDir: string; dreamDir: string; cwd: string }): Installers {
	const userSettings = SettingsManager.create(dirs.cwd, dirs.agentDir);
	const npmCommand = userSettings.getNpmCommand();
	return {
		user: new DefaultPackageManager({ cwd: dirs.cwd, agentDir: dirs.agentDir, settingsManager: userSettings }),
		cache: new DefaultPackageManager({
			cwd: dirs.cwd,
			agentDir: join(dirs.dreamDir, EXTENSION_CACHE),
			settingsManager: SettingsManager.inMemory(npmCommand ? { npmCommand } : {}),
		}),
	};
}

/** Gives the cache the user's npmCommand, so `pi install` there and the lookup here use the same package manager. */
async function seedCacheSettings(cacheDir: string, npmCommand: string[] | undefined): Promise<void> {
	if (!npmCommand) return;
	const file = join(cacheDir, "settings.json");
	const current = JSON.parse(await readFile(file, "utf8").catch(() => "{}")) as Record<string, unknown>;
	await mkdir(cacheDir, { recursive: true });
	await writeFile(file, `${JSON.stringify({ ...current, npmCommand }, null, 2)}\n`);
}

/**
 * `pi <args>` with the cache as its agent dir, in a child process: pi runs npm with inherited
 * output, which in the parent would draw over pi's screen.
 */
async function piInCache(args: readonly string[], cacheDir: string, env: Record<string, string | undefined>, log: string): Promise<void> {
	const { command, prefix } = workerCommand(env);
	const fd = openSync(log, "a", 0o600);
	try {
		await new Promise<void>((resolve, reject) => {
			const child = spawn(command, [...prefix, ...args], {
				// Outside any project, so no project settings take part.
				cwd: cacheDir,
				stdio: ["ignore", fd, fd],
				env: { ...process.env, ...env, PI_CODING_AGENT_DIR: cacheDir },
				timeout: INSTALL_TIMEOUT_MS,
			});
			child.on("error", reject);
			child.on("close", (code, signal) => (code === 0 ? resolve() : reject(new Error(`pi ${args[0]} exited with ${code ?? signal}; see ${log}`))));
		});
	} finally {
		closeSync(fd);
	}
}

/** pi's installers for a build: the cache installs in a child process whose output goes to the build's log. */
export function buildInstallers(dirs: { agentDir: string; dreamDir: string; cwd: string }, env: Record<string, string | undefined>, log: string): Installers {
	const { user, cache } = piInstallers(dirs);
	const cacheDir = join(dirs.dreamDir, EXTENSION_CACHE);
	const npmCommand = SettingsManager.create(dirs.cwd, dirs.agentDir).getNpmCommand();
	return {
		user,
		cache: {
			getInstalledPath: (source, scope) => cache.getInstalledPath(source, scope),
			install: async (source) => {
				await mkdir(cacheDir, { recursive: true });
				await seedCacheSettings(cacheDir, npmCommand);
				await piInCache(["install", source], cacheDir, env, log);
			},
		},
	};
}

/** Updates every package in the cache with `pi update --extensions`, its output in the log. */
export async function updateCache(dreamDir: string, env: Record<string, string | undefined>, log: string): Promise<void> {
	const cacheDir = join(dreamDir, EXTENSION_CACHE);
	await mkdir(cacheDir, { recursive: true });
	await piInCache(["update", "--extensions"], cacheDir, env, log);
}

/**
 * The cached packages with a newer version, by name: pi's own update check over the cache's
 * settings, which `pi install` keeps. Undefined when it fails or takes longer than the limit.
 */
export async function cacheUpdates(dreamDir: string, timeoutMs: number): Promise<string[] | undefined> {
	const cacheDir = join(dreamDir, EXTENSION_CACHE);
	if (!existsSync(join(cacheDir, "settings.json"))) return [];
	const manager = new DefaultPackageManager({ cwd: cacheDir, agentDir: cacheDir, settingsManager: SettingsManager.create(cacheDir, cacheDir) });
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), timeoutMs);
		timer.unref();
	});
	try {
		const check = manager.checkForAvailableUpdates().then((updates) => updates.map((u) => u.displayName));
		return await Promise.race([check, timeout]);
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

export type ResolvedExtensions = { ok: true; paths: string[] } | { ok: false; error: string };

/**
 * Turns `builder.extensions` into `pi -e` arguments: `builtin:<name>` and paths as they are, a
 * package the user installed from their agent dir, any other package from the cache, installed
 * there on first use.
 */
export async function resolveBuilderExtensions(entries: readonly string[], installers: Installers): Promise<ResolvedExtensions> {
	const paths: string[] = [];
	for (const entry of entries) {
		if (entry.startsWith("builtin:")) {
			paths.push(entry);
			continue;
		}
		if (!isPackageSource(entry)) {
			if (!existsSync(entry)) return { ok: false, error: `builder extension ${entry} does not exist` };
			paths.push(entry);
			continue;
		}
		const installed = installers.user.getInstalledPath(entry, "user") ?? installers.cache.getInstalledPath(entry, "user");
		if (installed) {
			paths.push(installed);
			continue;
		}
		try {
			await installers.cache.install(entry);
		} catch (error) {
			return { ok: false, error: `could not install builder extension ${entry}: ${(error as Error).message}` };
		}
		const cached = installers.cache.getInstalledPath(entry, "user");
		if (!cached) return { ok: false, error: `installed builder extension ${entry}, but pi cannot find it in the cache` };
		paths.push(cached);
	}
	return { ok: true, paths };
}
