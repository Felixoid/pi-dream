import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Idea, parseIdeaFile, serializeIdeaFile } from "../core/idea-file.ts";
import { isPrivatePath, type Memories } from "../core/memory.ts";
import { type Note, parseNote, serializeNote } from "../core/note.ts";
import { ideaEdits, noteEdits, REJECT_REASONS } from "../core/outcomes.ts";
import type { IdeaStore } from "../ideas/store.ts";
import {
	changedSince,
	closeIdeaFile,
	type Edited,
	fileRejected,
	recordReview,
	removeCandidate,
	reviseIdeaFile,
	stillPending,
	writeIdea,
	writeNote,
	type Written,
	writeToShared,
} from "./apply.ts";
import { type Assessment, assess, assessIdeas, fallbackNote, type IdeaFiles, listPending, type Pending, resultNote } from "./pending.ts";
import { approveOptions, describe, describeIdea, describeIdeaFile, ideaFileOptions, OTHER_REASON, TO_SHARED } from "./screens.ts";

type Outcome = "approved" | "rejected" | "skipped" | "elsewhere" | "stop";
/** How applying a decision went: written, the candidate handled elsewhere, kept after a refusal, or to be shown again. */
type Applied = "done" | "elsewhere" | "kept" | "again";

export interface ReviewContext {
	ctx: ExtensionContext;
	memories: Memories;
	today: string;
	/** This host; its outcome log records the review. */
	host: string;
}

/** One kind of candidate on the review screen: what it shows, and what its choices other than Skip and Reject do. */
interface Screen {
	/** Rereads the files the candidate touches and draws the screen. */
	show(): Promise<{ text: string; options: string[] }>;
	/** Acts on Approve, Edit and their variants; "again" draws the screen once more. */
	act(choice: string): Promise<Outcome | "again">;
}

class Review {
	private readonly r: ReviewContext;
	private readonly store: IdeaStore;

	constructor(r: ReviewContext) {
		this.r = r;
		this.store = { memories: r.memories, host: r.host, today: r.today };
	}

	private notify(message: string, level: "info" | "warning" | "error" = "info"): void {
		this.r.ctx.ui.notify(message, level);
	}

	async one(p: Pending, index: number, total: number): Promise<Outcome> {
		const c = p.candidate;
		if (c.action === "idea-revise" || c.action === "idea-close") return this.loop(p, this.ideaFileScreen(p, index, total));
		if (c.idea) return this.loop(p, this.ideaScreen(p, c.idea, index, total));
		return this.loop(p, this.noteScreen(p, index, total));
	}

	/** Shows the candidate until the user decides: Skip and Reject work alike for every kind, the rest is the screen's. */
	private async loop(p: Pending, screen: Screen): Promise<Outcome> {
		for (;;) {
			const { text, options } = await screen.show();
			const choice = await this.r.ctx.ui.select(text, options);
			if (choice === undefined) return "stop";
			if (choice === "Skip") {
				await recordReview(this.store, p, "skipped");
				return "skipped";
			}
			if (choice === "Reject") {
				const rejected = await this.reject(p);
				if (rejected === "back") continue;
				return rejected;
			}
			const outcome = await screen.act(choice);
			if (outcome !== "again") return outcome;
		}
	}

	/** A note: new, support, revise, retire or merge; it can also be edited, or approved into the shared memory. */
	private noteScreen(p: Pending, index: number, total: number): Screen {
		const c = p.candidate;
		let state: Assessment;
		let result: Note | undefined;
		let blocked = false;
		return {
			show: async () => {
				state = await assess(this.r.memories, c);
				result = resultNote(c, state.currents, this.r.today);
				blocked = state.gone.length > 0 || state.conflict;
				const shareable = isPrivatePath(p.rel) && c.action === "new";
				const options = blocked ? ["Reject", "Edit as a new note", "Skip"] : [...approveOptions(shareable, c.note?.kind === "project"), "Edit", "Reject", "Skip"];
				return { text: describe(p, index, total, state, result), options };
			},
			act: async (choice) => {
				if (choice === TO_SHARED && result) return this.shareNew(p, result, state);
				let edited: Edited | undefined;
				let edits: string[] = [];
				if (choice !== "Approve") {
					const before = result ?? fallbackNote(c, this.r.today);
					const text = await this.r.ctx.ui.editor(blocked ? "Edit, then save to write it as a new note" : "Edit, then save to approve", serializeNote(before));
					if (text === undefined) return "again";
					const parsed = parseNote(text);
					if (!parsed.ok) {
						this.notify(`pi-dream: the edited note is invalid (${parsed.error}); nothing written.`, "error");
						return "again";
					}
					edited = { text, note: parsed.note, asNew: blocked };
					edits = noteEdits(before, parsed.note);
				}
				if (!edited?.asNew && !(await this.confirmStale(state))) return "again";
				if (!edited?.asNew && !(await this.confirmSharedChange(p))) return "again";
				const applied = await this.apply(p, state, () => writeNote(this.store, p, edited));
				if (applied === "again") return "again";
				if (applied !== "done") return applied === "elsewhere" ? "elsewhere" : "skipped";
				await recordReview(this.store, p, "approved", { edits });
				return "approved";
			},
		};
	}

	/** An idea touches no note: approving files it in ideas/ for the user to act on with /dream-ideas. */
	private ideaScreen(p: Pending, proposed: Idea, index: number, total: number): Screen {
		let idea = proposed;
		const isPrivate = isPrivatePath(p.rel);
		return {
			show: async () => ({ text: describeIdea(p, idea, index, total), options: [...approveOptions(isPrivate, false), "Edit", "Reject", "Skip"] }),
			act: async (choice) => {
				if (choice === "Edit") {
					const edited = await this.editIdea("Edit the idea, then save to approve", idea);
					if (!edited) return "again";
					idea = edited;
				}
				if (!(await this.stillPending(p))) return "elsewhere";
				const rel = await writeIdea(this.store, p, idea, isPrivate && choice !== TO_SHARED);
				this.notify(`pi-dream: wrote ${rel}; act on it with /dream-ideas.`);
				await this.removeCandidate(p);
				await recordReview(this.store, p, "approved", { edits: ideaEdits(proposed, idea), ...(choice === TO_SHARED ? { reason: "approved to shared" } : {}) });
				return "approved";
			},
		};
	}

	/** idea-revise rewrites an open idea and closes the ideas it absorbs; idea-close closes one. */
	private ideaFileScreen(p: Pending, index: number, total: number): Screen {
		const c = p.candidate;
		let revised = c.idea;
		let files: IdeaFiles;
		return {
			show: async () => {
				files = await assessIdeas(this.r.memories, c);
				return { text: describeIdeaFile(p, files, revised, index, total), options: ideaFileOptions(c, files.gone.length > 0) };
			},
			act: async (choice) => {
				if (choice === "Edit" && revised) {
					const edited = await this.editIdea("Edit the revised idea, then save to approve", revised);
					if (!edited) return "again";
					revised = edited;
				}
				if (!(await this.confirmStale(files))) return "again";
				if (!(await this.stillPending(p))) return "elsewhere";
				if (!(await this.unchangedSince(files.shown)) || !files.current) return "again";
				if (!(await this.applyIdeaFile(c, files, revised))) {
					this.notify(`pi-dream: ${c.file} changed while you were reviewing; showing the candidate again.`, "warning");
					return "again";
				}
				await this.removeCandidate(p);
				await recordReview(this.store, p, "approved", c.idea && revised ? { edits: ideaEdits(c.idea, revised) } : {});
				return "approved";
			},
		};
	}

	/** Revises the idea or closes it, as the candidate says, and tells what changed; false when the idea changed meanwhile. */
	private async applyIdeaFile(c: Pending["candidate"], files: IdeaFiles, revised: Idea | undefined): Promise<boolean> {
		const current = files.current!;
		if (c.action !== "idea-revise") {
			const status = await closeIdeaFile(this.store, current, c);
			if (!status) return false;
			this.notify(`pi-dream: ${current.rel} marked ${status}.`);
			return true;
		}
		const done = await reviseIdeaFile(this.store, current, files.absorbed, revised!);
		if (!done) return false;
		for (const rel of done.open) this.notify(`pi-dream: ${rel} changed meanwhile and stays open.`, "warning");
		this.notify(`pi-dream: revised ${current.rel}${done.closed.length > 0 ? `; closed ${done.closed.join(", ")} as merged into it` : ""}.`);
		return true;
	}

	/** The idea in the editor; the edited one, or undefined when the user cancelled or wrote an invalid idea. */
	private async editIdea(title: string, idea: Idea): Promise<Idea | undefined> {
		const text = await this.r.ctx.ui.editor(title, serializeIdeaFile({ status: "open", idea, seen: [] }));
		if (text === undefined) return undefined;
		const parsed = parseIdeaFile(text);
		if (parsed.ok) return parsed.file.idea;
		this.notify(`pi-dream: the edited idea is invalid (${parsed.error}); nothing written.`, "error");
		return undefined;
	}

	/** Rereads the candidate right before acting, so a candidate another host already handled is not applied twice. */
	private async stillPending(p: Pending): Promise<boolean> {
		if (await stillPending(this.store, p)) return true;
		this.notify(`pi-dream: ${p.rel} was already handled or changed elsewhere; skipped.`, "warning");
		return false;
	}

	/** True when every file the candidate touches is still as the user saw it on the screen. */
	private async unchangedSince(shown: ReadonlyMap<string, string | undefined>): Promise<boolean> {
		const changed = await changedSince(this.store, shown);
		if (changed.length === 0) return true;
		this.notify(`pi-dream: ${changed.join(", ")} changed while you were reviewing; showing the candidate again.`, "warning");
		return false;
	}

	private async removeCandidate(p: Pending): Promise<void> {
		const failed = await removeCandidate(this.store, p);
		if (failed) this.notify(`pi-dream: applied, but could not delete ${p.rel} (${failed}); delete it by hand so it is not offered again.`, "error");
	}

	private async confirmStale(state: { stale: string[] }): Promise<boolean> {
		if (state.stale.length === 0) return true;
		return this.r.ctx.ui.confirm("Approve a stale candidate?", `${state.stale.join(", ")} changed since the dream read it. Approve anyway?`);
	}

	/** A private candidate that rewrites a shared note puts text learned at private work into the memory that syncs: ask first. */
	private async confirmSharedChange(p: Pending): Promise<boolean> {
		const c = p.candidate;
		if (!isPrivatePath(p.rel) || c.action === "new" || c.action === "support") return true;
		const shared = [c.target, ...(c.sources ?? []).map((s) => s.path)].filter((path): path is string => path !== undefined && !isPrivatePath(path));
		if (shared.length === 0) return true;
		return this.r.ctx.ui.confirm("Change a shared note?", `This candidate rests on private sessions, and approving it rewrites ${[...new Set(shared)].join(", ")} in the shared memory, which syncs. Approve anyway?`);
	}

	/** Writes a note decision after rereading the candidate and every file the screen showed; deletes the candidate once written. */
	private async apply(p: Pending, shown: Assessment, write: () => Promise<Written>): Promise<Applied> {
		if (!(await this.stillPending(p))) return "elsewhere";
		if (!(await this.unchangedSince(shown.shown))) return "again";
		const written = await write();
		if (written.status === "again") return "again";
		if (written.status === "refused") {
			this.notify(`pi-dream: ${written.why}; nothing written.`, "error");
			return "kept";
		}
		if (written.message) this.notify(written.message);
		await this.removeCandidate(p);
		return "done";
	}

	/** Approve to shared: the private new note goes into the shared memory under the same path. */
	private async shareNew(p: Pending, note: Note, shown: Assessment): Promise<Outcome | "again"> {
		const applied = await this.apply(p, shown, () => writeToShared(this.store, p, note));
		if (applied === "again") return "again";
		if (applied !== "done") return applied === "elsewhere" ? "elsewhere" : "skipped";
		await recordReview(this.store, p, "approved", { reason: "approved to shared" });
		return "approved";
	}

	/** A short pick list keeps the reasons comparable in the outcome log; "other" still takes free text. */
	private async rejectReason(): Promise<string | undefined> {
		const picked = await this.r.ctx.ui.select("Why reject this candidate?", [...REJECT_REASONS, OTHER_REASON]);
		if (picked !== OTHER_REASON) return picked;
		return (await this.r.ctx.ui.input("Why reject this candidate? (one line)"))?.trim() || undefined;
	}

	private async reject(p: Pending): Promise<"rejected" | "elsewhere" | "back"> {
		const reason = await this.rejectReason();
		if (!reason) return "back";
		if (!(await this.stillPending(p))) return "elsewhere";
		await fileRejected(this.store, p, reason);
		await this.removeCandidate(p);
		await recordReview(this.store, p, "rejected", { reason });
		return "rejected";
	}
}

export async function runReview(r: ReviewContext): Promise<void> {
	const { pending, warnings } = await listPending(r.memories);
	if (warnings.length > 0) r.ctx.ui.notify(["pi-dream:", ...warnings].join("\n"), "warning");
	if (pending.length === 0) {
		r.ctx.ui.notify("pi-dream: no candidates to review.");
		return;
	}
	const review = new Review(r);
	const counts = { approved: 0, rejected: 0, skipped: 0, elsewhere: 0 };
	let index = 0;
	for (const p of pending) {
		index++;
		const outcome = await review.one(p, index, pending.length);
		if (outcome === "stop") break;
		counts[outcome]++;
	}
	const left = pending.length - counts.approved - counts.rejected - counts.elsewhere;
	const elsewhere = counts.elsewhere > 0 ? `, ${counts.elsewhere} already handled elsewhere` : "";
	r.ctx.ui.notify(`pi-dream review: approved ${counts.approved}, rejected ${counts.rejected}${elsewhere}, ${left} left for later.`);
}
