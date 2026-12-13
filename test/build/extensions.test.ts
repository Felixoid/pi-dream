import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildInstallers, cacheUpdates, type Installers, type PackageInstaller, piInstallers, resolveBuilderExtensions, updateCache } from "../../src/build/extensions.ts";
import { tempRoot } from "../helpers.ts";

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

/** A stand-in for `pi install`, which prints its agent dir's settings and creates the package's folder there (`npm:broken` fails), and for `pi update`. */
function writeFakeInstaller(dir: string): string {
	const path = join(dir, "fake-install.mjs");
	writeFileSync(
		path,
		`import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [verb, source] = process.argv.slice(2);
if (verb === "update") {
  console.log("fake update " + source + " in " + process.env.PI_CODING_AGENT_DIR);
  process.exit(0);
}
const agentDir = process.env.PI_CODING_AGENT_DIR;
console.log("fake " + verb + " " + source + " in " + agentDir + " with " + readFileSync(join(agentDir, "settings.json"), "utf8").trim());
if (source === "npm:broken") process.exit(3);
mkdirSync(join(agentDir, "npm", "node_modules", source.slice(4)), { recursive: true });
`,
	);
	return path;
}

test("a build installs into the cache with pi install in a child process, writing its output to the log", async () => {
	const root = realpathSync(tempRoot());
	const agentDir = join(root, "agent");
	const dreamDir = join(root, "dreams");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ npmCommand: ["pnpm"] }));
	const log = join(root, "install.log");
	const env = { PI_DREAM_WORKER_COMMAND: `${process.execPath} ${writeFakeInstaller(root)}` };
	const installers = buildInstallers({ agentDir, dreamDir, cwd: root }, env, log);
	const cacheDir = join(dreamDir, "extensions");
	assert.deepEqual(await resolveBuilderExtensions(["npm:pi-lens"], installers), { ok: true, paths: [join(cacheDir, "npm", "node_modules", "pi-lens")] });
	const settings = JSON.stringify({ npmCommand: ["pnpm"] }, null, 2);
	assert.equal(readFileSync(log, "utf8"), `fake install npm:pi-lens in ${cacheDir} with ${settings}\n`);
	const failed = await resolveBuilderExtensions(["npm:broken"], installers);
	assert.deepEqual(failed, { ok: false, error: `could not install builder extension npm:broken: pi install exited with 3; see ${log}` });
	assert.match(readFileSync(log, "utf8"), /fake install npm:broken in /);
	assert.equal(readFileSync(join(agentDir, "settings.json"), "utf8"), JSON.stringify({ npmCommand: ["pnpm"] }), "the user's settings stay as they were");
});

test("the cache updates with pi update --extensions in a child process, its output in the log", async () => {
	const root = realpathSync(tempRoot());
	const dreamDir = join(root, "dreams");
	const log = join(root, "update.log");
	await updateCache(dreamDir, { PI_DREAM_WORKER_COMMAND: `${process.execPath} ${writeFakeInstaller(root)}` }, log);
	assert.equal(readFileSync(log, "utf8"), `fake update --extensions in ${join(dreamDir, "extensions")}\n`);
});

test("the update check finds nothing to check in an empty cache, or one with only pinned packages", async () => {
	const root = realpathSync(tempRoot());
	assert.deepEqual(await cacheUpdates(join(root, "dreams"), 5000), []);
	mkdirSync(join(root, "dreams", "extensions"), { recursive: true });
	writeFileSync(join(root, "dreams", "extensions", "settings.json"), JSON.stringify({ packages: ["npm:pi-lens@1.0.0"] }));
	assert.deepEqual(await cacheUpdates(join(root, "dreams"), 5000), []);
});
