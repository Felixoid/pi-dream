# Meta-dreaming: a dream that learns from its own outcomes

Status: in progress. Ownership and layer 1 are done and verified in real runs, idea closes record
`by` (user or agent), builder stage A is built and made its first real build, and tidy (layer 4)
ran on the real memory twice. The private memory is in use since 2026-12-18. Written 2026-12-04,
updated 2026-12-18. Start a new session at "Next steps"
below. File paths here are as they were when each part was written;
[docs/architecture.md](../../architecture.md) maps the code as it is after the
[refactor](../2026-12-11-refactor/refactor-plan.md).

## Why

A dream already sees `rejected/`, but only to avoid proposing the same thing twice. It never learns
how its proposals fared: which kinds you approve, which you reject and why, what you change before
approving.

Approved ideas also go nowhere on their own. On 2026-12-09 `ideas/` held 25 ideas and none was done:
`/dream-ideas` only puts a prompt in the editor, and nothing picks an idea up. The loop stalls at the
operator. The goal is a loop that runs without one: dream, propose, build, check the outcome, learn.

## Signals

- Review outcomes: approved, rejected with a reason, approved after an edit (and what changed),
  skipped again and again.
- Filing outcomes: candidates dropped at filing, with the reason (bad citation, copied text,
  unknown project, over the limit).
- Ideas: built, done or dropped, and whether the friction stopped after a done idea.
- Run records: coverage and the skipped friction groups from each `worker.log`.

## Layers, cheapest first

### 1. Outcome log (done)

- `src/outcomes.ts` appends one JSON line per event to `memory/outcomes/<host>.jsonl`: date,
  source (review, filing, ideas, run), outcome, kind, action, subject, reason, and an edit summary
  when the user edited before approving (kind changed, `when` rewritten, body shorter or longer,
  projects changed). Only the summary, not the diff: the approved note stays in `notes/` anyway.
- The subject is the candidate's or idea file's slug, so an idea's approval and its closing match;
  for a support applied at filing it is the note path; for skipped friction, the group name.
- The host in the file name is the host that wrote the event, so synced hosts never write the same
  file. The first write creates `outcomes/`.
- Hook points:
  - review (`src/review.ts`): approve, edit, reject, and skip, which leaves no trace today.
    `ReviewContext` needs the host.
  - filing (`fileCandidates` in `src/dream.ts`): dropped candidates with the full reason, which
    the summary buckets (over the limit, unknown citation, copied text, secret, unknown project, bad
    target, invalid); supports applied straight to a note.
  - ideas (`src/ideas.ts`): done and dropped, with `by: user` from `/dream-ideas` or `by: agent`
    from the `dream_idea_done` tool; the summary says which. The five closes before the field
    were backfilled by hand on 2026-12-10. The summary cuts each reason to 120 characters; the
    worker's `ideas/` copy keeps the full one.
  - run: the `skipped <group>: <reason>` lines from `worker.log`. The prompt asks for the tool's
    short name as the group (pi-lens, work-report, Rule 1), one line per tool, so repeats across
    dreams can be counted; free-text names never repeated in the first two dreams. Verified on
    2026-12-10: one line per tool, and pi-lens reached "Friction skipped more than once".
- Rejection reasons come from a pick list (too niche, belongs to a project, outdated, duplicate,
  wrong) plus "other" with free text. Past reasons such as "Too situational", "tooooooo nische" and
  "meh?" show that free text alone splits one cause into many spellings.
- The dream gives the worker `context/outcomes.md`: recent events grouped by kind with their
  reasons, for example "situational notes: 7 proposed, 3 rejected as too niche". The raw JSONL is not
  copied into the run.
- Show reasons and patterns, not an acceptance score, so the worker calibrates instead of chasing
  approval.
- Backfilled once (2026-12-10, 70 events) from `rejected/`, `ideas/` and `notes/` into
  `outcomes/backfill.jsonl`, approvals included, or the summary read as "everything gets
  rejected". Notes had no approval date, so `updated` stands in.
- Verified in real runs on 2026-12-10: the worker gets `context/outcomes.md`, filing and skipped
  friction are logged, the reject pick list works, and the worker cited a past "outdated"
  rejection when it skipped re-proposing a fix.
- Not done: per-run coverage in the summary; `run.json` keeps it per run already.

### 2. Self-ideas

This already happens through the normal idea path: `ideas/idea-dream-approved-ideas-builder.md` is
a dream's own proposal for the builder below. What is missing:

- The dream cites outcome patterns, not only session friction, for example "the last 5 rejections
  say too niche; raise the bar for situational notes". That needs a second evidence type, outcome
  events instead of transcript entries, and filing must validate it.
- A first such pattern: the review on 2026-12-10 rejected three proposals as "belongs to a
  project" (two situational notes, one idea), all lessons from one product filed as general.
  The worker sees them in `context/outcomes.md`; if later dreams keep doing it, that is the first
  case for an outcome-cited idea.
- pi-dream must count as the user's own code (see Ownership), so its ideas reach the builder instead
  of becoming upstream drafts.

### 3. Dream notes (decide after 50 to 100 outcomes)

- A note kind `dream` in `notes/dream/`, loaded into the dream worker's prompt the way core notes
  are loaded into sessions, for example "a lesson needs two sessions unless the incident was costly".
- Proposed, reviewed, supported and retired like any note, so every rule the dream follows was
  approved by the user.
- Improves the dream without code changes.

### 4. Tidy: revisit the memory itself (built 2026-12-11)

Built as [tidy-design.md](tidy-design.md) describes; the sketch below is what it started from.
Where they differ, the design doc holds: a split is a revise plus a new note (or an idea-revise
plus a new idea), and review events keep `source: "review"` with the actions `idea-revise` and
`idea-close`. First run on the real memory on 2026-12-12; see the Status in
[tidy-design.md](tidy-design.md).

A dream revisits a note only when a lesson from its new sessions matches it (`src/prompt.ts`:
"If a lesson matches an existing note, propose support, revise, merge or retire"), and never
looks at ideas except to avoid proposing one twice. By 2026-12-11 the review log held 40 `new`, 9
`revise` and no `merge` or `retire`, and 7 open ideas for pi-lens alone, likely overlapping.

- `/dream tidy`: a worker over the memory only, without transcripts: every note, every open
  idea, `rejected/`, the outcome summary and the tooling list.
- For notes it proposes merge, retire and revise as today, plus split (one note into two) and a
  move to another kind (core, situational, project), which revise refuses now.
- For ideas it proposes merge (one idea absorbs others, which close as duplicates of it), split,
  revise, and close as settled or outdated with the reason.
- Evidence is the notes and ideas themselves: paths with their hashes, as merge sources are
  checked now, and their `seen` lines. Filing rejects a candidate that cites a file it changed.
- Candidates go through `/dream-review` like any other; outcome events get `source: "tidy"`.
- Manual first. Later the dream can suggest it, for example once the memory gained ten notes or
  ideas since the last tidy.
- Open: what a split does with the `seen` lines (both halves keep them, probably), and whether an
  idea merge needs its own review screen showing the absorbed ideas.

## Closing the loop: the builder

### Ownership comes first

`owner()` in `src/tooling.ts` marks every `origin === "package"` item as upstream. pi-dream is
loaded as a local-path package (`../../Space/Felixoid/github/Felixoid/pi-dream` in settings), so the
inventory lists it as `(package, upstream)`, and so is `@felixoid/py-yank`, whose source lives in
the sibling checkout `~/Space/Felixoid/github/Felixoid/pi-yank`. Its fence parser idea was rejected
as "already fixed", which a look at the source would have caught.

Done:

- A local-path package is yours; its files already sit in the checkout.
- An npm package is yours when a git checkout next to a local package has a `package.json` with the
  same name and a remote with the same owner (`github.com/felixoid`); the inventory says
  `yours, source at <checkout>`, and the prompt sends the change there. A clone of someone else's
  package in the same folder has another owner and stays upstream; a fork under the user's account
  counts as theirs.
- Git packages stay upstream on purpose: `ClickHouse/skills` is shared, not the user's. Revisit when
  a git package the user owns shows up.

Left:

- An `ownedSources` map in the config, for a checkout that sits elsewhere. No case needs it yet.
- Idea files filed before the fix kept a wrong `upstream` flag; the one affected,
  `ideas/idea-dream-approved-ideas-builder.md`, was fixed by hand on 2026-12-10. Ideas filed after
  the fix get `upstream: "false"` for pi-dream.
- Every run folder keeps the inventory the worker saw as `tooling.md`, to check owner labels
  against the proposals.

### Who and when

The first slice is designed in [builder-design.md](builder-design.md); where it differs from this
section, the design wins.

- A third worker, the builder, separate from the dream worker; the dream worker stays read-only.
- `/dream-build` lists the open ideas and asks which one to build, like `/dream-ideas`; with no
  operator, the idle trigger picks the next owned idea itself. One idea per run, with a time and
  token budget.
- Its own command, like `/dream-review` and `/dream-ideas`, not a `/dream` subcommand: a build has
  its own flags (model, budget, idea), its own cancel and status, which would be ambiguous next
  to the dream's. `/dream ideas` moved to `/dream-ideas` for the same reason, before anyone used it.
- It skips an idea whose target and rule or file match another open idea, and proposes a merge
  instead. Two hosts dreaming at once can propose the same change (two Rule 3 revisions on
  2026-12-09).
- The idea file records the build: `status: built`, the branch or draft path, the test result.
- Done: any session can close an idea with the `dream_idea_done` tool (idea file plus one line on
  what changed), which writes the same file change as `/dream-ideas` and an outcome event with
  `by: agent`. Dropping an idea stays with the user. The work prompt names the tool and lists other
  open ideas for the same target and name; five ideas were closed this way on 2026-12-10 (two
  Rule 3, two work-report, the tooling inventory).
- No tools for reviewing candidates: review is the human gate, and agent rejections would mix
  with the user's reasons that layer 1 learns from.

### Routing by owner

- Yours (pi-dream, your skills, extensions and packages): a branch in a git worktree of the source
  checkout, with tests run.
- AGENTS.md rules: a proposed diff only. Rules steer every session, so they keep a human gate the
  longest.
- Upstream: a drafted issue or PR description next to the idea, never posted; or a local workaround
  in your own config, with the upstream part marked drafted.

### Stages toward no operator

| Stage | Builder does | Operator does | Moves on when |
| --- | --- | --- | --- |
| A | prepares the change in a worktree | reviews, commits, pushes | builds are mostly accepted unedited |
| B | applies low-risk owned changes (skill or prompt text, pi-dream prompts), reverts on failure | is notified, may veto or revert | reverts stay rare |
| C | applies anything a policy note allows | audits now and then | end state |

The outcome log is the evidence for each step: built, accepted unedited, edited, reverted.

### What the operator-free end needs

- A success signal that does not come from the user: did the friction behind a done idea come back
  in later sessions? Recurring friction and reverts are the two signals the loop can measure alone.
- A written carve-out in the standing rules. Rule 0 (plan first), Rule 1 (the user does git) and
  Rule 9 (never publish) block stages B and C as written. For example: "the builder may commit to
  `dream/*` branches of pi-dream and my skills repo; it never pushes or posts". Publishing anything
  needs its own explicit rule.
- Upstream ideas (20 of 25 on 2026-12-09) never close without a human or a posting permission;
  local workarounds are the only autonomous path for them.

## First milestone

1. Ownership fix in `src/tooling.ts` (done).
2. Layer 1: outcome log, `context/outcomes.md`, pick list for reasons, backfill (done).
3. Builder stage A on owned targets; the first idea it builds is the builder idea itself.

## Next steps

In order; each is small unless marked.

1. Done 2026-12-11, in a sandbox dream over real sessions: an edit before approval logs
   `edits: ["body reworded"]`, and candidates over `maxCandidatesPerDream` log one filing drop
   each. That run found the over-the-limit drop logging `kind: unknown`; it now reads the file
   first and logs the candidate's kind and action.
2. Builder stage A: done. `/dream-build` builds an idea in a worktree or a copy; see "Status" in
   [builder-design.md](builder-design.md).
3. First builds on this machine: both built on 2026-12-11 and closed as done
   (`rule1-no-stash-red-green-copies`, then `work-report-verify-source-claims`), each with check
   `none`. Still open: `git-root-protection` in `builder.extensions`, and a `builder.checks` entry
   for dotfiles (`node --test tag-pi/pi/agent/extensions/tests/`), so the next build runs a check.

4. Tidy: done on the real memory on 2026-12-12: 5 proposals, all approved unedited; of 8 open
   pi-lens ideas it merged 1 pair, and the rest ask for different changes. See the Status in
   [tidy-design.md](tidy-design.md). A second tidy on 2026-12-15 filed 4, all approved.
5. Private memory: moved on the real memory on 2026-12-18; see the Status in
   [private-memory-design.md](private-memory-design.md). Next, small: make `moveOutcomes` also move
   the review event of a proposal that revised or closed a moved idea. That event carries the
   proposal's slug, not the idea's; recording the idea file in idea-revise and idea-close review
   events would let the move match it.

Watch, no action yet:

- An `already-settled` choice on `dream_idea_done`, once a done summary really means "already
  fixed".
- "Belongs to a project" rejections in the next reviews (see layer 2).
- Done summaries name commits; a hash from an unmerged branch goes stale after a rebase
  (`d3c499c` in the tooling inventory idea). Harmless so far. The same happened to the commit
  table in builder-design.md when history was rewritten on 2026-12-15; it now names the commits
  on master.
- Private content in the shared memory once `privatePaths` is set. If dreams keep filing notes or
  ideas that name internal work there (from sessions in `~` or in public checkouts, which paths
  cannot see), add a tidy proposal "move to private": the worker gets `privatePaths` and the
  private project keys as context and proposes moves by content, filing checks the paths, and
  review applies them with `moveToPrivate`. The 2026-12-18 move suggests the content test is the
  useful one: the planner kept the three internal-tool ideas shared, their text did not.

## Risks

- Optimizing for approval: a worker that sees acceptance rates may propose only safe, generic
  notes. Keep the summary about reasons, never a rate to beat.
- Too little data: layers 2 and 3 and stage B need volume; layer 1 collects it (140 events on
  2026-12-10, 70 of them backfilled). Five ideas were built by a session with the user approving
  each plan; none yet without one, so nobody knows if ideas are good enough to build unsupervised.
- A feedback loop on its own prompt: every change still passes review until stage C, and changes
  to pi-dream stay in versioned code.
- Evidence format: dream notes and dream ideas cite review events, so filing must validate a second
  kind of citation.

## Open questions

- Which idea does the idle trigger pick when nobody is asked: the oldest, or the one with the most
  `seen` lines?
- How long after a done idea does the loop wait before it decides whether the friction stopped?
