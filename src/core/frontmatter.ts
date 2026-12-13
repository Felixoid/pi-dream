import { parse as parseYaml, stringify as stringifyYaml, YAMLParseError } from "yaml";

export type Parsed<K extends string, T> = ({ ok: true } & Record<K, T>) | { ok: false; error: string };

/** Splits off the first `---` frontmatter block; the body is everything after it, verbatim. */
export function splitFrontmatter(text: string): { data: Record<string, unknown>; body: string } | { error: string } {
	const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
	if (!match) return { error: "frontmatter: missing --- block at the start" };
	let data: unknown;
	try {
		data = parseFrontmatterYaml(match[1] ?? "");
	} catch (error) {
		return { error: `frontmatter: ${(error as Error).message.split("\n")[0]}` };
	}
	if (data === null || data === undefined) data = {};
	if (typeof data !== "object" || Array.isArray(data)) return { error: "frontmatter: expected key: value pairs" };
	return { data: data as Record<string, unknown>, body: text.slice(match[0].length) };
}

type YamlValue = ReturnType<typeof parseYaml>;

const TOP_LEVEL_SCALAR = /^([A-Za-z_][\w-]*):[ \t]+(\S.*)$/;
const CONTINUATION = /^[ \t]+\S/;

/**
 * Rewrites the top-level `key: value` entry around line `index`, with its indented continuation
 * lines, as one double-quoted line; false when that entry has no inline value.
 */
function quoteScalarEntry(lines: string[], index: number): boolean {
	let start = index;
	while (start > 0 && CONTINUATION.test(lines[start] ?? "")) start--;
	const [, key, value] = TOP_LEVEL_SCALAR.exec(lines[start] ?? "") ?? [];
	if (!key || !value) return false;
	let end = start + 1;
	while (end < lines.length && CONTINUATION.test(lines[end] ?? "")) end++;
	const text = [value, ...lines.slice(start + 1, end)].map((line) => line.trim()).join(" ");
	lines.splice(start, end - start, `${key}: ${JSON.stringify(text)}`);
	return true;
}

/**
 * Models write values like `name: @scope/pkg`, `name: Rule 3: text` or `rationale: "Ask" first`
 * unquoted, which YAML rejects. Each failing top-level entry gets quoted and parsed again; any
 * other error is the original one.
 */
function parseFrontmatterYaml(source: string): YamlValue {
	const lines = source.split(/\r?\n/);
	let firstError: unknown;
	for (let attempt = 0; attempt <= lines.length; attempt++) {
		try {
			return parseYaml(lines.join("\n"), { schema: "failsafe" });
		} catch (error) {
			firstError ??= error;
			const index = error instanceof YAMLParseError ? (error.linePos?.[0].line ?? 0) - 1 : -1;
			if (index < 0 || !quoteScalarEntry(lines, index)) break;
		}
	}
	throw firstError;
}

/** The `---` block for these fields; long values stay on one line. */
export function frontmatter(data: Record<string, unknown>): string {
	return `---\n${stringifyYaml(data, { lineWidth: 0 }).trimEnd()}\n---\n`;
}

/** Frontmatter is parsed with the failsafe schema, so every scalar arrives as a string. */
export function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value.trim() || undefined : undefined;
}

export function stringList(value: unknown, field: string): string[] | string {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) return `${field}: expected a list`;
	const items = value.map(asString);
	if (items.some((item) => item === undefined)) return `${field}: every item must be a line of text`;
	return items as string[];
}
