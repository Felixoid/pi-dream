import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { type NoteFile, normalizeRemote, readNotes } from "./format.ts";

const execFileAsync = promisify(execFile);

export async function originRemote(cwd: string): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("git", ["-C", cwd, "remote", "get-url", "origin"], { timeout: 5000 });
		return stdout.trim() ? normalizeRemote(stdout) : undefined;
	} catch {
		return undefined;
	}
}

export interface Memory {
	remote?: string;
	core: NoteFile[];
	project: NoteFile[];
	situational: NoteFile[];
	warnings: string[];
}

export async function readMemory(memoryRoot: string, remote: string | undefined): Promise<Memory> {
	const active = (files: NoteFile[]) => files.filter((f) => f.note.status === "active");
	const core = await readNotes(memoryRoot, "notes/core");
	const situational = await readNotes(memoryRoot, "notes/situational");
	const warnings = [...core.warnings, ...situational.warnings];
	let project: NoteFile[] = [];
	if (remote) {
		const read = await readNotes(memoryRoot, `notes/project/${remote}`);
		warnings.push(...read.warnings);
		project = read.notes.filter((f) => {
			if (f.note.project === remote) return true;
			warnings.push(`${f.path}: skipped, its project ${f.note.project} does not match the folder`);
			return false;
		});
	}
	const memory: Memory = { core: active(core.notes), project: active(project), situational: active(situational.notes), warnings };
	if (remote) memory.remote = remote;
	return memory;
}

const INTRO =
	"These notes are lessons from past sessions with this user, distilled by a dream and approved by the user. " +
	"Apply the ones that fit the current task; they describe how the user and you work best together.";

function full(file: NoteFile): string {
	return `### ${file.path}\n${file.note.body.trim()}`;
}

function indexLine(memoryRoot: string, file: NoteFile): string {
	return `- ${join(memoryRoot, file.path)}: ${file.note.when ?? "(no when line)"}`;
}

/** Renders the prompt section, or undefined when there is nothing to load. */
export function renderMemory(memory: Memory, memoryRoot: string, budgetBytes: number): { text?: string; warnings: string[] } {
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
	if (inFull.length > 0) parts.push(`## Project notes for ${memory.remote}\n\n${inFull.map(full).join("\n\n")}`);
	if (indexed.length > 0) {
		parts.push(
			`## More project notes for ${memory.remote}\n\nOver the memory budget; open one with read when it applies:\n${indexed.map((f) => indexLine(memoryRoot, f)).join("\n")}`,
		);
		warnings.push(`memory budget ${budgetBytes} bytes: listed as an index instead of in full: ${indexed.map((f) => f.path).join(", ")}`);
	}
	if (situational.length > 0) {
		parts.push(`## Situational notes\n\nOpen one with read when its situation applies:\n${situational.map((f) => indexLine(memoryRoot, f)).join("\n")}`);
	}
	return { text: parts.join("\n\n"), warnings };
}
