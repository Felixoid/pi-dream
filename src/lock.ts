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
