import { join } from "node:path";
import type { DreamConfig } from "./config.ts";
import { inOwnMemory, isPrivatePath } from "./format.ts";

/** The shared memory, which syncs, and the private one, which exists once private paths are set. */
export interface Memories {
	shared: string;
	private?: string;
}

export function memoriesOf(config: Pick<DreamConfig, "memoryRoot" | "privateMemoryRoot" | "privatePaths">): Memories {
	return config.privatePaths.length > 0 ? { shared: config.memoryRoot, private: config.privateMemoryRoot } : { shared: config.memoryRoot };
}

/** The file a memory path names: `private/…` in the private memory, any other path in the shared one. */
export function memoryFile(memories: Memories, path: string): string {
	if (!isPrivatePath(path)) return join(memories.shared, path);
	if (!memories.private) throw new Error(`${path} is in the private memory, but no privatePaths are set`);
	return join(memories.private, inOwnMemory(path));
}
