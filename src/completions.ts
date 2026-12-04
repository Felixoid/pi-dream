import { THINKING_LEVELS } from "./config.ts";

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
	{ value: "cancel", label: "cancel", description: "stop the running dream" },
	{ value: "config", label: "config", description: "change pi-dream settings" },
	{ value: "ideas", label: "ideas", description: "act on approved tooling ideas" },
];
const FLAGS = ["--model", "--thinking", "--keep-digests"];

/** Suggestions for `/dream <args>`: subcommands, flags, then models or thinking levels after their flag. */
export function dreamCompletions(text: string, models: readonly ModelChoice[], workerModels?: ReadonlySet<string>): Completion[] | null {
	const lastSpace = text.lastIndexOf(" ");
	const head = text.slice(0, lastSpace + 1);
	const current = text.slice(lastSpace + 1);
	const done = head.trim().split(/\s+/).filter(Boolean);
	const previous = done.at(-1);
	let items: Completion[];
	if (SUBCOMMANDS.some((s) => s.value === done[0])) return null;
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
		const flags = FLAGS.filter((f) => !done.includes(f) && f.startsWith(current)).map((f) => ({ value: `${head}${f} `, label: f }));
		items = done.length === 0 ? [...SUBCOMMANDS.filter((s) => s.value.startsWith(current)), ...flags] : flags;
	}
	return items.length > 0 ? items : null;
}
