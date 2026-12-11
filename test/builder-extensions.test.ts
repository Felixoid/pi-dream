import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Installers, type PackageInstaller, piInstallers, resolveBuilderExtensions } from "../src/builder-extensions.ts";
import { tempRoot } from "./helpers.ts";

/** A package as pi installs it for the user: <agent dir>/npm/node_modules/<name>. */
function installed(agentDir: string, name: string): string {
	const dir = join(agentDir, "npm", "node_modules", name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name, pi: { extensions: ["./index.ts"] } }));
	return dir;
}

/** A cache that installs a source by creating its folder, and records each install. */
function fakeCache(root: string, fail?: string): PackageInstaller & { installs: string[] } {
	const paths = new Map<string, string>();
	const installs: string[] = [];
	return {
		installs,
		getInstalledPath: (source) => paths.get(source),
		install: async (source) => {
			installs.push(source);
			if (fail) throw new Error(fail);
			paths.set(source, join(root, "cache", source.replace(/[^\w@.-]+/g, "_")));
		},
	};
}

const nobody: PackageInstaller = { getInstalledPath: () => undefined, install: async () => {} };

test("a package the user installed is loaded from their agent dir, through pi's package manager", async () => {
	const root = realpathSync(tempRoot());
	const agentDir = join(root, "agent");
	const dir = installed(agentDir, "@gwynnnplaine/pi-github");
	const installers = piInstallers({ agentDir, dreamDir: join(agentDir, "dreams"), cwd: root });
	assert.deepEqual(await resolveBuilderExtensions(["npm:@gwynnnplaine/pi-github"], installers), { ok: true, paths: [dir] });
	assert.deepEqual(await resolveBuilderExtensions(["npm:@gwynnnplaine/pi-github@0.7.0"], installers), { ok: true, paths: [dir] });
});

test("a package the user did not install is installed once into the cache and reused", async () => {
	const root = tempRoot();
	const cache = fakeCache(root);
	const installers: Installers = { user: nobody, cache };
	const first = await resolveBuilderExtensions(["npm:pi-lens"], installers);
	const second = await resolveBuilderExtensions(["npm:pi-lens"], installers);
	assert.deepEqual(first, { ok: true, paths: [join(root, "cache", "npm_pi-lens")] });
	assert.deepEqual(second, first);
	assert.deepEqual(cache.installs, ["npm:pi-lens"]);
});

test("built-ins and paths are passed as they are; a missing path or a failed install stops the build", async () => {
	const root = tempRoot();
	const guard = join(root, "guard.ts");
	writeFileSync(guard, "export default () => {};");
	const installers: Installers = { user: nobody, cache: fakeCache(root, "npm ERR! 404") };
	assert.deepEqual(await resolveBuilderExtensions(["builtin:mcp", guard], installers), { ok: true, paths: ["builtin:mcp", guard] });
	assert.deepEqual(await resolveBuilderExtensions([join(root, "missing.ts")], installers), { ok: false, error: `builder extension ${root}/missing.ts does not exist` });
	assert.deepEqual(await resolveBuilderExtensions(["npm:no-such-package"], installers), { ok: false, error: "could not install builder extension npm:no-such-package: npm ERR! 404" });
});
