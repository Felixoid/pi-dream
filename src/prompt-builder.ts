/** A file whose text goes into the builder's prompt. */
export interface InlinedFile {
	file: string;
	text: string;
}

export interface BuilderPromptInput {
	/** The idea's title, as `/dream-ideas` shows it. */
	title: string;
	/** The idea's Problem, Change and Check. */
	body: string;
	checkout: string;
	kind: "worktree" | "copy";
	/** The file the idea changes, relative to the checkout. */
	target: string;
	/** The command pi-dream runs after the builder; undefined when the target has none. */
	check?: string;
	bash: boolean;
	git: "read" | "full";
	gh: boolean;
	finish: "leave" | "commit";
	/** The checkout root's AGENTS.md or CLAUDE.md. */
	repoRules?: InlinedFile;
	/** builder.contextFiles: the user's own style or rules for builders. */
	contextFiles: InlinedFile[];
	/** Other open ideas for the same target and name. */
	related: Array<{ title: string; body: string }>;
}

function gitRules(input: BuilderPromptInput): string {
	if (input.kind === "copy") {
		const after = input.finish === "commit" ? "After a passing check pi-dream applies it to the live files." : "The user applies it after review.";
		return `The checkout is a copy of the live files, without git. pi-dream compares it with its backup to find your change, so do not touch the live files. ${after}`;
	}
	const landing =
		input.finish === "commit"
			? "After a passing check pi-dream commits whatever you leave uncommitted, with your commit message."
			: "pi-dream leaves what you do not commit for the user to review.";
	const git =
		input.git === "full"
			? "You may run any git command and commit on the build branch. Push only when the idea asks for it."
			: "git is read-only for you: status, diff, log, show, grep, ls-files, blame and rev-parse; anything else is refused. Do not commit.";
	return `The checkout is a git worktree on its own build branch. ${git} ${landing}`;
}

function checkRules(input: BuilderPromptInput): string {
	const after = input.check
		? `After you finish, pi-dream runs \`${input.check}\` in the checkout; only its result counts. When it fails you get its output for one more round.`
		: "This target has no check command; say in your reply how you checked the change.";
	if (!input.bash) return `${after} You have no bash, so you cannot run the check or install anything; read the code carefully instead.`;
	const runIt = input.check ? ` Run \`${input.check}\` yourself before you finish.` : "";
	return `${after}${runIt} Set up whatever the change needs to run, such as dependencies, and leave the checkout clean: nothing but the change.`;
}

function inlined(heading: string, file: InlinedFile): string {
	return `## ${heading} (${file.file})\n\n${file.text.trimEnd()}\n`;
}

/** The builder worker's prompt: build one approved idea in its checkout, without the user's AGENTS.md. */
export function builderPrompt(input: BuilderPromptInput): string {
	const related = input.related.length
		? `\n## Other open ideas for the same target\n\nSettle them too when the same change does, and say which in your reply.\n\n${input.related.map((r) => `### ${r.title}\n\n${r.body.trimEnd()}\n`).join("\n")}`
		: "";
	const context = [
		...(input.repoRules ? [inlined("The repository's rules", input.repoRules)] : []),
		...input.contextFiles.map((f) => inlined("The user's notes for builders", f)),
	];
	return `# You are the builder of pi-dream

The user approved the tooling idea below and asked pi-dream to build it. Build it now: do not
plan for approval or ask questions, nobody will answer. Make the change the idea asks for and
nothing unrelated. When part of the idea rests on something that is not there, such as text the
idea says to change but the file does not have, skip that part and say why in your reply instead of
inventing it.

## Where you work

Your working directory is the checkout ${input.checkout}. Edit and write outside it are refused.
The file the idea changes is ${input.target}.

${gitRules(input)}
${input.gh ? "gh is allowed; post or open anything only when the idea asks for it." : "gh is refused."}

## Checks

${checkRules(input)} When the target has tests, add or update a test for the behavior you change.

## The idea: ${input.title}

${input.body.trimEnd()}
${related}${context.length ? `\n${context.join("\n")}` : ""}
## Your reply

End with what you changed, how you checked it, and anything left undone. The last section is
"## Commit message": a subject line, a blank line and a short body, with nothing after it.
`;
}

export function builderTask(): string {
	return "Build the idea now: follow your pi-dream builder instructions, then reply as they say.";
}

/** Another round on a finished build: the user read the change and asks for more. */
export function builderReviseTask(note: string): string {
	return [
		"Your earlier changes are in the checkout. The user reviewed them and asks for this:",
		"",
		note.trim(),
		"",
		"Change the checkout accordingly, then reply as your pi-dream builder instructions say.",
	].join("\n");
}

/** The second round's task: the first round's changes are in the checkout, and the check failed. */
export function builderRetryTask(check: string, tail: string, log: string): string {
	return [
		`Your first round's changes are in the checkout, but the check \`${check}\` failed. The last lines of its output:`,
		"",
		"```",
		tail.trimEnd(),
		"```",
		"",
		`The full output is in ${log}. Fix the cause, then reply as your pi-dream builder instructions say.`,
	].join("\n");
}
