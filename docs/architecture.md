# How pi-dream's code is laid out

pi-dream is one pi extension. `index.ts` loads `src/extension.ts`, which registers the commands,
the `dream_idea_done` tool and the session hooks, and hands each command to the folder that does
the work. This file maps those folders; [README.md](../README.md) says what the commands do.

## What each command runs

- Session start: `core/loader.ts` reads the notes of both memories and renders the section every
  prompt gets; `before_agent_start` adds it.
- `/dream` and `/dream tidy`: `dream/command.ts` takes the dream lock, picks the model and prepares a
  run folder (`dream/run-folder.ts`). After the dialog, `dream/workers.ts` runs the digest and
  synthesis workers, or the tidy worker, each behind `dream/guard.ts`. `dream/filing.ts` checks what
  they wrote and files it in `candidates/<host>/`.
- `/dream-review`: `review/command.ts` walks the pending candidates (`review/pending.ts`), shows each
  (`review/screens.ts`) and writes the decision (`review/apply.ts`).
- `/dream-ideas`: `ideas/command.ts` lists the approved ideas from `ideas/store.ts`.
- `/dream-build`: `build/command.ts` resolves an idea to its file (`build/targets.ts`), makes a
  worktree or a copy (`build/checkout.ts`, `build/copy.ts`) and runs the builder behind
  `build/guard.ts` with its check (`build/run.ts`, `build/check.ts`). `build/review.ts` lands,
  revises or discards the result.
- `/dream config`: `ui/settings.ts` edits `settings.json` from the tables in
  `core/settings-schema.ts`, and `ui/migrate.ts` moves private content to the private memory.

A dream and a build run in the background; `jobs.ts` keeps one of each per session, so `cancel`,
session shutdown and the tests' `settled()` can reach them.

## Folders

`core/` holds what every command shares: formats, memory paths, configuration, git and processes.
It imports nothing from the other folders.

| Module | What it holds |
| --- | --- |
| `candidate.ts`, `note.ts`, `idea-file.ts` | the three file formats: parse, serialize, and the rejected form of a candidate |
| `frontmatter.ts` | the `---` block: split, write, scalar and list readers |
| `memory.ts` | the shared and the private memory: `private/` paths, which root a path or result goes to, the path rules |
| `loader.ts` | the notes a session loads, and the prompt section they become |
| `outcomes.ts` | the outcome log: append events, and the summary a worker reads |
| `config.ts`, `settings-schema.ts` | the folders, the environment, and every setting: how it parses, warns, shows in the menu and saves |
| `privacy.ts`, `project.ts` | whether a session is private, and its project key |
| `tooling.ts`, `discover.ts` | the user's skills, templates and extensions, with who owns each |
| `worker.ts`, `worker-models.ts` | running a `pi` child process, and the models it can load |
| `git.ts`, `lock.ts`, `files.ts`, `paths.ts`, `text.ts` | git commands, the locks across pi processes, atomic and unique writes, path checks, small text helpers |

`dream/` is everything a dream or a tidy does between the dialog and the filed candidates.

| Module | What it holds |
| --- | --- |
| `command.ts` | the `/dream` arguments, the previews, one start flow for a dream and a tidy |
| `sessions.ts`, `transcripts.ts` | which sessions are new, and their redacted transcripts |
| `run-folder.ts` | the run folder: transcripts, the memory snapshot, context files, prompts, manifest, scrub, prune |
| `prompts/` | the digest, synthesis and tidy prompts, and the text they share |
| `workers.ts`, `guard.ts` | the worker processes, and the guard that keeps each in its run folder |
| `coverage.ts` | how much of each transcript the workers read |
| `filing.ts`, `verbatim.ts` | checking a proposal against its evidence and the snapshot, and the copied-text check |

`review/` is `/dream-review`. `pending.ts` lists and assesses candidates, `screens.ts` draws them,
`apply.ts` does every write without UI, and `command.ts` runs one loop whose screens for a note, an
idea and an idea file handle Approve and Edit.

`ideas/` is the approved ideas. `store.ts` reads and rewrites idea files and logs their outcomes
together; `command.ts` is the `/dream-ideas` screen.

`build/` is `/dream-build`, from the idea to a change in the user's checkout.

| Module | What it holds |
| --- | --- |
| `command.ts`, `progress.ts` | the list, the dialog, starting a build or another round, and its progress widget |
| `targets.ts` | the file an idea changes, found through the tooling inventory |
| `checkout.ts`, `copy.ts` | a worktree for a target in git, a copy with Apply and Restore for any other |
| `run.ts`, `check.ts`, `prompt.ts`, `guard.ts` | the builder rounds, the check after each, the builder prompt, its guard |
| `extensions.ts` | the builder's extensions, installed into pi-dream's own cache |
| `review.ts`, `land.ts`, `report.ts`, `folders.ts` | the review of a build, landing a worktree with a three-way merge, its report, pruning build folders |

`ui/` holds the pi screens that belong to no one flow: the fuzzy picker and argument completions,
which several commands use, and `/dream config` with the private memory move it offers.

## Rules of the layout

- Imports point down: `core/` imports from no other folder; `ui/` only from `core/`; `ideas/` from
  `core/` and `ui/`; `review/` from `core/` and `ideas/`; `dream/` and `build/` from `core/`,
  `jobs.ts` and, for `build/`, `ideas/` and `ui/`. Only `extension.ts` sees them all.
- Each guard is loaded by pi on its own with `-e`, so it imports nothing but node and
  `core/paths.ts`.
- `test/` mirrors `src/`. Tests that span folders (`feature.e2e`, `golden`, `package`, `privacy`,
  `prompt`) sit at its top.
- `test/golden/` holds, byte for byte, the text a model or another component reads: prompts, file
  formats, previews, menus, the settings warnings. `UPDATE_GOLDEN=1 npm test` rewrites them; their
  diff in a commit should be the intended change and nothing else.

## Where planned work goes

| Work | Module |
| --- | --- |
| Outcome events as evidence (layer 2) | a validator next to `evidenceError` and `basisError` in `dream/filing.ts` |
| `notes/dream`, loaded into the worker (layer 3) | `core/memory.ts`, `core/loader.ts`, `dream/prompts/` |
| The idle trigger, duplicate detection | a job in `jobs.ts`, started without a dialog |
| The session index in the private memory | `dream/sessions.ts`, `core/memory.ts` |
