// Loaded into the builder worker with `pi -e`, after the extensions the user listed in builder.extensions.
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isInside, resolveToolPath } from "../core/paths.ts";

const GIT_READS = ["status", "diff", "log", "show", "grep", "ls-files", "blame", "rev-parse"];
/** git's global options whose value is the next word, so the word after is not the subcommand. */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);
/** Words that run the next word as the command. */
const RUNNERS = new Set(["env", "command", "exec", "nohup", "time", "sudo", "xargs"]);

/** The words of each simple command, split at shell operators. Quotes are not parsed, so a quoted `;` splits too, which only errs on the side of refusing. */
function simpleCommands(command: string): string[][] {
	return command.split(/&&|\|\||\$\(|[;|&\n()`]/).map((part) => part.trim().split(/\s+/).filter(Boolean));
}

function program(words: readonly string[]): { name: string; args: string[] } | undefined {
	let i = 0;
	while (i < words.length && (/^\w+=/.test(words[i] ?? "") || RUNNERS.has(words[i] ?? ""))) i++;
	const word = words[i];
	return word === undefined ? undefined : { name: basename(word.replace(/^["']|["']$/g, "")), args: words.slice(i + 1) };
}

function gitSubcommand(args: readonly string[]): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (GIT_VALUE_OPTIONS.has(arg)) i++;
		else if (!arg.startsWith("-")) return arg;
	}
	return undefined;
}

/** What the user's builder settings let bash run: any git with `builder.git: full`, gh with `builder.gh: true`. */
export interface BashAllowance {
	gitFull: boolean;
	gh: boolean;
}

/**
 * Why a bash command is refused, or undefined. Best effort: it reads the command's words, so
 * `sh -c`, a script or an alias gets past it; the fence for bash is the user's own extension.
 */
export function bashRefusal(command: string, allow: BashAllowance): string | undefined {
	for (const words of simpleCommands(command)) {
		const run = program(words);
		if (run?.name === "gh" && !allow.gh) return "gh is not allowed: builder.gh is off";
		if (run?.name !== "git" || allow.gitFull) continue;
		const sub = gitSubcommand(run.args);
		if (sub !== undefined && !GIT_READS.includes(sub)) return `git ${sub} is not allowed: builder.git is read, which allows ${GIT_READS.join(", ")}`;
	}
	return undefined;
}

export default function builderGuard(pi: ExtensionAPI): void {
	pi.on("tool_call", (event, ctx) => {
		const checkout = process.env.PI_DREAM_BUILD_CHECKOUT;
		if (!checkout) return { block: true, reason: "pi-dream builder guard: PI_DREAM_BUILD_CHECKOUT is not set" };
		const input = event.input as { path?: unknown; command?: unknown };
		if (event.toolName === "edit" || event.toolName === "write") {
			if (!isInside(realpathSync(checkout), resolveToolPath(ctx.cwd, input.path))) {
				return { block: true, reason: `pi-dream builder guard: ${event.toolName} outside the checkout ${checkout} is not allowed` };
			}
		}
		if (event.toolName === "bash") {
			if (process.env.PI_DREAM_BUILD_BASH !== "1") return { block: true, reason: "pi-dream builder guard: bash is off for this build (builder.bash)" };
			const allow = { gitFull: process.env.PI_DREAM_BUILD_GIT === "full", gh: process.env.PI_DREAM_BUILD_GH === "1" };
			const reason = bashRefusal(typeof input.command === "string" ? input.command : "", allow);
			if (reason) return { block: true, reason: `pi-dream builder guard: ${reason}` };
		}
		return undefined;
	});
}
