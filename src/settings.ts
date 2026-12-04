import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hostname as osHostname } from "node:os";
import {
	DEFAULT_SKIP_PREFIXES,
	type Environment,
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

type Kind = "model" | "thinking" | "number" | "text" | "list";

interface Field {
	key: string;
	kind: Kind;
	/** What the setting means when it is not in config.json. */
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

/** Asks for one setting's new value; undefined keeps it, null resets it to the default. */
async function pick(ctx: ExtensionContext, field: Field, current: unknown, models: readonly ModelChoice[]): Promise<unknown> {
	const reset = `${RESET} (${field.fallback})`;
	if (field.kind === "model" || field.kind === "thinking") {
		const values = field.kind === "model" ? models.map((m) => `${m.provider}/${m.id}`) : [...THINKING_LEVELS];
		const choice = await ctx.ui.select(`${field.key} (now ${current === undefined ? field.fallback : show(current)})`, [reset, ...values]);
		if (choice === undefined) return undefined;
		return choice === reset ? null : choice;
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

/** Drops values equal to their default, so config.json keeps only what the user changed. */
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

/** `/dream config`: one menu of every setting, saved to config.json only on Save. */
export async function runSettings(ctx: ExtensionContext, environment: Environment, models: readonly ModelChoice[]): Promise<void> {
	const dirs = resolveDirs(environment);
	const warnings: string[] = [];
	const draft: Record<string, unknown> = { ...readConfigFile(dirs.configFile, warnings) };
	if (warnings.length > 0) ctx.ui.notify(["pi-dream:", ...warnings].join("\n"), "warning");
	const all = fields(environment.hostname);
	const title = [
		"pi-dream settings",
		`Dream dir: ${dirs.dreamDir} (${dirs.dreamDirSource === "default" ? "default; set PI_DREAM_DIR to change it" : `from ${dirs.dreamDirSource}`})`,
		`Memory: ${dirs.memoryRoot} (${dirs.memoryRootSource === "default" ? "default; set PI_DREAM_MEMORY to change it" : `from ${dirs.memoryRootSource}`})`,
		`Config file: ${dirs.configFile}`,
	].join("\n");
	for (;;) {
		const options = [...all.map((f) => line(f, draft)), SAVE, CANCEL];
		const choice = await ctx.ui.select(title, options);
		if (choice === undefined || choice === CANCEL) {
			ctx.ui.notify("pi-dream: settings not changed.");
			return;
		}
		if (choice === SAVE) {
			if (draft.model !== undefined && !isModelRef(draft.model)) {
				ctx.ui.notify("pi-dream: model must look like provider/model.", "error");
				continue;
			}
			await writeAtomic(dirs.configFile, `${JSON.stringify(compact(draft), null, 2)}\n`);
			ctx.ui.notify(`pi-dream: saved ${dirs.configFile}; it applies to the next /dream.`);
			return;
		}
		const field = all[options.indexOf(choice)];
		if (!field) continue;
		const value = await pick(ctx, field, draft[field.key], models);
		if (value === null) delete draft[field.key];
		else if (value !== undefined) draft[field.key] = value;
	}
}
