import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BuildProgress } from "./build.ts";

const KEY = "pi-dream-build";
/** The builder's latest tool calls the widget shows. */
const RECENT_TOOLS = 3;
const TICK_MS = 1000;

function elapsed(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function phaseWords(p: BuildProgress): string {
	switch (p.phase) {
		case "preparing":
			return "preparing the checkout";
		case "building":
			return `builder round ${p.round ?? 1}`;
		case "checking":
			return `running the check after round ${p.round ?? 1}`;
		case "landing":
			return "finishing";
	}
}

export interface ProgressView {
	update(progress: BuildProgress): void;
	/** One line for the /dream-build list. */
	line(): string;
	stop(): void;
}

/** A widget above the editor and a status line for a running build, updated every second. */
export function showProgress(ctx: ExtensionContext, slug: string, now: () => number = Date.now): ProgressView {
	const started = now();
	let current: BuildProgress = { phase: "preparing" };
	const tools: string[] = [];
	const line = () => `${slug}: ${phaseWords(current)} (${elapsed(now() - started)})`;
	const render = () => {
		try {
			ctx.ui.setStatus(KEY, `pi-dream: building ${line()}`);
			ctx.ui.setWidget(KEY, [`pi-dream build ${line()}`, ...tools.map((t) => `  ${t}`), "/dream-build cancel stops it"]);
		} catch {
			// The session is gone; the build goes on and its folder keeps the record.
		}
	};
	const timer = setInterval(render, TICK_MS);
	timer.unref();
	render();
	return {
		update(progress) {
			current = progress;
			if (progress.tool) {
				tools.push(progress.tool);
				if (tools.length > RECENT_TOOLS) tools.shift();
			}
			render();
		},
		line,
		stop() {
			clearInterval(timer);
			try {
				ctx.ui.setStatus(KEY, undefined);
				ctx.ui.setWidget(KEY, undefined);
			} catch {
				// Session already gone.
			}
		},
	};
}
