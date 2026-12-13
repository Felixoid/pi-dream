import { DynamicBorder, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import {
	Container,
	type Focusable,
	fuzzyFilter,
	Input,
	type KeybindingsManager,
	type SelectItem,
	SelectList,
	type SelectListTheme,
	Spacer,
	Text,
	type TUI,
} from "@earendil-works/pi-tui";

const MAX_VISIBLE = 12;
const LIST_KEYS = ["tui.select.up", "tui.select.down", "tui.select.pageUp", "tui.select.pageDown", "tui.select.confirm", "tui.select.cancel"] as const;

/** Best fuzzy matches first; an option typed out in full goes to the top, so its exact text always picks it. */
export function filterOptions(options: readonly string[], query: string): string[] {
	const q = query.trim().toLowerCase();
	if (!q) return [...options];
	const matched = fuzzyFilter([...options], q, (o) => o);
	const exact = matched.filter((o) => o.toLowerCase() === q);
	return [...exact, ...matched.filter((o) => o.toLowerCase() !== q)];
}

/** Colors from the theme pi passes in, the same ones as pi's own select lists. */
function listTheme(theme: Theme): SelectListTheme {
	const muted = (text: string) => theme.fg("muted", text);
	const accent = (text: string) => theme.fg("accent", text);
	return { selectedPrefix: accent, selectedText: accent, description: muted, scrollInfo: muted, noMatch: muted };
}

export interface PickerSetup {
	tui: Pick<TUI, "requestRender">;
	theme: Theme;
	keybindings: KeybindingsManager;
	title: string;
	options: readonly string[];
	done: (choice: string | undefined) => void;
}

/** A select list with a search line above it: typing filters, the arrow keys, enter and escape work the list. */
export class FuzzyPicker extends Container implements Focusable {
	readonly title: string;
	readonly options: readonly string[];
	private readonly tui: Pick<TUI, "requestRender">;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly done: (choice: string | undefined) => void;
	private readonly input = new Input();
	private readonly listContainer = new Container();
	private list: SelectList | undefined;
	private _focused = false;

	constructor(setup: PickerSetup) {
		super();
		const { theme, title } = setup;
		this.title = title;
		this.options = setup.options;
		this.tui = setup.tui;
		this.theme = theme;
		this.keybindings = setup.keybindings;
		this.done = setup.done;
		this.addChild(new DynamicBorder((text: string) => theme.fg("border", text)));
		this.addChild(new Text(theme.fg("accent", theme.bold(title)), 0, 0));
		this.addChild(new Text(theme.fg("muted", "Type to filter, enter picks, escape cancels"), 0, 0));
		this.addChild(new Spacer(1));
		this.addChild(this.input);
		this.addChild(new Spacer(1));
		this.addChild(this.listContainer);
		this.addChild(new DynamicBorder((text: string) => theme.fg("border", text)));
		this.rebuildList();
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	private rebuildList(): void {
		const items: SelectItem[] = filterOptions(this.options, this.input.getValue()).map((o) => ({ value: o, label: o }));
		this.listContainer.clear();
		if (items.length === 0) {
			this.list = undefined;
			this.listContainer.addChild(new Text(this.theme.fg("muted", "  No matches"), 0, 0));
			return;
		}
		this.list = new SelectList(items, MAX_VISIBLE, listTheme(this.theme));
		this.list.onSelect = (item) => this.done(item.value);
		this.list.onCancel = () => this.done(undefined);
		this.listContainer.addChild(this.list);
	}

	handleInput(data: string): void {
		const forList = LIST_KEYS.some((key) => this.keybindings.matches(data, key));
		if (forList && this.list) this.list.handleInput(data);
		else if (forList && this.keybindings.matches(data, "tui.select.cancel")) this.done(undefined);
		else if (!forList) {
			this.input.handleInput(data);
			this.rebuildList();
		}
		this.tui.requestRender();
	}
}

/** `ctx.ui.select` with a search line, for lists too long to scroll; outside the terminal UI it is the plain select. */
export async function searchableSelect(ctx: ExtensionContext, title: string, options: string[]): Promise<string | undefined> {
	if (ctx.mode !== "tui") return ctx.ui.select(title, options);
	return ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) => new FuzzyPicker({ tui, theme, keybindings, title, options, done }));
}
