import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { type DreamConfig, loadConfig, memoryRootUsable } from "./config.ts";
import { originRemote, readMemory, renderMemory } from "./loader.ts";

const SECTION = "dream_memory";

export interface DreamExtensionOptions {
	agentDir?: string;
	home?: string;
	hostname?: string;
	env?: Record<string, string | undefined>;
	now?: () => Date;
}

export interface DreamExtension {
	extension: (pi: ExtensionAPI) => void;
	settled: () => Promise<void>;
}

function warn(ctx: ExtensionContext, lines: string[]): void {
	if (lines.length === 0 || !ctx.hasUI) return;
	ctx.ui.notify(["pi-dream:", ...lines].join("\n"), "warning");
}

export function createDreamExtension(options: DreamExtensionOptions = {}): DreamExtension {
	let config: DreamConfig | undefined;
	/** Rendered once per session, so a note synced mid-session waits for the next one. */
	let memoryText: string | undefined;

	const extension = (pi: ExtensionAPI): void => {
		pi.on("session_start", async (_event, ctx) => {
			const loaded = loadConfig(options);
			config = loaded.config;
			const warnings = [...loaded.warnings];
			memoryText = undefined;
			if (!memoryRootUsable(config)) {
				warnings.push(`memory root ${config.memoryRoot} is unavailable (its parent folder does not exist); no memory loaded`);
			} else if (existsSync(config.memoryRoot)) {
				try {
					const memory = await readMemory(config.memoryRoot, await originRemote(ctx.cwd));
					const rendered = renderMemory(memory, config.memoryRoot, config.budgetBytes);
					memoryText = rendered.text;
					warnings.push(...memory.warnings, ...rendered.warnings);
				} catch (error) {
					warnings.push(`could not read memory: ${(error as Error).message}`);
				}
			}
			warn(ctx, warnings);
		});

		pi.on("before_agent_start", (event) => {
			if (memoryText) event.systemPromptOptions.sections[SECTION] = memoryText;
		});
	};

	return { extension, settled: async () => {} };
}

export default function piDream(pi: ExtensionAPI): void {
	createDreamExtension().extension(pi);
}
