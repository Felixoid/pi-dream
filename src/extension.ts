import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type DreamConfig, loadConfig, memoryRootUsable } from "./config.ts";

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

	const extension = (pi: ExtensionAPI): void => {
		pi.on("session_start", async (_event, ctx) => {
			const loaded = loadConfig(options);
			config = loaded.config;
			const warnings = [...loaded.warnings];
			if (!memoryRootUsable(config)) {
				warnings.push(`memory root ${config.memoryRoot} is unavailable (its parent folder does not exist); no memory loaded`);
			}
			warn(ctx, warnings);
		});
	};

	return { extension, settled: async () => {} };
}

export default function piDream(pi: ExtensionAPI): void {
	createDreamExtension().extension(pi);
}
