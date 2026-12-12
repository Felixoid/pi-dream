/** `word` for one, `words` for any other count. */
export function plural(n: number, word: string): string {
	return n === 1 ? word : `${word}s`;
}

/** `1 session`, `2 sessions`. */
export function count(n: number, word: string): string {
	return `${n} ${plural(n, word)}`;
}

/** A path under home as `~/…`, so it reads and works the same on hosts with the same layout. */
export function tilde(path: string, home: string): string {
	if (path === home) return "~";
	return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** The date in this host's time zone, as the memory's files write it. */
export function localDate(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
