import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** A lock across pi processes; one left by a dead process is taken over. Returns a release function, or the holder's pid. */
async function acquireLock(file: string): Promise<(() => Promise<void>) | number> {
	await mkdir(dirname(file), { recursive: true });
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			await writeFile(file, `${process.pid}\n`, { flag: "wx" });
			return async () => {
				const holder = Number((await readFile(file, "utf8").catch(() => "")).trim());
				if (holder === process.pid) await rm(file, { force: true });
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const holder = Number((await readFile(file, "utf8").catch(() => "")).trim());
			if (holder && processAlive(holder)) return holder;
			await rm(file, { force: true });
		}
	}
	throw new Error(`could not take ${file}`);
}

/** One dream per host at a time. */
export function acquireDreamLock(dreamDir: string): Promise<(() => Promise<void>) | number> {
	return acquireLock(join(dreamDir, "dream.lock"));
}

/** One build per host at a time; a dream and a build can run together. */
export function acquireBuildLock(dreamDir: string): Promise<(() => Promise<void>) | number> {
	return acquireLock(join(dreamDir, "build.lock"));
}

/**
 * Runs `start` with the lock's release. When `start` returns true, it started a background job that
 * releases the lock when it ends; otherwise, or when it throws, the lock is released here.
 */
export async function handOver(release: () => Promise<void>, start: (release: () => Promise<void>) => Promise<boolean>): Promise<boolean> {
	let started = false;
	try {
		started = await start(release);
		return started;
	} finally {
		if (!started) await release();
	}
}
