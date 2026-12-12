import { join } from "node:path";
import type { DreamConfig } from "./config.ts";
import type { Note, NoteKind } from "./format.ts";

/** The shared memory, which syncs, and the private one, which exists once private paths are set. */
export interface Memories {
	shared: string;
	private?: string;
}

export function memoriesOf(config: Pick<DreamConfig, "memoryRoot" | "privateMemoryRoot" | "privatePaths">): Memories {
	return config.privatePaths.length > 0 ? { shared: config.memoryRoot, private: config.privateMemoryRoot } : { shared: config.memoryRoot };
}

/** A memory path under this prefix lives in the private memory, which never syncs; any other in the shared one. */
export const PRIVATE_PREFIX = "private/";

export function isPrivatePath(path: string): boolean {
	return path.startsWith(PRIVATE_PREFIX);
}

/** The path inside its own memory, without the private prefix. */
export function inOwnMemory(path: string): string {
	return isPrivatePath(path) ? path.slice(PRIVATE_PREFIX.length) : path;
}

/** The same path in the private memory, or in the shared one. */
export function inMemory(path: string, isPrivate: boolean): string {
	const own = inOwnMemory(path);
	return isPrivate ? PRIVATE_PREFIX + own : own;
}

/** The file a memory path names: `private/…` in the private memory, any other path in the shared one. */
export function memoryFile(memories: Memories, path: string): string {
	if (!isPrivatePath(path)) return join(memories.shared, path);
	if (!memories.private) throw new Error(`${path} is in the private memory, but no privatePaths are set`);
	return join(memories.private, inOwnMemory(path));
}

/** `false` for the shared memory, then `true` for the private one when there is one: the order lists show them in. */
export function privacyOrder(memories: Memories): boolean[] {
	return memories.private ? [false, true] : [false];
}

/** Where a private or a shared result goes; without a private memory, everything goes to the shared one. */
export function rootFor(memories: Memories, isPrivate: boolean): string {
	return isPrivate && memories.private ? memories.private : memories.shared;
}

/** The root of the memory a memory path names, with the same fallback as {@link rootFor}. */
export function rootOf(memories: Memories, path: string): string {
	return rootFor(memories, isPrivatePath(path));
}

/** Note paths are relative to their memory, optionally under `private/`, and must stay inside `notes/`. */
export function validNotePath(path: string): boolean {
	const own = inOwnMemory(path);
	return /^notes\/[^\0]+\.md$/.test(own) && !own.split("/").some((part) => part === ".." || part === "." || part === "");
}

export function validIdeaPath(path: string): boolean {
	return /^ideas\/[^/\0]+\.md$/.test(inOwnMemory(path));
}

/** A note, idea or rejected proposal a tidy candidate may rest on. */
export function validBasisPath(path: string): boolean {
	return validNotePath(path) || validIdeaPath(path) || /^rejected\/[^/\0]+\.md$/.test(inOwnMemory(path));
}

/** Where a note of this kind goes in the shared memory. */
export function notePath(note: Pick<Note, "kind">, slug: string): string {
	return `notes/${note.kind}/${slug}.md`;
}

/** Where a note of this kind goes next to `target`: the same slug, in the same memory. */
export function notePathBeside(note: Pick<Note, "kind">, target: string): string {
	const slug = inOwnMemory(target).split("/").at(-1)!.replace(/\.md$/, "");
	return inMemory(notePath(note, slug), isPrivatePath(target));
}

/** The kind a note path implies; the inverse of notePath. */
export function pathKind(path: string): NoteKind {
	const folder = inOwnMemory(path).split("/")[1];
	return folder === "project" || folder === "situational" ? folder : "core";
}
