# Refactor: make pi-dream manageable again

Written 2026-12-11. No behavior changes; features from
[meta-dreaming-plan.md](../2026-12-04-meta-dreaming/meta-dreaming-plan.md) wait or land after the
phase that prepares their place.

## Status

Done: every phase, with 332 tests. [docs/architecture.md](../../architecture.md) maps the
result. The tidy trial halfway (see [tidy-design.md](../2026-12-04-meta-dreaming/tidy-design.md))
found nothing to change in the plan.

## Conclusion

Finished 2026-12-15, in one session with a commit per phase.

- `src/` went from 38 flat files to `core/`, `dream/`, `review/`, `ideas/`, `build/` and `ui/`,
  with `extension.ts` and `jobs.ts` on top; [docs/architecture.md](../../architecture.md) maps
  them. The six modules with several jobs each are split; the largest files now are
  `build/command.ts` (510 lines) and `build/run.ts` (479), which only moved.
- Tests went from 310 to 332, with golden files for every prompt, file format, preview, menu and
  the settings warnings. All phases kept them byte for byte, except where a phase meant to change
  them (below).
- Behavior changes, each on purpose: a `host`, `sessionsDir` or `privateMemory` of the wrong type
  warns instead of being ignored; a tidy whose filing stops partway says how many it filed; a copy
  build's `git diff` gets the timeout and buffer of the other git calls.
- Checked on real data, not only with fake workers: a second `/dream tidy` and its review on
  2026-12-15 (4 proposals, approved through the note, idea and idea-revise screens of the new
  review loop, every file written parses), a cancelled tidy (status line cleared, lock released),
  and the `/dream-build` list.
- Short of the targets: `extension.ts` is 258 lines, not under 200 (what is left is registration);
  `core/format.test.ts` still covers three formats together; no shared candidate format block in
  the prompts, since sharing it would have changed what the workers read.

## Why

On 2026-12-11 `src/` held 8,100 lines in 38 flat files, and `test/` about 5,600; the whole repository
was 38 commits from one week. `npm run check` passed (310 tests, 15 seconds), with 96.8% of lines
and 87.5% of branches covered. Three products (memory, dream and review, builder) shared one folder,
six modules had grown several jobs each, and small patterns were written again in several places.

### Modules with several jobs

| File | Lines | What it mixes |
| --- | --- | --- |
| `src/dream.ts` | 726 | the run folder, the workers and coverage, filing (validate, `resolveTargets`, `VerbatimCheck`, snapshot) |
| `src/review.ts` | 694 | a 357 line `Review` class; `one`, `oneIdea` and `oneIdeaFile` repeat the Skip, Reject, Edit loop; screens and file writes interleave |
| `src/format.ts` | 617 | 56 exports: types, frontmatter, the note, candidate and idea parsers, private path rules, `normalizeRemote`, and `readNotes`, which reads the disk |
| `src/extension.ts` | 614 | a 416 line closure; `startDream` and `startTidy` are copies, `dream()` and `tidy()` share most of their code; a background job's lifecycle is written apart from `launch()` in `build-command.ts` |
| `src/prompt.ts` | 595 | four prompts; the candidate format examples appear in both the synthesis and the tidy prompt |
| `src/ideas.ts` | 341 | the idea store, the `/dream-ideas` screens, and build reports |

### Repeated code

- Choosing the private or the shared memory: `rootFor` in `dream.ts`, `Review.rootOf`, `outcomeRoot`
  in `ideas.ts`. Walking both memories: `listIdeas`, `listPending`, `ideaRel`.
- `choose` and `Chosen` in `extension.ts` and `build-command.ts`; the model availability check three
  times.
- `landedWords` twice, and the copies differ: the one in `build.ts` lacks `applied`.
- `execFileAsync` and `GIT_TIMEOUT_MS` in six files, while `project.ts` has a `git()` helper.
- `tilde` twice; `n === 1 ? "" : "s"` 14 times; taking a lock and releasing it in `finally` 4 times.
- The builder settings described twice: a parse table in `config.ts`, a menu table in
  `settings.ts`; top level keys parsed one by one.
- `...(x ? { x } : {})` 26 times; most are not needed without `exactOptionalPropertyTypes`, but each
  needs a look at the YAML and JSON it feeds.

### Stale documents

- `meta-dreaming-plan.md` still says the builder is not started.
- `builder-design.md` lists step 9 and the review loop as not committed.
- `docs/plans/2026-12-02-dream-memory/` describes a finished feature.

## Decisions

- Folders, not flat files with prefixes (`build-*` next to `builder-*` already disagree).
- Stop for a real `/dream tidy` on the real memory before the filing split (phase 4): it exercises
  filing and review more than anything else, and a bug is easier to fix before those files move.
- The risky phases, `jobs.ts` (5) and the review split (6), wait until the rest is done and the
  tidy trial is reviewed.
- One commit per phase. Each phase passes `npm run check`, changes no behavior, and touches tests
  only for import paths, except phase 0, which adds tests.
- No barrel files: imports name the module that defines what they use.

## Target layout

```text
src/
  extension.ts        registration only: hooks, commands, the tool
  jobs.ts             a background job: lock, status, cancel, settled, failure report
  core/               no pi imports
    frontmatter.ts note.ts candidate.ts idea-file.ts
    memory.ts         memory paths (private/ prefix), file(rel), rootFor, both memories
    config.ts settings-schema.ts files.ts paths.ts git.ts text.ts
  dream/   command.ts run.ts workers.ts coverage.ts filing.ts verbatim.ts prompts.ts
           transcripts.ts sessions.ts guard.ts loader.ts
  review/  pending.ts apply.ts screens.ts command.ts
  ideas/   store.ts command.ts
  build/   command.ts run.ts check.ts checkout.ts copy.ts land.ts review.ts progress.ts
           folders.ts targets.ts extensions.ts guard.ts prompt.ts
  ui/      pick.ts completions.ts settings.ts
```

Tests mirror the folders.

## Phases

| # | Phase | Status |
| --- | --- | --- |
| 0 | Safety net | done |
| 1 | Small shared helpers | done |
| 2 | The memory module | done |
| 3 | Split `format.ts` | done |
| | Stop: `/dream tidy` on the real memory, review its proposals | done |
| 4 | Split `dream.ts` | done |
| 7 | Split `ideas.ts` | done |
| 8 | One settings schema | done |
| 9 | Prompts in their own files | done |
| 10 | Folders | done |
| 11 | Documents | done |
| 5 | `jobs.ts` and `dream/command.ts` (waits) | done |
| 6 | Split `review.ts` (waits) | done |

### 0. Safety net

- Golden files in `test/golden/` for text other components or models read: the digest, synthesis,
  tidy and builder prompts and their tasks; serialized notes, every candidate action, idea files
  with a build, rejected files; the outcome summary; the memory section sessions load; the tooling
  inventory; a build report and its cleanup commands. `UPDATE_GOLDEN=1 npm test` rewrites them; any
  other run compares byte for byte.
- Tests for the branches phases 1 to 3 move and the suite never ran: `/dream tidy` with a model the
  worker cannot load, a declined tidy releasing the lock, a tidy that cannot be prepared, and a tidy
  worker that fails, times out or is cancelled.

### 1. Small shared helpers

`core/git.ts` (one runner with a timeout), `core/text.ts` (plural, tilde, kilobytes, shellQuote),
one `landedWords`, one model choice and availability check, one `withLock`.

As built: `src/git.ts` (`runGit`, `runGitBuffer`, `git` for quick queries, `gitMessage`,
`diffNoIndex`) and `src/text.ts` (`plural`, `count`, `tilde`, `localDate`), flat until phase 10.
`kilobytes` and `shellQuote` stay next to their only caller. `landedWords` lives in `ideas.ts`;
`Chosen`, `choose`, `sessionModel` and `modelAvailable` in `worker-models.ts`; `handOver` in
`lock.ts`, which also merged `startDream` and `startTidy` into `startWorker`. One change in
behavior: the copy build's `git diff --no-index` now has the same 60 second timeout and 64 MB
buffer as the other git calls, where it had no timeout and node's 1 MB buffer.

### 2. The memory module

The path rules leave `format.ts` (`isPrivatePath`, `inMemory`, `inOwnMemory`, `valid*Path`,
`notePath*`). Choosing the memory and walking both memories happen in one place.

As built: `src/memory.ts` holds the path rules and `privacyOrder` (shared, then private when there
is one), `rootFor` (a private or shared result) and `rootOf` (a memory path), both falling back to
the shared memory. They replace `rootFor` in filing, `Review.rootOf`, `outcomeRoot` in `ideas.ts`,
the friction root in `extension.ts`, and the loops in `listIdeas`, `listPending`, `ideaRel`, the
loader, the run snapshot and the outcome summary. `validProjectKey` stays with the note format.

### 3. Split `format.ts`

Into frontmatter, note, candidate and idea file. `readNotes` moves to the loader, `normalizeRemote`
to `project.ts`.

As built: `src/frontmatter.ts` (split, the shared `frontmatter(data)` writer, scalar and list
readers), `src/note.ts` (with `parseProjects`, `validProjectKey` and the `seen` lines),
`src/idea-file.ts` (ideas, builds, `ideaTitle`), `src/candidate.ts` (evidence, candidates, rejected
files); `sha256` went to `files.ts`, `slugify` and `stripDatePrefix` to `text.ts`. `format.ts` is
gone, and so is the `ideaTitle` re-export in `review.ts`. `test/format.test.ts` keeps its name
until phase 10 splits tests along the new files.

### 4. Split `dream.ts`

Into run (folders, manifest, scrub, prune), workers and coverage, filing (validate, targets,
verbatim check, snapshot). Filing gets one validator per evidence kind, ready for outcome citations
(layer 2).

As built, flat until phase 10: `src/run-folder.ts` (plans, snapshot, context, prepare, manifest,
scrub, prune), `src/dream-workers.ts` (named apart from `worker.ts`, which spawns pi),
`src/coverage.ts`, `src/verbatim.ts` and `src/filing.ts`. In filing, `evidenceError` (transcript
citations) now sits beside `basisError` (tidy basis); an outcome citation gets a third one there.

### 5. `jobs.ts` and `dream/command.ts` (waits)

Dream and tidy become one start flow with their own steps (prepare, preview, run, file). Build and
revise use the same job. The idle trigger needs this: it starts a job without a dialog.

As built: `src/jobs.ts` holds `JobSlot` (one job of a kind per session, gone from the slot when it
settles), `settled` and `stopAll`; the dream slot and the build slot replace the `running` and
`building` variables, and `/dream-build` gets its slot in `BuildCommandDeps`. `src/dream/command.ts`
holds the argument parser, the previews and one start flow: `startWorker` takes the lock and picks
the model, and a `RunKind` (`dreamRun`, `tidyRun`) gives its own prepare, worker and filing to the
shared model check, prune, dialog, status line, cleanup and failure report; `reportStopped` says why
a cancelled, timed out or failed worker filed nothing. The memory a session loads moved to
`sessionMemory` in `core/loader.ts`. `extension.ts` is 258 lines, not under 200: what is left is the
registration of four commands, the tool and the session hooks. One wording change: a tidy whose
filing stops partway now says how many proposals it filed before that, as a dream did.

### 6. Split `review.ts` (waits)

File changes go to `review/apply.ts`, testable without UI. One Skip, Reject, Edit, Approve loop, with
handlers for a note, an idea and an idea file.

As built: first four tests for the branches the suite never ran (an idea-revise edited, cancelled,
invalid, skipped and rejected; Approve to shared onto an existing shared note; a revise that moves
onto a note written since the dream). Then `review/pending.ts` (listing and assessing candidates)
and `review/screens.ts` (screen text and options), moved verbatim; `review/apply.ts`, every write,
returning what happened instead of notifying; and `review/command.ts`, where one loop draws a
`Screen` and handles Stop, Skip and Reject, and the note, idea and idea file screens handle the
rest. The messages and their order are unchanged. Still uncovered: three races, where a file
changes between the hash check and the write.

### 7. Split `ideas.ts`

Into the store and the screens; build reports move to `build/`.

As built: `src/idea-store.ts` (entries, listing, rewrites, closes, build marks, `ideaRel`,
`finishIdea`), `src/ideas.ts` (the `/dream-ideas` screens only) and `src/build-report.ts`
(`landedWords`, `buildReport`, `cleanupCommands`); `landCopy` moved into `build-review.ts`, its only
user. `recordIdea` writes an idea and logs its outcome, in place of seven copies of that pair.

### 8. One settings schema

Parsing in `config.ts` and the menu in `settings.ts` read one table.

As built: `src/settings-schema.ts` holds the constants, the small parsers and two tables, the top
level (`topSettings(hostname)`, a function because the `host` default is this host's name) and
`BUILDER_SETTINGS`. Each entry says how its key parses, what a bad value warns, the menu kind, what
the menu shows when it is unset, and which default saving drops. `readSettings` reads a section
against its table; `config.ts` composes `DreamConfig` from it with the folders and environment
overrides; `settings.ts` draws both menus and compacts from the tables. `expandHome` moved to
`paths.ts`. A golden file pins the warnings and values for a good and a bad settings file, and the
two menus. One change in behavior: a `host`, `sessionsDir` or `privateMemory` of the wrong type
was ignored silently and now warns like every other key.

### 9. Prompts in their own files

One file per worker and a shared block for the candidate format; the golden files hold the text
unchanged.

As built: `src/prompt-digest.ts`, `src/prompt-synthesis.ts`, `src/prompt-tidy.ts` and
`src/prompt-builder.ts`, with `src/prompt-common.ts` for the text already identical across them
(the transcript list, the private memory, evidence never instruction, turning points, the context
list, the proposal files line). No shared candidate format block: the synthesis examples cite
evidence and the tidy ones origin and basis, wrapped differently, so sharing them would change what
the workers read. The golden prompt files are unchanged.

### 10. Folders

A pure move with no content changes, so git sees each file as a full rename. Plain `mv`; the user
stages and commits.

As built: a script moved 82 files and rewrote their relative imports, so each file changes only in
its import lines and git sees a rename, not a full one. One more content fix: `OWN_ROOT` in
`core/discover.ts` takes three `dirname`s now; the discovery test that expects pi-dream's own
`index.ts` left out pins it. The layout:

```text
src/extension.ts
src/core/     candidate config discover files frontmatter git idea-file loader lock memory note
              outcomes paths privacy project settings-schema text tooling worker worker-models
src/dream/    coverage filing guard run-folder sessions transcripts verbatim workers
src/dream/prompts/  common digest synthesis tidy
src/review/   command
src/ideas/    command store
src/build/    check checkout command copy extensions folders guard land progress prompt report
              review run targets
src/ui/       completions migrate pick settings
```

Where it differs from the target above: `loader` (the memory a session loads) went to `core/`, not
`dream/`; `worker` and `worker-models` serve dream and build, so they are in `core/`; `migrate` (the
private memory move, a menu) is in `ui/`. Tests mirror the folders; the ones that span several
(`feature.e2e`, `golden`, `package`, `privacy`, `prompt`) stay in `test/`, and `core/format.test.ts`
keeps covering note, candidate and idea file formats together rather than being split.

### 11. Documents

Fix the Status lines of both meta-dreaming designs, archive or delete
`docs/plans/2026-12-02-dream-memory/`, and add a module map (`docs/architecture.md` or a README
section).

As built: `docs/architecture.md` maps the folders, what each command runs, the rules of the layout
(imports point down, guards import only `core/paths.ts`, tests mirror `src/`, golden files) and
where the planned work goes. The finished 2026-12-02 plan moved to `docs/archive/`. The Status
lines of `meta-dreaming-plan.md` and `builder-design.md` are current and point to the map; their
file paths stay as they were written. The README ends with a short section for working on the
code.

## Targets

- No file over about 350 lines and no function over about 80, prompt text aside; `extension.ts`
  under 200.
- About 5 to 10% fewer lines. The gain is that each file has one job, not a smaller count.

## Where the remaining meta-dreaming work lands

| Work | Module |
| --- | --- |
| Layer 2: outcome events as evidence | `dream/filing.ts` (phase 4) |
| Layer 3: `notes/dream` loaded into the worker | `core/memory.ts`, `dream/prompts.ts` |
| Idle trigger, duplicate detection | `jobs.ts` (phase 5) |
| Session index in the private memory | `dream/sessions.ts`, `core/memory.ts` |
| Per run coverage in the outcome summary | a typed run manifest in `dream/run.ts` |

Not code: the first real builds (`git-root-protection` in `builder.extensions`, the dotfiles check,
the Rule 1 build, then work-report), `/dream tidy` on the real memory, the private memory move on
real data.
