import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getKeybindings } from "@earendil-works/pi-tui";
import type { FuzzyPicker } from "../src/ui/pick.ts";

/** Keys as the terminal sends them. */
export const KEY = { enter: "\r", escape: "\x1b", up: "\x1b[A", down: "\x1b[B", pageUp: "\x1b[5~", pageDown: "\x1b[6~" };

/** A theme that leaves text as it is, so rendered lines compare as plain strings. */
export const PLAIN_THEME = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as any;

/**
 * Drives a searchable picker the way a user would: types the answer and presses enter, or presses
 * escape for no answer. The picker is recorded as a select dialog, so tests read it like one.
 */
function drivePicker(factory: (...args: any[]) => FuzzyPicker, answer: (dialog: Dialog) => unknown): Promise<unknown> {
	return new Promise((resolve) => {
		const picker = factory({ requestRender: () => {} }, PLAIN_THEME, getKeybindings(), resolve);
		const choice = answer({ method: "select", title: picker.title, options: [...picker.options] });
		if (choice === undefined) return picker.handleInput(KEY.escape);
		for (const ch of String(choice)) picker.handleInput(ch);
		picker.handleInput(KEY.enter);
	});
}

type Handler = (event: any, ctx: any) => unknown;

export interface FakePi {
	api: any;
	commands: Map<string, { handler: (args: string, ctx: any) => Promise<void> | void }>;
	tools: Map<string, any>;
	emit(event: string, payload: any, ctx: any): Promise<unknown[]>;
	command(name: string, args: string, ctx: any): Promise<void>;
	/** Runs a registered tool the way pi does; a thrown error comes back as the rejection. */
	tool(name: string, params: Record<string, unknown>, ctx?: any): Promise<{ content: Array<{ type: string; text: string }> }>;
}

/** `settings` is what pi.getSettings() returns: pi's merged settings, not pi-dream's; `piCommands` what pi.getCommands() does. */
export function fakePi(options: { settings?: Record<string, unknown>; piCommands?: unknown[] } = {}): FakePi {
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> | void }>();
	const tools = new Map<string, any>();
	const api = {
		registerTool(definition: { name: string }) {
			tools.set(definition.name, definition);
		},
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand(name: string, options: { handler: (args: string, ctx: any) => Promise<void> | void }) {
			commands.set(name, options);
		},
		getCommands: () => options.piCommands ?? [],
		getAllTools: () => [],
		getSettings: () => options.settings ?? {},
	};
	return {
		api,
		commands,
		tools,
		async tool(name, params, ctx = {}) {
			const tool = tools.get(name);
			if (!tool) throw new Error(`no tool ${name}`);
			return tool.execute("call-1", params, undefined, undefined, ctx);
		},
		async emit(event, payload, ctx) {
			const results = [];
			for (const handler of handlers.get(event) ?? []) results.push(await handler({ type: event, ...payload }, ctx));
			return results;
		},
		async command(name, args, ctx) {
			const command = commands.get(name);
			if (!command) throw new Error(`no command /${name}`);
			await command.handler(args, ctx);
		},
	};
}

export type Dialog =
	| { method: "select"; title: string; options: string[] }
	| { method: "confirm"; title: string; message: string }
	| { method: "input"; title: string }
	| { method: "editor"; title: string; prefill: string };

export type Responder = (dialog: Dialog) => unknown;

export interface FakeCtx {
	ctx: any;
	notifications: Array<{ message: string; level: string }>;
	dialogs: Dialog[];
	respond: Responder[];
	/** What extensions put in the input editor with setEditorText. */
	editorText: string[];
}

export function fakeCtx(options: { cwd: string; sessionFile?: string; respond?: Responder[] }): FakeCtx {
	const notifications: Array<{ message: string; level: string }> = [];
	const dialogs: Dialog[] = [];
	const editorText: string[] = [];
	const respond = options.respond ?? [];
	const answer = (dialog: Dialog) => {
		dialogs.push(dialog);
		const next = respond.shift();
		if (!next) throw new Error(`unexpected dialog: ${dialog.method} ${dialog.title}`);
		return next(dialog);
	};
	const ctx = {
		cwd: options.cwd,
		hasUI: true,
		mode: "tui",
		model: { provider: "test", id: "model" },
		scopedModels: [],
		modelRegistry: {
			getAvailable: () => [
				{ provider: "test", id: "model", name: "Test model" },
				{ provider: "anthropic", id: "claude-x", name: "Claude X" },
			],
		},
		sessionManager: { getSessionFile: () => options.sessionFile },
		ui: {
			notify: (message: string, level = "info") => notifications.push({ message, level }),
			setStatus: () => {},
			setWidget: () => {},
			select: async (title: string, opts: string[]) => answer({ method: "select", title, options: opts }),
			custom: (factory: (...args: any[]) => FuzzyPicker) => drivePicker(factory, answer),
			confirm: async (title: string, message: string) => answer({ method: "confirm", title, message }),
			input: async (title: string) => answer({ method: "input", title }),
			editor: async (title: string, prefill = "") => answer({ method: "editor", title, prefill }),
			setEditorText: (text: string) => editorText.push(text),
		},
	};
	return { ctx, notifications, dialogs, respond, editorText };
}

export const choose = (label: string): Responder => (dialog) => {
	if (dialog.method !== "select") throw new Error(`expected select, got ${dialog.method}: ${dialog.title}`);
	const option = dialog.options.find((o) => o.startsWith(label));
	if (!option) throw new Error(`no option ${label} in ${dialog.options.join(", ")}`);
	return option;
};
export const confirmYes: Responder = (dialog) => {
	if (dialog.method !== "confirm") throw new Error(`expected confirm, got ${dialog.method}: ${dialog.title}`);
	return true;
};

export function tempRoot(): string {
	return mkdtempSync(join(tmpdir(), "pi-dream-test-"));
}

export function gitRepo(path: string, remote?: string): string {
	mkdirSync(path, { recursive: true });
	execFileSync("git", ["init", "-q", path]);
	if (remote) execFileSync("git", ["-C", path, "remote", "add", "origin", remote]);
	return path;
}

export interface SessionEntrySpec {
	id: string;
	role?: "user" | "assistant" | "toolResult";
	text?: string;
	type?: "message" | "compaction" | "branch_summary";
	summary?: string;
	toolCall?: { name: string; arguments: Record<string, unknown> };
	toolName?: string;
}

export function writeSession(
	file: string,
	session: { id: string; cwd: string; timestamp: string; entries: SessionEntrySpec[] },
): string {
	mkdirSync(dirname(file), { recursive: true });
	const lines: unknown[] = [{ type: "session", version: 3, id: session.id, timestamp: session.timestamp, cwd: session.cwd }];
	let parentId: string | null = null;
	for (const spec of session.entries) {
		const base = { id: spec.id, parentId, timestamp: session.timestamp };
		parentId = spec.id;
		if (spec.type === "compaction") {
			lines.push({ ...base, type: "compaction", summary: spec.summary, firstKeptEntryId: spec.id, tokensBefore: 1 });
		} else if (spec.type === "branch_summary") {
			lines.push({ ...base, type: "branch_summary", fromId: spec.id, summary: spec.summary });
		} else if (spec.role === "toolResult") {
			lines.push({
				...base,
				type: "message",
				message: { role: "toolResult", toolCallId: "c1", toolName: spec.toolName ?? "bash", content: [{ type: "text", text: spec.text ?? "" }], isError: false, timestamp: 0 },
			});
		} else if (spec.role === "assistant") {
			const content: unknown[] = [];
			if (spec.text) content.push({ type: "text", text: spec.text });
			if (spec.toolCall) content.push({ type: "toolCall", id: "c1", name: spec.toolCall.name, arguments: spec.toolCall.arguments });
			lines.push({ ...base, type: "message", message: { role: "assistant", content, timestamp: 0 } });
		} else {
			lines.push({ ...base, type: "message", message: { role: "user", content: [{ type: "text", text: spec.text ?? "" }], timestamp: 0 } });
		}
	}
	writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
	return file;
}

/**
 * Shared start of the fake workers: answers --list-models from FAKE_MODELS, and in the digest phase
 * writes one digest per transcript its prompt names. FAKE_PLAN's \`digest\` can skip sessions, fail
 * the batch or sleep. Each digest run is logged to fake-digests.jsonl in the run folder.
 */
const FAKE_PRELUDE = `import { appendFileSync as fakeAppend, existsSync as fakeExists, readFileSync as fakeRead, writeFileSync as fakeWrite } from "node:fs";
import { join as fakeJoin } from "node:path";
if (process.argv.includes("--list-models")) {
  console.log("provider  model  context");
  for (const row of (process.env.FAKE_MODELS ?? "test model,anthropic claude-x,config model,flag model").split(",")) console.log(row);
  // An extension loaded by path provides the model its "// provides: <provider> <model>" line names.
  process.argv.forEach((arg, i) => {
    const path = process.argv[i + 1] ?? "";
    const provides = arg === "-e" && fakeExists(path) ? new RegExp("// provides: (.+)").exec(fakeRead(path, "utf8"))?.[1] : undefined;
    if (provides) console.log(provides);
  });
  process.exit(0);
}
if (process.env.PI_DREAM_PHASE === "digest") {
  const digest = process.env.FAKE_PLAN ? (JSON.parse(fakeRead(process.env.FAKE_PLAN, "utf8")).digest ?? {}) : {};
  const prompt = fakeRead(process.argv[process.argv.indexOf("--append-system-prompt") + 1], "utf8");
  const sessions = [...prompt.matchAll(/^- transcripts\\/(\\S+)\\.md/gm)].map((m) => m[1]);
  fakeAppend(fakeJoin(process.env.PI_DREAM_RUN, "fake-digests.jsonl"), JSON.stringify({ argv: process.argv.slice(2), sessions }) + "\\n");
  if (digest.sleepMs) await new Promise((r) => setTimeout(r, digest.sleepMs));
  if (digest.exitCode) process.exit(digest.exitCode);
  for (const id of sessions) if (!(digest.skip ?? []).includes(id)) fakeWrite(fakeJoin(process.env.PI_DREAM_OUT, id + ".md"), "---\\nsession: " + id + "\\n---\\n## Turning points\\n- none\\n");
  console.log("fake digest done");
  process.exit(0);
}
`;

/**
 * A stand-in for the dream worker. With no core note in the snapshot it proposes a new core note
 * and, when the transcript names a project, a new project note; otherwise it supports the first
 * core note it finds.
 */
export function writeFakeWorker(dir: string): string {
	const path = join(dir, "fake-worker.mjs");
	writeFileSync(
		path,
		`import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
${FAKE_PRELUDE}const run = process.env.PI_DREAM_RUN;
const out = process.env.PI_DREAM_OUT;
const transcripts = readdirSync(join(run, "transcripts")).filter((n) => n.endsWith(".md"));
const text = readFileSync(join(run, "transcripts", transcripts[0]), "utf8");
const marker = text.match(/^### (\\S+) (\\S+) user$/m);
const project = text.match(/^project: (\\S+)$/m)?.[1];
const evidence = \`  - "somewhere 1999-01-01 \${marker[1]} \${marker[2]}: the user steered toward simpler wording"\`;
const coreDir = join(run, "notes", "core");
const existing = existsSync(coreDir) ? readdirSync(coreDir).filter((n) => n.endsWith(".md")) : [];
if (existing.length > 0) {
  writeFileSync(join(out, "support-plain-words.md"), \`---\\naction: support\\ntarget: notes/core/\${existing[0]}\\nevidence:\\n\${evidence}\\nrationale: Seen again on another host.\\n---\\n\`);
} else {
  writeFileSync(join(out, "plain-words.md"), \`---\\naction: new\\nevidence:\\n\${evidence}\\nrationale: A redirect toward plain wording.\\n---\\n---\\nkind: core\\nstatus: active\\nupdated: 2026-12-02\\n---\\nKeep replies short and plain.\\n\`);
  if (project) {
    writeFileSync(join(out, "demo-build.md"), \`---\\naction: new\\nevidence:\\n\${evidence}\\nrationale: A repository quirk.\\n---\\n---\\nkind: project\\nproject: \${project}\\nwhen: building the demo repository\\nstatus: active\\nupdated: 2026-12-02\\n---\\nThe demo builds with make, never with npm.\\n\`);
  }
}
`,
	);
	return path;
}

export interface WorkerPlan {
	/** The digest phase: sessions to leave without a digest, a failing exit code, a delay. */
	digest?: { skip?: string[]; exitCode?: number; sleepMs?: number };
	/** Output file name to content; {sid} and {eid} become the first user entry's session and entry IDs. */
	files?: Record<string, string>;
	/** The worker's final reply, which lands in worker.log. */
	reply?: string;
	exitCode?: number;
	sleepMs?: number;
}

/**
 * A scriptable stand-in for the dream worker, driven by the JSON plan at FAKE_PLAN. It records its
 * argv and environment in the run folder so tests can check how it was started.
 */
export function writePlanWorker(dir: string): string {
	const path = join(dir, "plan-worker.mjs");
	writeFileSync(
		path,
		`import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
${FAKE_PRELUDE}const run = process.env.PI_DREAM_RUN;
const out = process.env.PI_DREAM_OUT;
const contextDir = join(run, "context");
const context = Object.fromEntries((fakeExists(contextDir) ? readdirSync(contextDir) : []).map((n) => [n, readFileSync(join(contextDir, n), "utf8")]));
// A tidy run has no transcripts.
const transcripts = fakeExists(join(run, "transcripts")) ? readdirSync(join(run, "transcripts")).filter((n) => n.endsWith(".md")).sort() : [];
const prompt = readFileSync(process.argv[process.argv.indexOf("--append-system-prompt") + 1], "utf8");
writeFileSync(join(run, "fake-invocation.json"), JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), out, runDir: readdirSync(run).sort(), transcripts, context, prompt }));
const plan = JSON.parse(readFileSync(process.env.FAKE_PLAN, "utf8"));
const text = transcripts.map((n) => readFileSync(join(run, "transcripts", n), "utf8")).join("\\n");
const marker = text.match(/^### (\\S+) (\\S+) user$/m) ?? [];
for (const [name, content] of Object.entries(plan.files ?? {})) {
  writeFileSync(join(out, name), content.replaceAll("{sid}", marker[1]).replaceAll("{eid}", marker[2]));
}
console.log(plan.reply ?? "fake worker done");
if (plan.sleepMs) await new Promise((r) => setTimeout(r, plan.sleepMs));
process.exit(plan.exitCode ?? 0);
`,
	);
	return path;
}

/** The identity and signing a test commit needs, whatever the user's git config says. */
export const GIT_ENV = {
	GIT_CONFIG_COUNT: "3",
	GIT_CONFIG_KEY_0: "user.name",
	GIT_CONFIG_VALUE_0: "t",
	GIT_CONFIG_KEY_1: "user.email",
	GIT_CONFIG_VALUE_1: "t@example.com",
	GIT_CONFIG_KEY_2: "commit.gpgsign",
	GIT_CONFIG_VALUE_2: "false",
};

export interface Round {
	/** Path relative to the checkout to content. */
	files?: Record<string, string>;
	/** Commits everything with this message. */
	commit?: string;
	reply?: string;
	exitCode?: number;
	sleepMs?: number;
}

/** A stand-in for the builder in pi's JSON mode: each run does its build's next round of FAKE_PLAN, reports it as events, and logs how it was started to FAKE_LOG. */
export function writeFakeBuilder(dir: string): string {
	const path = join(dir, "fake-builder.mjs");
	writeFileSync(
		path,
		`import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
if (process.argv[2] === "update") {
  console.log("fake " + process.argv.slice(2).join(" ") + " in " + process.env.PI_CODING_AGENT_DIR);
  process.exit(0);
}
if (process.argv.includes("--list-models")) {
  console.log("provider model\\ntest model");
  process.exit(0);
}
const log = process.env.FAKE_LOG;
const earlier = existsSync(log) ? readFileSync(log, "utf8").trim().split("\\n").map((l) => JSON.parse(l)) : [];
const round = earlier.filter((r) => r.env.PI_DREAM_BUILD_CHECKOUT === process.env.PI_DREAM_BUILD_CHECKOUT).length;
const argv = process.argv.slice(2);
const prompt = readFileSync(argv[argv.indexOf("--append-system-prompt") + 1], "utf8");
const env = Object.fromEntries(["PI_DREAM_BUILD_CHECKOUT", "PI_DREAM_BUILD_BASH", "PI_DREAM_BUILD_GIT", "PI_DREAM_BUILD_GH"].map((k) => [k, process.env[k]]));
appendFileSync(log, JSON.stringify({ argv, cwd: process.cwd(), prompt, env }) + "\\n");
const step = JSON.parse(readFileSync(process.env.FAKE_PLAN, "utf8")).rounds[round] ?? {};
const event = (e) => console.log(JSON.stringify(e));
for (const [rel, content] of Object.entries(step.files ?? {})) {
  event({ type: "tool_execution_start", toolCallId: rel, toolName: "write", args: { path: rel } });
  mkdirSync(dirname(rel), { recursive: true });
  writeFileSync(rel, content);
}
if (step.commit) {
  execFileSync("git", ["add", "-A"]);
  execFileSync("git", ["commit", "-qm", step.commit]);
}
event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: step.reply ?? "built" }] } });
if (step.sleepMs) await new Promise((r) => setTimeout(r, step.sleepMs));
process.exit(step.exitCode ?? 0);
`,
	);
	return path;
}
