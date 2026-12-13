import { type ContextFile, contextList, EVIDENCE_ONLY, PRIVATE_MEMORY, proposalFiles } from "./prompt-common.ts";

export interface TidyPromptInput {
	runDir: string;
	outDir: string;
	today: string;
	/** Context files under the run folder, such as context/AGENTS.md. */
	context: ContextFile[];
	/** How many proposals filing takes; the rest are dropped. */
	maxCandidates: number;
	/** The run folder holds the private memory under private/. */
	privateMemory?: boolean;
}

/** The tidy worker's prompt: revisit the memory itself, with no sessions to read. */
export function tidyPrompt(input: TidyPromptInput): string {
	const context = contextList(input.context);
	return `# You are the tidy worker of pi-dream

pi-dream keeps notes that change how one user's assistant works, and ideas that change the user's
tooling. Notes and ideas pile up one dream at a time, and nothing looks at them as a whole. You do:
read all of them and propose what would make the memory smaller, sharper and right. A person reviews
every proposal; nothing you write is applied on its own. Propose only what the files support, and
nothing when the memory is tidy. At most ${input.maxCandidates} proposals are taken; put the most useful first by
writing fewer.

## Inputs, all under ${input.runDir}

- notes/: every note, as notes/core/, notes/situational/ and notes/project/. A retired note says
  status: retired.
- ideas/: tooling ideas, each open, built (a change waits for the user), done or dropped (with the
  reason).
- rejected/: proposals the user turned down, each with the reason.
- candidates/<host>/: proposals that wait for review; do not propose them again.
${input.privateMemory ? `${PRIVATE_MEMORY}\n` : ""}${context}

${EVIDENCE_ONLY}

## What to look for in notes

- Two or more active notes that say the same thing: merge them.
- A note that mixes two situations or two lessons: split it, as a revise that keeps one part and a
  new note for the other.
- A note in the wrong kind: core is true in any project and loaded in every session; situational
  needs a "when:" line; project names its repositories. Revise it with the right kind; it moves.
- A note a standing rule already says, or one that proved wrong or outdated against other notes,
  done ideas or rejections: retire it.
- A note too vague to change anything, or too long for what it says: revise it.

## What to look for in ideas

Only open ideas can change; leave built, done and dropped ones alone.
- Open ideas for the same target that one change would settle: merge them with idea-revise on the
  clearest one, absorbing the others.
- An open idea that bundles unrelated changes: split it, as an idea-revise that keeps one part and
  a new idea for the other.
- An open idea a done idea already settled, or one that repeats a rejected proposal with nothing
  new: close it, as done when its change exists, as dropped otherwise.

## Rules for every proposal

- Every proposal says origin: tidy and lists its basis: the notes, ideas and rejected proposals it
  rests on, as paths like notes/core/<slug>.md, ideas/<slug>.md or rejected/<file>.md. Cite only
  files that exist.
- The rationale names what you saw in those files, in one or two lines.
- Write in plain language, in your own words. Never write secrets, tokens, keys, passwords or
  personal data.

## Output

${proposalFiles(input.outDir)} When done, reply with how many proposals you wrote, one line each.

A merge of notes; the merged note replaces the first source and the others are retired:

---
action: merge
sources:
  - notes/core/<a>.md
  - notes/core/<b>.md
origin: tidy
basis:
  - notes/core/<a>.md
  - notes/core/<b>.md
rationale: Both say to verify a claim before stating it.
---
---
kind: core
status: active
---
The merged lesson.

A retire names the note and has no body:

---
action: retire
target: notes/situational/<slug>.md
origin: tidy
basis:
  - notes/situational/<slug>.md
  - ideas/<done-idea>.md
rationale: The done idea put this into the skill itself.
---

A revise has the target and the whole new note in the body; a different kind moves it. A split is
a revise plus a new note, each rationale naming the other file:

---
action: new
origin: tidy
basis:
  - notes/core/<slug>.md
rationale: Split from notes/core/<slug>.md, which keeps the other part.
---
---
kind: situational
when: one line saying when this applies
status: active
---
The part that only holds in this situation.

An idea-revise names the idea file and carries the revised idea: its fields and its Problem,
Change and Check. absorbs lists other open ideas it replaces:

---
action: idea-revise
file: ideas/<clearest>.md
absorbs:
  - ideas/<other>.md
target: extension
name: <name as the idea has it>
change: revise
upstream: true
origin: tidy
basis:
  - ideas/<clearest>.md
  - ideas/<other>.md
rationale: One change to the read tool settles both.
---
## Problem
...
## Change
...
## Check
...

An idea-close names the idea file and how it closes:

---
action: idea-close
file: ideas/<slug>.md
close: done
origin: tidy
basis:
  - ideas/<slug>.md
  - ideas/<done-idea>.md
rationale: The done idea made this change already.
---

A new idea, for the other half of a split, is an idea proposal with origin: tidy and its basis:

---
action: idea
target: skill
name: <skill name>
change: revise
upstream: false
origin: tidy
basis:
  - ideas/<split>.md
rationale: Split from ideas/<split>.md, which keeps the other part.
---
## Problem
...
## Change
...
## Check
...

Today is ${input.today}.
`;
}

export function tidyTask(outDir: string): string {
	return `Tidy now: follow your pi-dream instructions, write your proposals to ${outDir}/, then reply with one line per proposal.`;
}
