import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import {
	DEFAULT_SKIP_PREFIXES,
	type Environment,
	expandHome,
	isModelRef,
	NUMERIC_DEFAULTS,
	type NumericKey,
	readConfigFile,
	resolveDirs,
	shortHost,
	THINKING_LEVELS,
} from "./config.ts";
import type { ModelChoice } from "./completions.ts";
import { writeAtomic } from "./files.ts";
import { searchableSelect } from "./pick.ts";
import { UNAVAILABLE_HINT } from "./worker-models.ts";

type Kind = "model" | "thinking" | "number" | "text" | "list" | "extensions";

interface Field {
	key: string;
	kind: Kind;
	/** What the setting means when it is not in settings.json. */
	fallback: string;
}

const RESET = "Reset to default";
const SET = "Set a value…";
const SAVE = "Save";
const CANCEL = "Cancel";

function fields(hostname: string | undefined): Field[] {
	return [
		{ key: "model", kind: "model", fallback: "the session's model" },
		{ key: "thinking", kind: "thinking", fallback: "pi's default" },
		{ key: "host", kind: "text", fallback: shortHost(hostname ?? osHostname()) },
		...Object.entries(NUMERIC_DEFAULTS).map(([key, value]) => ({ key, kind: "number" as const, fallback: String(value) })),
		{ key: "workerExtensions", kind: "extensions", fallback: "none" },
		{ key: "skipSessionNamePrefixes", kind: "list", fallback: DEFAULT_SKIP_PREFIXES.map((p) => JSON.stringify(p)).join(", ") },
		{ key: "sessionsDir", kind: "text", fallback: "pi's sessions folder" },
	];
}

function show(value: unknown): string {
	if (Array.isArray(value)) return value.map((v) => JSON.stringify(v)).join(", ");
	return String(value);
}

function line(field: Field, draft: Record<string, unknown>): string {
	const value = draft[field.key];
	return value === undefined ? `${field.key}: ${field.fallback} (default)` : `${field.key}: ${show(value)}`;
}

/** Labels a model the worker cannot load, so picking it is a visible choice rather than a later failure. */
const UNAVAILABLE_MARK = " (not available to the worker)";

/** Lists the models the worker can use first, then the session's other models, marked. */
function modelOptions(models: readonly ModelChoice[], workerModels: ReadonlySet<string> | undefined): string[] {
	const refs = models.map((m) => `${m.provider}/${m.id}`);
	if (!workerModels) return refs;
	return [...refs.filter((r) => workerModels.has(r)), ...refs.filter((r) => !workerModels.has(r)).map((r) => r + UNAVAILABLE_MARK)];
}

const ADD_PATH = "Add a path…";
const DONE = "Done";

/** Stored as `~/…` when under home, so one config works on hosts with the same layout. */
function tilde(path: string, home: string): string {
	if (path === home) return "~";
	return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** A toggle list over the discovered extensions, plus any path typed in; returns the chosen paths, or undefined to keep. */
async function pickExtensions(ctx: ExtensionContext, current: unknown, candidates: readonly string[], home: string): Promise<unknown> {
	const chosen = new Set((Array.isArray(current) ? (current as string[]) : []).map((p) => tilde(expandHome(p, home), home)));
	const known = candidates.map((p) => tilde(p, home));
	const reset = `${RESET} (none)`;
	for (;;) {
		const listed = [...known, ...[...chosen].filter((p) => !known.includes(p))];
		const rows = listed.map((p) => `${chosen.has(p) ? "[x]" : "[ ]"} ${p}`);
		const title = `workerExtensions: extensions the worker loads, for providers it lacks (${chosen.size} selected)`;
		const choice = await searchableSelect(ctx, title, [reset, ...rows, ADD_PATH, DONE]);
		if (choice === undefined) return undefined;
		if (choice === reset) return null;
		if (choice === DONE) return chosen.size > 0 ? [...chosen] : null;
		if (choice === ADD_PATH) {
			const typed = (await ctx.ui.input("Extension path:", "~/.pi/agent/extensions/"))?.trim();
			if (!typed) continue;
			if (existsSync(expandHome(typed, home))) chosen.add(tilde(expandHome(typed, home), home));
			else ctx.ui.notify(`pi-dream: ${typed} does not exist.`, "error");
			continue;
		}
		const path = listed[rows.indexOf(choice)];
		if (path === undefined) continue;
		if (chosen.has(path)) chosen.delete(path);
		else chosen.add(path);
	}
}

/** Asks for one setting's new value; undefined keeps it, null resets it to the default. */
async function pick(ctx: ExtensionContext, field: Field, current: unknown, models: readonly ModelChoice[], workerModels: ReadonlySet<string> | undefined): Promise<unknown> {
	const reset = `${RESET} (${field.fallback})`;
	if (field.kind === "model" || field.kind === "thinking") {
		const values = field.kind === "model" ? modelOptions(models, workerModels) : [...THINKING_LEVELS];
		const choice = await searchableSelect(ctx, `${field.key} (now ${current === undefined ? field.fallback : show(current)})`, [reset, ...values]);
		if (choice === undefined) return undefined;
		if (choice === reset) return null;
		if (!choice.endsWith(UNAVAILABLE_MARK)) return choice;
		const model = choice.slice(0, -UNAVAILABLE_MARK.length);
		ctx.ui.notify(`pi-dream: ${model} is ${UNAVAILABLE_HINT}; /dream will refuse it until then.`, "warning");
		return model;
	}
	const choice = await ctx.ui.select(`${field.key} (now ${current === undefined ? field.fallback : show(current)})`, [reset, SET]);
	if (choice === undefined) return undefined;
	if (choice === reset) return null;
	for (;;) {
		const text = (await ctx.ui.input(`${field.key}:`, current === undefined ? field.fallback : show(current)))?.trim();
		if (!text) return undefined;
		if (field.kind === "text") return text;
		if (field.kind === "list") return text.split(",").map((p) => p.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
		const n = Number(text);
		if (Number.isInteger(n) && n > 0) return n;
		ctx.ui.notify(`pi-dream: ${field.key} must be a positive whole number.`, "error");
	}
}

/** Drops values equal to their default, so settings.json keeps only what the user changed. */
function compact(draft: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(draft)) {
		if (value === undefined) continue;
		if (key in NUMERIC_DEFAULTS && value === NUMERIC_DEFAULTS[key as NumericKey]) continue;
		if (key === "skipSessionNamePrefixes" && JSON.stringify(value) === JSON.stringify(DEFAULT_SKIP_PREFIXES)) continue;
		out[key] = value;
	}
	return out;
}

/** `/dream config`: one menu of every setting, saved to settings.json only on Save. */
export interface SettingsSources {
	models: readonly ModelChoice[];
	workerModelsFor: (extensions: readonly string[]) => Promise<Set<string> | undefined>;
	/** Extensions found on this host, offered in the workerExtensions picker. */
	extensions: readonly string[];
}

export async function runSettings(ctx: ExtensionContext, environment: Environment, sources: SettingsSources): Promise<void> {
	const dirs = resolveDirs(environment);
	const warnings: string[] = [];
	const draft: Record<string, unknown> = { ...readConfigFile(dirs.settingsFile, warnings) };
	if (warnings.length > 0) ctx.ui.notify(["pi-dream:", ...warnings].join("\n"), "warning");
	const all = fields(environment.hostname);
	const title = [
		"pi-dream settings",
		`Dream dir: ${dirs.dreamDir} (${dirs.dreamDirSource === "default" ? "default; set PI_DREAM_DIR to change it" : `from ${dirs.dreamDirSource}`})`,
		`Memory: ${dirs.memoryRoot} (${dirs.memoryRootSource === "default" ? "default; set PI_DREAM_MEMORY to change it" : `from ${dirs.memoryRootSource}`})`,
		`Settings file: ${dirs.settingsFile}`,
	].join("\n");
	for (;;) {
		const options = [...all.map((f) => line(f, draft)), SAVE, CANCEL];
		const choice = await searchableSelect(ctx, title, options);
		if (choice === undefined || choice === CANCEL) {
			ctx.ui.notify("pi-dream: settings not changed.");
			return;
		}
		if (choice === SAVE) {
			if (draft.model !== undefined && !isModelRef(draft.model)) {
				ctx.ui.notify("pi-dream: model must look like provider/model.", "error");
				continue;
			}
			await writeAtomic(dirs.settingsFile, `${JSON.stringify(compact(draft), null, 2)}\n`);
			ctx.ui.notify(`pi-dream: saved ${dirs.settingsFile}; it applies to the next /dream.`);
			return;
		}
		const field = all[options.indexOf(choice)];
		if (!field) continue;
		const extensions = Array.isArray(draft.workerExtensions) ? (draft.workerExtensions as string[]).map((p) => expandHome(p, dirs.home)) : [];
		const value =
			field.kind === "extensions"
				? await pickExtensions(ctx, draft[field.key], sources.extensions, dirs.home)
				: await pick(ctx, field, draft[field.key], sources.models, field.kind === "model" ? await sources.workerModelsFor(extensions) : undefined);
		if (value === null) delete draft[field.key];
		else if (value !== undefined) draft[field.key] = value;
	}
}
