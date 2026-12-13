import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type Note, parseNote } from "./note.ts";

export function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/** Writes through a temp file in the same folder and a rename, so a reader never sees half a file. */
export async function writeAtomic(file: string, text: string, mode?: number): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const temp = join(dirname(file), `.${basename(file)}.${process.pid}.tmp`);
	try {
		await writeFile(temp, text, mode === undefined ? {} : { mode });
		await rename(temp, file);
	} catch (error) {
		await rm(temp, { force: true });
		throw error;
	}
}

/** Creates `<base>.md`, or `<base>-2.md` and so on, never overwriting; returns the file name used. */
export async function writeUnique(dir: string, base: string, text: string): Promise<string> {
	await mkdir(dir, { recursive: true });
	for (let n = 1; ; n++) {
		const name = n === 1 ? `${base}.md` : `${base}-${n}.md`;
		try {
			await writeFile(join(dir, name), text, { flag: "wx" });
			return name;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}

export interface NoteText {
	text: string;
	/** Absent when the file is not a valid note. */
	note?: Note;
}

export async function readNoteFile(file: string): Promise<NoteText | undefined> {
	const text = await readFile(file, "utf8").catch(() => undefined);
	if (text === undefined) return undefined;
	const parsed = parseNote(text);
	return parsed.ok ? { text, note: parsed.note } : { text };
}
