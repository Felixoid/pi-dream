import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type DreamConfig, memoryRootUsable } from "./config.ts";
import { inMemory, type Memories, memoriesOf, memoryFile, privacyOrder, rootFor } from "./memory.ts";
import { type Note, parseNote } from "./note.ts";
import { projectKey } from "./project.ts";

export interface NoteFile {
	/** Relative to the memory root, with forward slashes. */
	path: string;
	note: Note;
	text: string;
}

/** Reads the `.md` notes directly in one folder; invalid notes are skipped with a warning naming the file. */
export async function readNotes(memoryRoot: string, relDir: string): Promise<{ notes: NoteFile[]; warnings: string[] }> {
	let names: string[];
	try {
		names = (await readdir(join(memoryRoot, relDir))).filter((name) => name.endsWith(".md")).sort();
	} catch {
		return { notes: [], warnings: [] };
	}
	const notes: NoteFile[] = [];
	const warnings: string[] = [];
	for (const name of names) {
		const path = `${relDir}/${name}`;
		let text: string;
		try {
			text = await readFile(join(memoryRoot, path), "utf8");
		} catch (error) {
			warnings.push(`${path}: ${(error as Error).message}`);
			continue;
		}
		const parsed = parseNote(text);
		if (parsed.ok) notes.push({ path, note: parsed.note, text });
		else warnings.push(`${path}: skipped, ${parsed.error}`);
	}
	return { notes, warnings };
}

export interface Memory {
	projectKey?: string;
	core: NoteFile[];
	project: NoteFile[];
	situational: NoteFile[];
	warnings: string[];
}

/** One kind of note from both memories; a private note's path says `private/`. */
async function readBoth(memories: Memories, folder: string): Promise<{ notes: NoteFile[]; warnings: string[] }> {
	const notes: NoteFile[] = [];
	const warnings: string[] = [];
	for (const isPrivate of privacyOrder(memories)) {
		const read = await readNotes(rootFor(memories, isPrivate), folder);
		notes.push(...read.notes.map((f) => ({ ...f, path: inMemory(f.path, isPrivate) })));
		warnings.push(...read.warnings);
	}
	return { notes, warnings };
}

export async function readMemory(memories: Memories, projectKey: string | undefined): Promise<Memory> {
	const active = (files: NoteFile[]) => files.filter((f) => f.note.status === "active");
	const core = await readBoth(memories, "notes/core");
	const situational = await readBoth(memories, "notes/situational");
	const warnings = [...core.warnings, ...situational.warnings];
	let projectNotes: NoteFile[] = [];
	if (projectKey) {
		const read = await readBoth(memories, "notes/project");
		warnings.push(...read.warnings);
		projectNotes = read.notes.filter((f) => f.note.projects?.includes(projectKey));
	}
	const memory: Memory = { core: active(core.notes), project: active(projectNotes), situational: active(situational.notes), warnings };
	if (projectKey) memory.projectKey = projectKey;
	return memory;
}

const INTRO =
	"These notes are lessons from past sessions with this user, distilled by a dream and approved by the user. " +
	"Apply the ones that fit the current task; they describe how the user and you work best together.";

function full(file: NoteFile): string {
	return `### ${file.path}\n${file.note.body.trim()}`;
}

function indexLine(memories: Memories, file: NoteFile): string {
	return `- ${memoryFile(memories, file.path)}: ${file.note.when ?? "(no when line)"}`;
}

/** Renders the prompt section, or undefined when there is nothing to load. */
export function renderMemory(memory: Memory, memories: Memories, budgetBytes: number): { text?: string; warnings: string[] } {
	const { core, project, situational } = memory;
	if (core.length + project.length + situational.length === 0) return { warnings: [] };
	const parts: string[] = [INTRO];
	if (core.length > 0) parts.push(`## Core notes\n\n${core.map(full).join("\n\n")}`);
	let used = Buffer.byteLength(parts.join("\n\n"));
	const warnings: string[] = [];
	if (used > budgetBytes) warnings.push(`core notes alone take ${used} bytes, over the ${budgetBytes} byte memory budget`);
	const inFull: NoteFile[] = [];
	const indexed: NoteFile[] = [];
	for (const file of project) {
		const size = Buffer.byteLength(full(file)) + 2;
		if (used + size <= budgetBytes) {
			inFull.push(file);
			used += size;
		} else indexed.push(file);
	}
	if (inFull.length > 0) parts.push(`## Project notes for ${memory.projectKey}\n\n${inFull.map(full).join("\n\n")}`);
	if (indexed.length > 0) {
		parts.push(
			`## More project notes for ${memory.projectKey}\n\nOver the memory budget; open one with read when it applies:\n${indexed.map((f) => indexLine(memories, f)).join("\n")}`,
		);
		warnings.push(`memory budget ${budgetBytes} bytes: listed as an index instead of in full: ${indexed.map((f) => f.path).join(", ")}`);
	}
	if (situational.length > 0) {
		parts.push(`## Situational notes\n\nOpen one with read when its situation applies:\n${situational.map((f) => indexLine(memories, f)).join("\n")}`);
	}
	return { text: parts.join("\n\n"), warnings };
}

/** The memory section for a session started in `cwd`, or none, with what got in the way of loading it. */
export async function sessionMemory(config: DreamConfig, cwd: string): Promise<{ text?: string; warnings: string[] }> {
	if (!memoryRootUsable(config)) return { warnings: [`memory root ${config.memoryRoot} is unavailable (its parent folder does not exist); no memory loaded`] };
	if (!existsSync(config.memoryRoot)) return { warnings: [] };
	try {
		const memories = memoriesOf(config);
		const memory = await readMemory(memories, await projectKey(cwd, config.home));
		const rendered = renderMemory(memory, memories, config.budgetBytes);
		return { ...(rendered.text ? { text: rendered.text } : {}), warnings: [...memory.warnings, ...rendered.warnings] };
	} catch (error) {
		return { warnings: [`could not read memory: ${(error as Error).message}`] };
	}
}
