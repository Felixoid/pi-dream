import { existsSync } from "node:fs";
import { join } from "node:path";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { isPackageSource } from "./config.ts";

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
