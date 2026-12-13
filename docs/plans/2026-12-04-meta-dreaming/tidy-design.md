# Tidy: revisit the memory itself

Written 2026-12-11. Layer 4 of [meta-dreaming-plan.md](meta-dreaming-plan.md).

## Status

Built on 2026-12-11, all four steps of the build order, and tested against a fake worker.

First run on the real memory, 2026-12-12 (`runs/20261212-184454-d33d70`): 34 notes and 22 open ideas
in, 5 proposals out, none dropped at filing, all 5 approved unedited in review. Three idea-revise
merges (pi-lens diagnostic confidence, subagent launch preflight, subagent output contract), each
closing the absorbed idea as merged; one merge of two situational notes about checkpoints; one
revise of a project note. Of 8 open pi-lens ideas it merged 1 pair; the other 7 ask for different
changes, so one change would not settle them.

## Why

A dream revisits a note only when a lesson from its new sessions matches it, and looks at ideas
only to avoid proposing one twice. By 2026-12-11 review had seen 40 `new` and 9 `revise`
candidates and no `merge` or `retire`, and 17 open ideas were waiting, 7 of them for pi-lens.

## What it does

`/dream tidy [--model provider/model] [--thinking level]` runs one worker over the memory alone:
every note, every idea, `rejected/`, the outcome summary, the tooling list and the user's
`AGENTS.md`. No transcripts, no digests, and no session is marked dreamed. It takes the dream lock,
so it never runs together with a dream. Its candidates go to `candidates/<host>/` and through
`/dream-review` like any other.

## Candidates

A tidy candidate says `origin: tidy` and lists its `basis`: the notes, ideas and rejected
proposals it rests on, as paths under the memory root. It has no `evidence`, since it cites no
transcript. Filing checks that every basis path exists in the run's snapshot.

For notes it uses the actions that exist:

- `merge`: two or more notes that say the same thing. As today, the merged note replaces the first
  source and the others are retired.
- `retire`: a note that proved wrong, is outdated, or repeats a standing rule.
- `revise`: a sharper version. A revise may now change the note's kind (core, situational,
  project): the note is written at the new kind's path and the old one is retired. Dreams may do
  this too.
- Split: one `revise` that keeps one part, and one `new` note for the other part, the two naming
  each other in their rationale. A `new` note from tidy gets the `seen` lines of the notes in its
  basis.

For ideas it gets two new actions; both name the idea file with `file`, since `target` already
means what the idea changes:

- `idea-revise`: `file: ideas/x.md`, the revised idea in the body (its fields and its Problem,
  Change and Check, as an `idea` candidate has them), and optional `absorbs`: other open ideas it
  replaces. Approving rewrites `ideas/x.md`, keeping its status and merging the `seen` lines, and
  closes each absorbed idea as dropped with the reason "merged into ideas/x.md".
- `idea-close`: `file: ideas/x.md`, `close: done` (the change it asks for exists already) or
  `close: dropped` (outdated, or a duplicate of a done or rejected idea), with the rationale as the
  reason.
- Split: one `idea-revise` that keeps one part, and one `idea` for the other.

Only open ideas can be revised, absorbed or closed: a built idea has work waiting in its review.
Filing records each file's hash, and review marks a candidate stale when a file changed since.

## Review

A tidy candidate shows its basis instead of evidence. An `idea-revise` shows a line diff of the
idea and the bodies of the ideas it absorbs; an `idea-close` shows the idea and how it closes.
Approve, Edit (for `idea-revise`, the revised idea), Reject and Skip work as for other candidates.
Approving closes ideas through the same code as `/dream-ideas`, so their outcome events are the
usual `source: "ideas"` ones; the review event itself has action `idea-revise` or `idea-close`.

## Prompt

The tidy worker proposes only what the files support: notes that say the same thing, a note that
mixes two situations, a note in the wrong kind, a note a standing rule already covers, open ideas
for the same target that one change settles, and ideas a done idea or a rejected one already
answers. It proposes nothing when the memory is tidy, and stays within `maxCandidatesPerDream`.

## Build order

Built in this order, and committed as one change.

1. Format: `origin`, `basis`, `file`, `close`, and the actions `idea-revise` and `idea-close`;
   parsing and serializing, and the rejected file.
2. Filing: tidy candidates validated against the snapshot (basis paths, open idea files, hashes),
   `seen` lines for a tidy `new` note, and a revise that changes kind.
3. Review: `idea-revise` and `idea-close`, the basis in the display, and a revise that moves a
   note.
4. The run: `prepareTidy`, the tidy prompt, `/dream tidy` with its preview and completions, README.

## Not in this slice

- Suggesting a tidy from `/dream` once the memory grew.
- Tidying notes across projects, such as a project note that belongs to two repositories.
