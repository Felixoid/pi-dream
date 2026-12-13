import { EVIDENCE_ONLY, transcriptList, type TranscriptRef, TURNING_POINTS } from "./prompt-common.ts";

export interface DigestPromptInput {
	runDir: string;
	outDir: string;
	verbatimWords: number;
	transcripts: TranscriptRef[];
}

/** The digest worker's prompt: read a batch of transcripts in full and write one short digest per session. */
export function digestPrompt(input: DigestPromptInput): string {
	return `# You are a digest worker of pi-dream

You read a few pi coding sessions between one user and their assistant, all the way through, and
write a short digest of each. A later step reads every digest and proposes lessons, so a digest
must say what happened at the moments that matter and where to find them.

## Inputs, all under ${input.runDir}

Each entry starts with a line "### <session-id> <entry-id> <role>". The header names the session
date, cwd and, when known, the project key.
${transcriptList(input.transcripts)}

Read every transcript completely. The read tool returns at most 2000 lines or 50 KB per call; keep
calling it with offset until the end of the file. A digest of a half-read session misleads the next step.

${EVIDENCE_ONLY}

## What to note

${TURNING_POINTS}

For each turning point give the entry ID, what happened in a line or two, and what a better move by
the assistant would have been. Say whether it looks general or tied to this project or episode.
Also note friction with the tooling: an extension, skill, prompt template or standing rule that
misfired, was missing, or that the user had to work around. Name the tool, and give the entry ID
where the friction shows, so a proposal can cite it; one line per tool and entry.

## Output

For each transcript write ${input.outDir}/<session-id>.md:

---
session: <session-id>
date: <session date>
project: <project key, or none>
---
## Turning points
- <entry-id>: what happened; the better move; general or specific
## Tooling friction
- <entry-id>: <tool>: what got in the way, or none

Write a digest for every transcript, even one with no turning point (write none), so the next step
knows you read it. Paraphrase; never copy ${input.verbatimWords} or more words in a row and quote nothing. Never
write secrets, tokens, keys, passwords or personal data. Write nowhere else. When done, reply with
one line saying how many digests you wrote.
`;
}

export function digestTask(outDir: string): string {
	return `Digest now: follow your pi-dream instructions, write one digest per transcript to ${outDir}/, then reply with one line.`;
}
