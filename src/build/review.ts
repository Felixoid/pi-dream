import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { removeBuild } from "./folders.ts";
import { applyCopy, restoreCopy, writeChangeDiff } from "./copy.ts";
import { type IdeaBuild, type IdeaFile, ideaTitle } from "../core/idea-file.ts";
import { buildReport, cleanupCommands } from "./report.ts";
import { closeIdea, discardBuild, type IdeaEntry, type IdeaStore, recordIdea, unchanged } from "../ideas/store.ts";
import { CHANGED_ELSEWHERE } from "../ideas/command.ts";
import { LandConflict, type LandResult, landWorktree, landWorktreeWithMarkers, worktreeDiff } from "./land.ts";

const SHOW_DIFF = "Show the diff";
const LAND = "Land it in my checkout (uncommitted, you commit)";
const APPLY = "Apply the change to the live files";
const RESTORE = "Restore the live files from the backup";
const ASK = "Ask for changes (another builder round)";
const DONE = "Mark as done";
const DISCARD = "Discard the build (the idea goes back to open)";
const CLEAN = "Clean up now (remove the checkout, its branch and the build folder)";
const BACK = "Back";

export interface ReviewOptions {
	/** Starts another builder round in the background with the user's note; false when it could not start. */
	revise?: (entry: IdeaEntry, note: string) => Promise<boolean>;
}

/** How the change gets to the live files: Apply or Restore for a copy, Land for a worktree not landed yet and not the user's own. */
function landAction(build: IdeaBuild): string[] {
	if (build.kind === "copy") return [build.landed ? RESTORE : APPLY];
	if (build.applied || build.repo === build.checkout) return [];
	return [LAND];
}

function builtActions(build: IdeaBuild, revise: boolean): string[] {
	return [SHOW_DIFF, ...landAction(build), ...(revise ? [ASK] : []), DONE, DISCARD, BACK];
}

async function diffText(build: IdeaBuild): Promise<string> {
	if (build.kind === "worktree") return worktreeDiff(build);
	await writeChangeDiff(build.folder);
	return readFile(join(build.folder, "change.diff"), "utf8");
}

async function showDiff(ctx: ExtensionContext, entry: IdeaEntry, build: IdeaBuild): Promise<void> {
	let diff: string;
	try {
		diff = await diffText(build);
	} catch (error) {
		ctx.ui.notify(`pi-dream: could not read the diff: ${(error as Error).message}`, "error");
		return;
	}
	if (!diff.trim()) {
		ctx.ui.notify("pi-dream: the build has no changes.");
		return;
	}
	// The editor dialog is the viewer; whatever is typed into it is ignored.
	await ctx.ui.editor(`Diff of ${ideaTitle(entry.file.idea)} (read only)`, diff);
}

/** Records a worktree change landed in the user's checkout; the rewritten entry, or undefined when the idea changed meanwhile. */
async function markApplied(store: IdeaStore, entry: IdeaEntry, build: IdeaBuild): Promise<IdeaEntry | undefined> {
	const file: IdeaFile = { ...entry.file, updated: store.today, build: { ...build, applied: true } };
	return recordIdea(store, entry, file, { source: "build", outcome: "applied" });
}

/** Applies a copy build to the live files, or restores them; the idea records it. The rewritten entry, or undefined after telling the user why not. */
async function landCopy(ctx: ExtensionContext, store: IdeaStore, entry: IdeaEntry, build: IdeaBuild, outcome: "applied" | "restored"): Promise<IdeaEntry | undefined> {
	if (!build.target) {
		ctx.ui.notify(`pi-dream: ${entry.rel} does not say where the live files are.`, "error");
		return undefined;
	}
	if (!(await unchanged(store, entry))) {
		ctx.ui.notify(CHANGED_ELSEWHERE(entry.rel), "warning");
		return undefined;
	}
	let paths: string[];
	try {
		paths = outcome === "applied" ? await applyCopy(build.target, build.folder) : await restoreCopy(build.target, build.folder);
	} catch (error) {
		ctx.ui.notify(`pi-dream: ${outcome === "applied" ? "Apply" : "Restore"} stopped: ${(error as Error).message}`, "error");
		return undefined;
	}
	const file: IdeaFile = { ...entry.file, updated: store.today, build: { ...build, landed: outcome === "applied" } };
	const rewritten = await recordIdea(store, entry, file, { source: "build", outcome });
	if (!rewritten) {
		ctx.ui.notify(`pi-dream: the live files were ${outcome}, but ${entry.rel} changed meanwhile and does not record it.`, "warning");
		return undefined;
	}
	const files = paths.length === 1 ? "1 file" : `${paths.length} files`;
	ctx.ui.notify(`pi-dream: ${outcome} ${files} in ${build.target}${paths.length > 0 ? `: ${paths.join(", ")}` : ""}.`);
	return rewritten;
}

function landedMessage(build: IdeaBuild, result: LandResult): string {
	const lines = [`pi-dream: landed the build in ${build.repo}, uncommitted; review it with git diff and commit it yourself.`];
	if (result.written.length > 0) lines.push(`Changed: ${result.written.join(", ")}`);
	if (result.marked.length > 0) lines.push(`Conflict markers to resolve: ${result.marked.join(", ")}`);
	return lines.join("\n");
}

/** Lands a worktree build in the user's checkout; on a conflict, offers conflict markers. */
async function land(ctx: ExtensionContext, store: IdeaStore, entry: IdeaEntry, build: IdeaBuild): Promise<IdeaEntry | undefined> {
	let result: LandResult;
	try {
		result = await landWorktree(build);
	} catch (error) {
		if (!(error instanceof LandConflict) || !error.markable) {
			ctx.ui.notify(`pi-dream: could not land the build: ${(error as Error).message}`, "error");
			return undefined;
		}
		const withMarkers = await ctx.ui.confirm("Land with conflict markers?", `${error.message}.\n\nWrite those files with conflict markers for you to resolve, as git merge does, and land the rest?`);
		if (!withMarkers) return undefined;
		try {
			result = await landWorktreeWithMarkers(build);
		} catch (again) {
			ctx.ui.notify(`pi-dream: could not land the build: ${(again as Error).message}`, "error");
			return undefined;
		}
	}
	const rewritten = await markApplied(store, entry, build);
	ctx.ui.notify(landedMessage(build, result), result.marked.length > 0 ? "warning" : "info");
	if (!rewritten) ctx.ui.notify(`pi-dream: ${entry.rel} changed meanwhile and does not record that the build landed.`, "warning");
	return rewritten;
}

async function cleanUp(ctx: ExtensionContext, build: IdeaBuild): Promise<boolean> {
	try {
		await removeBuild(build);
		ctx.ui.notify(`pi-dream: removed the build in ${build.folder}.`);
		return true;
	} catch (error) {
		ctx.ui.notify(`pi-dream: could not remove the build: ${(error as Error).message}`, "error");
		return false;
	}
}

async function discard(ctx: ExtensionContext, store: IdeaStore, entry: IdeaEntry, build: IdeaBuild): Promise<void> {
	const reason = (await ctx.ui.input("Why discard this build? (one line)"))?.trim();
	if (!reason) return;
	if (build.kind === "copy" && build.landed) {
		const restored = await landCopy(ctx, store, entry, build, "restored");
		if (!restored) return;
		entry = restored;
	}
	if (!(await discardBuild(store, entry, reason))) {
		ctx.ui.notify(CHANGED_ELSEWHERE(entry.rel), "warning");
		return;
	}
	const kept = build.applied ? ` The change is still in your checkout ${build.repo}; undo it with git if you do not want it.` : "";
	ctx.ui.notify(`pi-dream: ${entry.rel} is open again.${kept}`);
	if (await ctx.ui.confirm("Remove the build now?", cleanupCommands(build).join("\n"))) {
		await cleanUp(ctx, build);
		return;
	}
	ctx.ui.notify([`pi-dream: the build is still there until a later /dream-build prunes it; to remove it now:`, ...cleanupCommands(build).map((c) => `  ${c}`)].join("\n"));
}

/** A closed idea's build, while its folder lasts: read-only, with clean up. */
async function reviewDone(ctx: ExtensionContext, entry: IdeaEntry, build: IdeaBuild): Promise<void> {
	for (;;) {
		const action = await ctx.ui.select(`${ideaTitle(entry.file.idea)} (done)\n\n${buildReport(build)}`, [SHOW_DIFF, CLEAN, BACK]);
		if (action === SHOW_DIFF) await showDiff(ctx, entry, build);
		else if (action === CLEAN) {
			if (await ctx.ui.confirm("Remove the build?", cleanupCommands(build).join("\n"))) await cleanUp(ctx, build);
			return;
		} else return;
	}
}

/**
 * A build's review: its summary, then the diff, landing it in the user's checkout (or applying a
 * copy), another round with the user's note, done or discard. A closed idea's build is read-only.
 */
export async function reviewBuild(ctx: ExtensionContext, store: IdeaStore, entry: IdeaEntry, options: ReviewOptions = {}): Promise<void> {
	if (!entry.file.build) return;
	if (entry.file.status !== "built") {
		if (existsSync(entry.file.build.folder)) await reviewDone(ctx, entry, entry.file.build);
		return;
	}
	for (;;) {
		const build: IdeaBuild | undefined = entry.file.build;
		if (!build) return;
		const action = await ctx.ui.select(`${ideaTitle(entry.file.idea)}\n\n${buildReport(build)}`, builtActions(build, options.revise !== undefined));
		if (action === undefined || action === BACK) return;
		if (action === SHOW_DIFF) {
			await showDiff(ctx, entry, build);
			continue;
		}
		if (action === LAND || action === APPLY || action === RESTORE) {
			const rewritten = action === LAND ? await land(ctx, store, entry, build) : await landCopy(ctx, store, entry, build, action === APPLY ? "applied" : "restored");
			if (rewritten) entry = rewritten;
			continue;
		}
		if (action === ASK) {
			const note = (await ctx.ui.editor("What should the builder change? It works in the same checkout.", ""))?.trim();
			if (!note) continue;
			if (await options.revise?.(entry, note)) return;
			continue;
		}
		if (action === DONE) {
			if (await closeIdea(store, entry, { status: "done", by: "user" })) ctx.ui.notify(`pi-dream: ${entry.rel} marked done.`);
			else ctx.ui.notify(CHANGED_ELSEWHERE(entry.rel), "warning");
			return;
		}
		await discard(ctx, store, entry, build);
		return;
	}
}
