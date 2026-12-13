import { THINKING_LEVELS } from "../core/settings-schema.ts";

/** pi-tui's AutocompleteItem: `value` replaces the whole argument text typed so far. */
export interface Completion {
	value: string;
	label: string;
	description?: string;
}

export interface ModelChoice {
	provider: string;
	id: string;
	name?: string;
}

const SUBCOMMANDS: Completion[] = [
	{ value: "tidy", label: "tidy", description: "revisit the notes and ideas themselves" },
	{ value: "cancel", label: "cancel", description: "stop the running dream" },
	{ value: "config", label: "config", description: "change pi-dream settings" },
	{ value: "settings", label: "settings", description: "same as config" },
];
const FLAGS = ["--model", "--thinking", "--keep-digests"];
/** A tidy reads no transcripts, so it keeps no digests. */
const TIDY_FLAGS = ["--model", "--thinking"];

/** Suggestions for `/dream <args>`: subcommands, flags, then models or thinking levels after their flag. */
export function dreamCompletions(text: string, models: readonly ModelChoice[], workerModels?: ReadonlySet<string>): Completion[] | null {
	const lastSpace = text.lastIndexOf(" ");
	const head = text.slice(0, lastSpace + 1);
	const current = text.slice(lastSpace + 1);
	const done = head.trim().split(/\s+/).filter(Boolean);
	const previous = done.at(-1);
	let items: Completion[];
	const tidy = done[0] === "tidy";
	if (!tidy && SUBCOMMANDS.some((s) => s.value === done[0])) return null;
	if (previous === "--model") {
		const needle = current.toLowerCase();
		items = models
			.map((m) => ({ ref: `${m.provider}/${m.id}`, m }))
			.filter(({ ref, m }) => ref.toLowerCase().includes(needle) || (m.name ?? "").toLowerCase().includes(needle))
			.map(({ ref, m }) => ({
				value: `${head}${ref} `,
				label: m.id,
				description: workerModels && !workerModels.has(ref) ? `${m.provider}, not available to the worker` : m.provider,
			}));
	} else if (previous === "--thinking") {
		items = THINKING_LEVELS.filter((l) => l.startsWith(current)).map((l) => ({ value: `${head}${l} `, label: l }));
	} else {
		const flags = (tidy ? TIDY_FLAGS : FLAGS).filter((f) => !done.includes(f) && f.startsWith(current)).map((f) => ({ value: `${head}${f} `, label: f }));
		items = done.length === 0 ? [...SUBCOMMANDS.filter((s) => s.value.startsWith(current)), ...flags] : flags;
	}
	return items.length > 0 ? items : null;
}

const BUILD_SUBCOMMANDS: Completion[] = [
	{ value: "cancel", label: "cancel", description: "stop the running build" },
	{ value: "update", label: "update", description: "update the builder's cached extensions" },
];
const BUILD_FLAGS = ["--in", "--base", "--model", "--thinking"];

/** Suggestions for `/dream-build <args>`: a slug or subcommand first, then flags, models and thinking levels. */
export function buildCompletions(text: string, slugs: readonly string[], models: readonly ModelChoice[], workerModels?: ReadonlySet<string>): Completion[] | null {
	const lastSpace = text.lastIndexOf(" ");
	const head = text.slice(0, lastSpace + 1);
	const current = text.slice(lastSpace + 1);
	const done = head.trim().split(/\s+/).filter(Boolean);
	const previous = done.at(-1);
	if (BUILD_SUBCOMMANDS.some((s) => s.value === done[0])) return null;
	// A folder or a git ref: nothing to suggest.
	if (previous === "--in" || previous === "--base") return null;
	if (previous === "--model" || previous === "--thinking") return dreamCompletions(text, models, workerModels);
	const flags = BUILD_FLAGS.filter((f) => !done.includes(f) && f.startsWith(current)).map((f) => ({ value: `${head}${f} `, label: f }));
	const slugGiven = done.some((word, i) => !word.startsWith("--") && !BUILD_FLAGS.includes(done[i - 1] ?? ""));
	const ideas = slugGiven ? [] : slugs.filter((s) => s.startsWith(current)).map((s) => ({ value: `${head}${s} `, label: s, description: "open idea" }));
	const subcommands = done.length === 0 ? BUILD_SUBCOMMANDS.filter((s) => s.value.startsWith(current)) : [];
	const items = [...subcommands, ...ideas, ...flags];
	return items.length > 0 ? items : null;
}
