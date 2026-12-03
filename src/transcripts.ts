import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { type DreamConfig, isInside } from "./config.ts";
import { originRemote } from "./loader.ts";

const REDACTIONS: Array<[RegExp, string]> = [
	[/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[REDACTED]"],
	[/\b(Authorization\s*:\s*)[^\s"'\\][^\r\n"'\\]*/gi, "$1[REDACTED]"],
	[/\b(Bearer\s+)[A-Za-z0-9\-._~+/]{8,}=*/gi, "$1[REDACTED]"],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[REDACTED]"],
	[/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[REDACTED]"],
	[/\bsk-[A-Za-z0-9_-]{16,}/g, "[REDACTED]"],
	[/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED]"],
	[/\b((?:api[_-]?key|secret|token|passw(?:or)?d)["']?\s*[:=]\s*["']?)[^\s"',;\\]{8,}/gi, "$1[REDACTED]"],
];

export function redact(text: string): string {
	return REDACTIONS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

/** The first secret-looking match, ignoring text that is already redacted. */
export function findSecret(text: string): string | undefined {
	const scrubbed = text.replaceAll("[REDACTED]", " ");
	for (const [pattern] of REDACTIONS) {
		const match = new RegExp(pattern.source, pattern.flags.replace("g", "")).exec(scrubbed);
		if (match) return match[0];
	}
	return undefined;
}

function truncate(text: string, cap: number): string {
	const total = Buffer.byteLength(text);
	if (total <= cap) return text;
	const kept = Buffer.from(text).subarray(0, cap).toString("utf8").replace(/\uFFFD+$/, "");
	return `${kept}\n[truncated: ${total - Buffer.byteLength(kept)} more bytes]`;
}

/** Redact before cutting so a cut never leaves a secret too short to match, then once more after. */
function capped(text: string, cap: number): string {
	return redact(truncate(redact(text), cap));
}

type Block = { type?: string; text?: string; name?: string; arguments?: unknown };

function blocks(content: unknown): Block[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return Array.isArray(content) ? content.filter((b): b is Block => typeof b === "object" && b !== null) : [];
}

function textOf(content: unknown): string {
	return blocks(content)
		.map((b) => (b.type === "text" ? (b.text ?? "") : b.type === "image" ? "[image]" : ""))
		.filter(Boolean)
		.join("\n");
}

function renderMessage(message: Record<string, unknown>, cap: number): [string, string] | undefined {
	switch (message.role) {
		case "user":
			return ["user", redact(textOf(message.content))];
		case "assistant": {
			const parts = blocks(message.content).flatMap((b) => {
				if (b.type === "text" && b.text) return [redact(b.text)];
				if (b.type === "toolCall") return [capped(`[tool ${b.name ?? "unknown"}] ${JSON.stringify(b.arguments ?? {})}`, cap)];
				return [];
			});
			return ["assistant", parts.join("\n")];
		}
		case "toolResult": {
			const label = `${message.isError ? "tool error" : "tool result"} (${String(message.toolName ?? "tool")})`;
			return [label, capped(textOf(message.content), cap)];
		}
		case "bashExecution":
			return ["user shell", capped(`$ ${String(message.command ?? "")}\n${String(message.output ?? "")}`, cap)];
		default:
			return undefined;
	}
}

function renderEntry(entry: Record<string, unknown>, cap: number): [string, string] | undefined {
	if (entry.type === "compaction") return ["compaction summary", redact(String(entry.summary ?? ""))];
	if (entry.type === "branch_summary") return ["branch summary", redact(String(entry.summary ?? ""))];
	if (entry.type === "message" && entry.message && typeof entry.message === "object") {
		return renderMessage(entry.message as Record<string, unknown>, cap);
	}
	return undefined;
}

export interface Transcript {
	file: string;
	sessionId: string;
	date: string;
	cwd?: string;
	project?: string;
	entryIds: Set<string>;
	text: string;
}

export async function prepareTranscript(file: string, options: { cap: number }): Promise<Transcript> {
	const lines = (await readFile(file, "utf8")).split("\n").filter((l) => l.trim());
	const entries: Record<string, unknown>[] = [];
	for (const line of lines) {
		try {
			entries.push(JSON.parse(line) as Record<string, unknown>);
		} catch {
			// A torn last line of a session still being written.
		}
	}
	const header = entries.find((e) => e.type === "session") ?? {};
	const sessionId = typeof header.id === "string" ? header.id : basename(file, ".jsonl");
	const date = typeof header.timestamp === "string" ? header.timestamp.slice(0, 10) : "unknown";
	const cwd = typeof header.cwd === "string" ? header.cwd : undefined;
	const project = cwd && existsSync(cwd) ? await originRemote(cwd) : undefined;
	const head = [`# Session ${sessionId}`, `date: ${date}`];
	if (cwd) head.push(`cwd: ${cwd}`);
	if (project) head.push(`project: ${project}`);
	const parts = [head.join("\n")];
	const entryIds = new Set<string>();
	for (const entry of entries) {
		if (typeof entry.id !== "string") continue;
		const rendered = renderEntry(entry, options.cap);
		if (!rendered || !rendered[1].trim()) continue;
		entryIds.add(entry.id);
		parts.push(`### ${sessionId} ${entry.id} ${rendered[0]}\n${rendered[1]}`);
	}
	const transcript: Transcript = { file, sessionId, date, entryIds, text: redact(`${parts.join("\n\n")}\n`) };
	if (cwd) transcript.cwd = cwd;
	if (project) transcript.project = project;
	return transcript;
}

/** Resolves symlinks through the nearest existing ancestor, so not-yet-created paths compare correctly. */
function realPath(path: string): string {
	let current = resolve(path);
	const rest: string[] = [];
	while (!existsSync(current) && dirname(current) !== current) {
		rest.unshift(basename(current));
		current = dirname(current);
	}
	return join(realpathSync(current), ...rest);
}

function runId(now: Date): string {
	const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
	return `${stamp}-${randomBytes(3).toString("hex")}`;
}

export async function createRunFolder(config: DreamConfig, now: Date): Promise<{ id: string; dir: string }> {
	const id = runId(now);
	const dir = join(config.dreamDir, "runs", id);
	if (isInside(realPath(config.memoryRoot), realPath(dir))) {
		throw new Error(`run folder ${dir} would be inside the memory root ${config.memoryRoot}, which syncs; set PI_DREAM_DIR or PI_DREAM_MEMORY apart`);
	}
	await mkdir(dir, { recursive: true, mode: 0o700 });
	return { id, dir };
}

export async function writeTranscripts(runDir: string, files: string[], cap: number): Promise<Transcript[]> {
	const dir = join(runDir, "transcripts");
	await mkdir(dir, { recursive: true });
	const transcripts: Transcript[] = [];
	for (const file of files) {
		const transcript = await prepareTranscript(file, { cap });
		await writeFile(join(dir, `${transcript.sessionId}.md`), transcript.text, { mode: 0o600 });
		transcripts.push(transcript);
	}
	return transcripts;
}
