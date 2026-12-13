import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DreamConfig } from "../core/config.ts";
import { writeAtomic } from "../core/files.ts";
import { parseCandidate, serializeCandidate } from "../core/candidate.ts";
import { inMemory } from "../core/memory.ts";
import { sessionPrivacy } from "../core/privacy.ts";
import { count, plural, stripDatePrefix } from "../core/text.ts";

const SESSION_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** A file of the shared memory and the sessions it cites, sorted by what this host knows of them. */
export interface MoveItem {
	/** Relative to the shared memory. */
	rel: string;
	private: number;
	shared: number;
	/** Sessions this host has no file for, such as another host's. */
	unknown: number;
	/** What the list the user edits starts with, for a file in `ask`. */
	suggest?: "move" | "keep";
}

export interface MovePlan {
	/** Candidates and rejected files citing a private session, whose evidence describes the work, and project notes from private sessions only: moved after one confirm. */
	auto: MoveItem[];
	/** Other files citing a private session: the user decides, general notes and ideas suggested to stay. */
	ask: MoveItem[];
	/** No private session this host knows of, but some it does not know: left for the host that dreamed them. */
	unknown: MoveItem[];
}

/** Session ID to privacy, from the headers of this host's session files. */
async function sessionPrivacies(config: DreamConfig): Promise<Map<string, "private" | "shared">> {
	const map = new Map<string, "private" | "shared">();
	for (const dir of await readdir(config.sessionsDir, { withFileTypes: true }).catch(() => [])) {
		if (!dir.isDirectory()) continue;
		for (const name of await readdir(join(config.sessionsDir, dir.name)).catch(() => [] as string[])) {
			if (!name.endsWith(".jsonl")) continue;
			const first = (await readFile(join(config.sessionsDir, dir.name, name), "utf8").catch(() => "")).split("\n", 1)[0] ?? "";
			try {
				const header = JSON.parse(first) as { id?: unknown; cwd?: unknown };
				if (typeof header.id === "string") map.set(header.id, sessionPrivacy(typeof header.cwd === "string" ? header.cwd : undefined, config));
			} catch {
				// Not a session file.
			}
		}
	}
	return map;
}

async function markdownFiles(root: string, folder: string): Promise<string[]> {
	const found: string[] = [];
	for (const entry of await readdir(join(root, folder), { withFileTypes: true, recursive: true }).catch(() => [])) {
		if (entry.isFile() && entry.name.endsWith(".md")) found.push(join(entry.parentPath, entry.name).slice(root.length + 1));
	}
	return found.sort();
}

/** A rejected file keeps no evidence; the proposal it came from may still be in a kept run's out/. */
async function rejectedEvidence(config: DreamConfig, rel: string): Promise<string> {
	const slug = `${stripDatePrefix(basename(rel, ".md"))}.md`;
	let text = "";
	for (const run of await readdir(join(config.dreamDir, "runs")).catch(() => [] as string[])) {
		text += await readFile(join(config.dreamDir, "runs", run, "out", slug), "utf8").catch(() => "");
	}
	return text;
}

/**
 * Sorts the shared memory's notes, ideas, candidates and rejected files by the sessions they cite:
 * the seen lines of notes and ideas, the evidence of candidates, and for rejected files the
 * proposal a kept run still has.
 */
export async function planMove(config: DreamConfig): Promise<MovePlan> {
	const privacy = await sessionPrivacies(config);
	const plan: MovePlan = { auto: [], ask: [], unknown: [] };
	const files = [...(await markdownFiles(config.memoryRoot, "notes")), ...(await markdownFiles(config.memoryRoot, "ideas")), ...(await markdownFiles(config.memoryRoot, "candidates")), ...(await markdownFiles(config.memoryRoot, "rejected"))];
	for (const rel of files) {
		const own = await readFile(join(config.memoryRoot, rel), "utf8");
		const text = rel.startsWith("rejected/") ? `${own}\n${await rejectedEvidence(config, rel)}` : own;
		const sessions = [...new Set(text.match(SESSION_ID) ?? [])];
		const item: MoveItem = { rel, private: 0, shared: 0, unknown: 0 };
		for (const id of sessions) item[privacy.get(id) ?? "unknown"]++;
		if (item.private === 0) {
			if (item.unknown > 0 && item.shared === 0) plan.unknown.push(item);
			continue;
		}
		const evidence = rel.startsWith("candidates/") || rel.startsWith("rejected/");
		const project = rel.startsWith("notes/project/");
		if (evidence || (project && item.shared === 0 && item.unknown === 0)) plan.auto.push(item);
		else plan.ask.push({ ...item, suggest: project ? "move" : "keep" });
	}
	return plan;
}

/** A pending new note's target moves with it, so approving it writes into the private memory. */
function privateCandidateText(text: string): string {
	const parsed = parseCandidate(text);
	if (!parsed.ok || parsed.candidate.action !== "new" || !parsed.candidate.target) return text;
	return serializeCandidate({ ...parsed.candidate, target: inMemory(parsed.candidate.target, true) });
}

/**
 * Moves one file of the shared memory to the same place in the private one, refusing to overwrite.
 * Written first and removed after, which also works when the two memories sit on different disks.
 */
export async function moveToPrivate(config: DreamConfig, rel: string): Promise<void> {
	const from = join(config.memoryRoot, rel);
	const to = join(config.privateMemoryRoot, rel);
	if (existsSync(to)) throw new Error(`${inMemory(rel, true)} exists already`);
	await mkdir(dirname(to), { recursive: true, mode: 0o700 });
	const text = await readFile(from, "utf8");
	await writeFile(to, rel.startsWith("candidates/") ? privateCandidateText(text) : text, { flag: "wx", mode: 0o600 });
	await rm(from);
}

/** The subjects outcome events give a file: its slug without a date, and for a note its path. */
function subjectsOf(rel: string): string[] {
	return [rel, stripDatePrefix(basename(rel, ".md"))];
}

/**
 * Moves the outcome events about moved files from this host's shared logs (its own and the backfill)
 * to the same logs in the private memory. Other hosts' logs are theirs to rewrite. Returns how many moved.
 */
export async function moveOutcomes(config: DreamConfig, moved: readonly string[]): Promise<number> {
	const subjects = new Set(moved.flatMap(subjectsOf));
	let count = 0;
	for (const name of [`${config.host}.jsonl`, "backfill.jsonl"]) {
		const file = join(config.memoryRoot, "outcomes", name);
		const lines = (await readFile(file, "utf8").catch(() => "")).split("\n").filter((l) => l.trim());
		const about = (line: string) => {
			try {
				return subjects.has(String((JSON.parse(line) as { subject?: unknown }).subject));
			} catch {
				return false;
			}
		};
		const going = lines.filter(about);
		if (going.length === 0) continue;
		await mkdir(join(config.privateMemoryRoot, "outcomes"), { recursive: true, mode: 0o700 });
		const target = join(config.privateMemoryRoot, "outcomes", name);
		const existing = await readFile(target, "utf8").catch(() => "");
		await writeAtomic(target, `${existing}${going.join("\n")}\n`);
		const staying = lines.filter((l) => !about(l));
		await writeAtomic(file, staying.length > 0 ? `${staying.join("\n")}\n` : "");
		count += going.length;
	}
	return count;
}

const LIST_HELP = [
	"# Each line: move or keep, then the file. Change the first word and save; cancel keeps all of them shared.",
	"# General notes and ideas start as keep: their text is usually general, and their seen lines only name sessions.",
];

/** The ask list as editable lines, and the files the saved text marks `move`. */
function listText(items: readonly MoveItem[]): string {
	return [...LIST_HELP, ...items.map((i) => `${i.suggest ?? "keep"} ${i.rel}  (${sessionWords(i)})`), ""].join("\n");
}

export function movesIn(text: string, items: readonly MoveItem[]): string[] {
	const known = new Set(items.map((i) => i.rel));
	return text
		.split("\n")
		.map((line) => /^move\s+(\S+)/.exec(line.trim())?.[1])
		.filter((rel): rel is string => rel !== undefined && known.has(rel));
}

function sessionWords(item: MoveItem): string {
	const parts = [`${item.private} private`, ...(item.shared > 0 ? [`${item.shared} shared`] : []), ...(item.unknown > 0 ? [`${item.unknown} from other hosts`] : [])];
	return `${parts.join(", ")} ${plural(item.private + item.shared + item.unknown, "session")}`;
}

/**
 * The one-time move from `/dream config`: evidence and private project notes move after one confirm,
 * the other files citing private sessions are chosen in one editable list, and the outcome events follow.
 */
export async function runMove(ctx: ExtensionContext, config: DreamConfig): Promise<void> {
	if (config.privatePaths.length === 0) {
		ctx.ui.notify("pi-dream: set privatePaths and save the settings first; the move sorts files by them.", "warning");
		return;
	}
	const plan = await planMove(config);
	if (plan.auto.length + plan.ask.length === 0) {
		const others = plan.unknown.length > 0 ? ` ${plan.unknown.length} cite only sessions from other hosts; run this there.` : "";
		ctx.ui.notify(`pi-dream: nothing in the shared memory cites a private session of this host.${others}`);
		return;
	}
	const summary = [
		`${count(plan.auto.length, "file")} move to ${config.privateMemoryRoot}: candidates and rejected files citing private sessions, and project notes from private sessions only:`,
		...plan.auto.map((i) => `- ${i.rel}`),
		...(plan.ask.length > 0 ? ["", `${plan.ask.length} other files cite private sessions; you choose them in one list next.`] : []),
		...(plan.unknown.length > 0 ? ["", `${plan.unknown.length} cite only sessions from other hosts and stay; run this there too.`] : []),
	].join("\n");
	if (!(await ctx.ui.confirm("Move private content?", summary))) return;
	const moved: string[] = [];
	const failed: string[] = [];
	const move = async (rel: string) => {
		try {
			await moveToPrivate(config, rel);
			moved.push(rel);
		} catch (error) {
			failed.push(`${rel}: ${(error as Error).message}`);
		}
	};
	for (const item of plan.auto) await move(item.rel);
	if (plan.ask.length > 0) {
		const text = await ctx.ui.editor("Which of these move to the private memory?", listText(plan.ask));
		for (const rel of text === undefined ? [] : movesIn(text, plan.ask)) await move(rel);
	}
	const events = await moveOutcomes(config, moved);
	const lines = [
		`pi-dream: moved ${count(moved.length, "file")} and ${count(events, "outcome event")} to the private memory.`,
		"Nextcloud and similar services keep old versions and a trash: purge the moved files there by hand.",
		...(failed.length > 0 ? ["Not moved:", ...failed.map((f) => `- ${f}`)] : []),
	];
	ctx.ui.notify(lines.join("\n"), failed.length > 0 ? "warning" : "info");
}
