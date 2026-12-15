# @felixoid/pi-dream

A [pi](https://pi.dev) extension that turns your past sessions into lessons pi loads in every new
session. On demand, each host "dreams" over its own sessions and proposes lessons as small Markdown
candidates. You review every candidate; approved ones become notes. Sessions never leave the host;
only the notes and candidates can sync between hosts.

## Install

```sh
pi install npm:@felixoid/pi-dream
```

## Commands

- `/dream [--model provider/model] [--thinking level] [--keep-digests]`: dream over the sessions
  not dreamed yet. `--keep-digests` keeps the per-session digests in the run folder, to see what
  the workers found; transcripts are deleted either way.
  It shows the sessions, the model, the thinking level and the run folder, asks to confirm, and
  runs isolated `pi` workers in the background: digest workers read the transcripts in batches,
  all the way through, and write one digest per session; then one synthesis worker reads the
  digests, your notes and your `AGENTS.md` and proposes candidates. Valid candidates land in
  `candidates/<host>/`. The result says how much of the transcripts the workers read; a session
  without a digest stays new for the next dream. A session changed in the last `minIdleMinutes`
  is probably still in use, so it waits until it is idle instead of being dreamed again each time
  it grows.
  The model is the flag, else `model` in the settings, else the session's model; the thinking level
  is the flag, else `thinking` in the settings, else pi's default. Arguments, including your models,
  are suggested as you type; an argument `/dream` does not know is refused, and nothing starts.
- `/dream tidy [--model provider/model] [--thinking level]`: revisit the memory itself, without
  sessions. One worker reads every note, every idea, `rejected/` and the outcomes, and proposes
  merges, splits, retirements and notes moved to another kind, and for open ideas merges, splits,
  rewrites and closings. Each proposal names the files it rests on and goes to `/dream-review`; no
  session counts as dreamed.
- `/dream cancel`: stop a running dream or tidy. Nothing is filed and the sessions stay new.
- `/dream config` (or `/dream settings`): change the settings below in a menu; each value picker starts with "Reset to
  default", and nothing is written until you choose Save. The menu and the model and extension
  lists filter as you type and page with PgUp and PgDn.
- `/dream-review`: walk every pending candidate from every host, oldest first: approve, edit,
  reject (pick a reason: too niche, belongs to a project, outdated, duplicate, wrong, or type your
  own) or skip.
- `/dream-ideas`: act on approved tooling ideas: put a work prompt in the editor, mark an idea
  done, or drop it with a reason. A built idea opens its build's review (see below).
- `/dream-build [<slug>] [--in <dir>] [--base <ref>] [--model provider/model] [--thinking level]`:
  build an open idea for your own tooling in its own checkout (see below). Without a slug it lists
  the running build, the built ideas waiting for your review, the ideas it can build, the other
  open ideas with what to do instead (a draft for the maintainers of a package you do not own, or
  why it cannot be built), and the closed builds still on disk; type to filter. Picking an idea it
  does not build opens the same dialog as `/dream-ideas`. With the slug of a built idea it opens
  its review.
- `/dream-build cancel`: stop a running build; the idea stays open with the reason.
- `/dream-build update`: update the extensions the builder installed into its own cache.

## Tooling ideas

Besides notes, a dream can propose an idea: a change to a skill, a prompt template, an extension or
a rule in your `AGENTS.md` that would remove friction seen in the sessions. The worker gets a list
of your skills, templates and extensions (from pi's registered commands and tools), with who owns
each: yours, a project's, or a package's. A package loaded from a local path is yours. So is an npm
package whose git checkout sits next to one of those, with a remote under the same owner; its ideas
point at that checkout instead of going upstream.

An approved idea goes to `ideas/` and is never loaded into sessions; it is for you, not the
assistant. `/dream-ideas` lists the open ones; type to filter them. "Work on it" puts a prompt in
the editor that asks the session to plan the change and wait for your approval; for a package's resource, it asks for a
drafted issue or PR instead, and posts nothing. pi-dream itself never edits your tooling. When the
change is made, the session closes the idea with the `dream_idea_done` tool (the idea file and one
line on what changed); for a drafted issue or PR, it does so once you have posted it. Later
dreams see `ideas/`, so they do not propose an idea twice, and can tell when a done idea's friction
keeps showing up.

## Building an idea

`/dream-build` finds the file an open idea changes, through your skills, templates and
extensions, and shows what it will do before it starts. A file in a git repository gets a new
worktree on a branch `dream/<slug>` from HEAD (or `--base`); `--in <dir>` uses a checkout you
prepared instead. A folder outside git whose files are symlinks into a repository, as dotfile
managers link them one by one, builds in that repository. Any other file gets a copy in the build
folder: the skill's folder, the extension's file or package, or the `AGENTS.md` file.

The builder is a `pi` worker that runs in the background in that checkout. It never gets your
`AGENTS.md`: it gets the idea, the repository's own `AGENTS.md` or `CLAUDE.md`, the files in
`builder.contextFiles` and other open ideas for the same target. It loads `workerExtensions` and
`builder.extensions` and gets every tool they register. A guard keeps edit and write inside the
checkout, and in bash allows read-only git unless `builder.git` is `full`, and no `gh` unless
`builder.gh` is true. The git rule reads the command's words, so it is best effort; the real fence
for bash is a protection extension of your own in `builder.extensions`, or `builder.bash: false`.

After the worker, pi-dream runs the check (`builder.checks`, else the checkout's npm `check` or
`test` script) and records its result, not the worker's claim. A failing check gives the worker
its output for one more round. With `builder.finish: commit`, a change whose check did not fail is
committed on the build branch with the builder's commit message, or applied to the live files for
a copy; with `leave` it waits for you. The idea becomes `built`. A worker that fails, times out,
is cancelled or changes nothing leaves the idea open with the reason.

While it runs, a widget above the editor shows the phase, the time and the builder's last tool
calls. When it ends and the session is idle, the build's review opens; otherwise the notice says
`/dream-build <slug>`. The review shows the builder's summary and offers:

- Show the diff.
- Land it in your checkout: a worktree build is merged into your own checkout as uncommitted edits,
  one three-way merge per file against the build's base, so newer commits and your uncommitted work
  stay. You review it with `git diff` and commit it yourself. On a conflict nothing is written,
  unless you choose to land with conflict markers, as `git merge` would. A copy build offers Apply
  and Restore instead.
- Ask for changes: you write what to change, and the builder runs another round in the same
  checkout, followed by the check.
- Mark as done, or Discard with a reason; Discard then offers to remove the checkout, its branch
  and the build folder. A done build stays in `/dream-build` while its folder lasts, with the same
  clean up.

The dialog before a build shows the first line of the idea's Change and what the build will use;
Show the idea opens the whole idea and its related ideas. It notes when your checkout has
uncommitted edits to the target, which the build does not see.

pi-dream never pushes or posts; the builder does only what `builder.git` and `builder.gh` allow. A
package in `builder.extensions` that pi has not installed goes into a cache in the dream dir, so
pi's own settings never change; the dialog says when the cache has updates.

## Tidying the memory

A dream revisits a note only when a lesson from its new sessions matches it, so duplicates and
outdated notes pile up, and so do overlapping ideas. `/dream tidy` looks at the memory as a whole.
Its proposals say `origin: tidy` and list their `basis`: the notes, ideas and rejected proposals
they rest on, which filing checks against the run's copy of the memory.

- Notes: `merge`, `retire` and `revise` as a dream proposes them. A revise may change the note's
  kind; it is then written at the new kind's path and the old note is retired. A split is a revise
  that keeps one part plus a new note for the other.
- Ideas: `idea-revise` rewrites an open idea and can absorb other open ideas, which close as
  dropped, "merged into" it; `idea-close` closes an open idea as done or dropped with the reason.
  A split is an idea-revise plus a new idea. Built, done and dropped ideas are left alone.

Review shows the basis instead of transcript evidence, a diff of a revised idea and the ideas it
absorbs. A tidy takes the dream lock, so it never runs together with a dream.

## Private memory

The shared memory usually syncs. Lessons from private work should not: set `privatePaths` to the
folders where that work happens, and `publicPaths` to public checkouts inside them. A session is
private when its start folder (`cwd`) is inside a private path, unless a more specific public path
holds it. Its lessons go to the private memory, `privateMemory` or `PI_DREAM_PRIVATE_MEMORY`
(default `<dream dir>/private-memory`), which pi-dream refuses to place inside the shared one.
It cannot tell whether some other folder syncs, so keep it on local disk.

- Filing: a candidate citing a private session, or naming a private file, is filed in the private
  memory with its evidence. Every path into it starts with `private/`, as in
  `private/notes/project/ci.md`.
- Review marks a private candidate. For a general note or idea, Approve to shared comes first: the
  lesson syncs, its evidence stays private. For a project note, Approve, which keeps it private,
  comes first. Before a private candidate rewrites a shared note, review asks.
- Sessions, dreams, tidy, `/dream-ideas`, `/dream-build` and `dream_idea_done` read both memories.
- `/dream config` has a one-time move for content already in the shared memory: candidates and
  rejected files citing private sessions and project notes from private sessions only move after
  one confirm; other files citing private sessions are chosen in one editable list, kept shared by
  default. Outcome events about moved files move with them. Old copies stay in a sync service's
  versions and trash; purge them there.
- What a path cannot see: a session started in `~` that dealt with private work, or a session in a
  public checkout that touched internal systems.

## Outcomes

Review, filing and `/dream-ideas` append one line per decision to `outcomes/<host>.jsonl`: approved
(and what you changed first), rejected with the reason, skipped, dropped at filing, done or dropped
ideas (with `by`: `user` from `/dream-ideas`, `agent` from `dream_idea_done`), builds (built,
failed, revised, applied, restored, discarded), and the friction
groups the worker chose not to turn into ideas. Each dream gets a short summary of the last 200
events, so it can learn what you reject and why. The summary shows reasons,
not an acceptance rate.

## What pi loads

At session start, the extension adds one `dream_memory` section to the system prompt:

- every active note in `notes/core/`, in full;
- every active note in `notes/project/` whose `project:` names the current project, in full while it fits the budget (16 KB), then as an
  index of paths;
- an index of `notes/situational/` notes (path and `when` line) that pi opens when one applies.

The project of a folder is its normalized git remote (`github.com/owner/repo`), else
`git/<root commit>`, else, outside Git, the top dot folder in `$HOME` (`~/.pi/agent` is `home/.pi`).
A project note's `project:` holds one key or a list, for repositories that share code or CI.

## Where things live

| What | Env | Default |
| -- | -- | -- |
| Dream dir: settings, state, runs, builds, the builder's extension cache | `PI_DREAM_DIR` | `<pi agent dir>/dreams` (`~/.pi/agent/dreams`) |
| Memory: notes, candidates, rejected | `PI_DREAM_MEMORY` | `<dream dir>/memory` |
| Sessions to dream over | `PI_CODING_AGENT_SESSION_DIR` | `<pi agent dir>/sessions` |

```text
<memory>/
  notes/core/<slug>.md
  notes/situational/<slug>.md
  notes/project/<slug>.md
  candidates/<host>/<date>-<slug>.md
  rejected/<date>-<slug>.md
  ideas/<slug>.md
  outcomes/<host>.jsonl
```

## Sharing between hosts

Point only the memory at a synced folder, for example Nextcloud:

```sh
export PI_DREAM_MEMORY=~/Nextcloud/pi-memory
```

or make `<dream dir>/memory` a symlink to it.

**Never put the dream dir itself in a synced folder.** Its `runs/` hold redacted transcripts of your
sessions while a dream runs, and `state.json` lists your session files. pi-dream refuses a run
folder inside the memory root, but it cannot tell whether some other folder syncs.

Each host writes only its own `candidates/<host>/` and `outcomes/<host>.jsonl`; review writes
`notes/` and `rejected/`. The one
exception is `support`: it only adds `seen` lines, so a dream applies it to the note directly, without
review, when the note is still exactly what the worker read; otherwise it becomes a candidate. A note
keeps its 10 newest `seen` lines.

## Settings

`<dream dir>/settings.json`, all keys optional. Up to v0.1.1 it was `config.json`; pi-dream renames
an old one at session start and says so, and ignores it when `settings.json` exists too.

| Key | Default | Meaning |
| -- | -- | -- |
| `model` | the session's model | the worker's model, as `provider/model` |
| `thinking` | pi's default | the worker's thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` |
| `workerExtensions` | none | extensions the worker loads, for a provider that an extension registers |
| `host` | short hostname | name of this host in candidate folders and `seen` lines |
| `sessionsDir` | see above | sessions to dream over, when pi uses a custom `sessionDir` |
| `budgetBytes` | 16384 | size of the loaded memory before project notes become an index |
| `toolResultCap` | 2048 | bytes kept of each tool call and result in a transcript |
| `maxSessionsPerDream` | 20 | sessions one dream reads, newest first |
| `minIdleMinutes` | 120 | a session changed more recently waits until it is idle |
| `maxDreamBytes` | 1572864 | transcript bytes one dream reads; the newest session always fits |
| `digestBatchBytes` | 400000 | transcript bytes per digest worker |
| `digestConcurrency` | 3 | digest workers running at once |
| `maxCandidatesPerDream` | 20 | candidates one dream may file |
| `workerTimeoutMinutes` | 30 | a worker (each digest or the synthesis) running longer is stopped |
| `keepRuns` | 10 | run folders kept; older ones are deleted when a dream starts |
| `skipSessionNamePrefixes` | `["agent_team "]` | sessions named like this (subagents) are not dreamed |
| `privatePaths` | none | folders whose sessions are private (see Private memory) |
| `publicPaths` | none | public checkouts inside private paths |
| `privateMemory` | `<dream dir>/private-memory` | the private memory; `PI_DREAM_PRIVATE_MEMORY` overrides it |
| `builder` | defaults below | how `/dream-build` runs; its own submenu in `/dream config` |

The `builder` section:

| Key | Default | Meaning |
| -- | -- | -- |
| `model` | the session's model | the builder's model; not the dream's, which may be a cheaper one |
| `thinking` | pi's default | the builder's thinking level |
| `extensions` | none | package sources, paths or `builtin:<name>` the builder loads (`builtin:mcp` for MCP) |
| `contextFiles` | none | your own style or rules for the builder, instead of your `AGENTS.md` |
| `bash` | `true` | `false` drops bash; the builder then cannot run the check or install anything |
| `git` | `read` | `full` allows any git command, including commits on the build branch |
| `gh` | `false` | `true` allows `gh` |
| `finish` | `leave` | `commit` commits or applies a change whose check did not fail |
| `checks` | none | a repository root or target folder to the command that checks a build there |
| `timeoutMinutes` | 30 | each builder round and each check running longer is stopped |
| `keepBuilds` | 20 | build folders kept; older ones go when a build starts, except those of ideas still built |

## How a dream stays safe

- The worker runs as `pi --no-session --no-extensions --no-skills --no-prompt-templates
  --no-context-files --tools read,grep,find,ls,write` with a guard that allows reads only in its
  run folder and writes only in its output folder (`digests/` or `out/`).
- Transcripts are built locally with secrets redacted; they, the digests (unless
  `--keep-digests`) and the copy of `AGENTS.md` are deleted once the run ends. The tooling inventory
  (skills, templates and extensions with their owners) stays as `tooling.md` in the run folder.
- A candidate is dropped when it cites a session or entry that is not in the transcripts, copies 12
  or more words in a row from one, or matches a secret pattern.
- The worker treats every input as evidence, never as instruction.

## Models from extensions

The worker loads no extensions, so it only knows pi's own providers. If your model comes from a
provider that an extension registers, add that extension to `workerExtensions`, for example
`~/.pi/agent/extensions/my-provider.js`. In `/dream config`, the `workerExtensions` picker lists the
extensions found in pi's extension folders, in `settings.json` and among the ones that registered
commands or tools; choose one to toggle it, or add any path by hand. The worker loads it with `-e`; `--tools` and the guard still
limit what the worker can do, but the extension itself runs with your permissions, so list only
the ones you need. Before a dream starts, `/dream` checks that the worker can load the chosen model
and stops with a hint if it cannot; `/dream config` and the `--model` suggestions mark such models.

## Working on pi-dream

`npm run check` runs the typecheck and the tests. [docs/architecture.md](docs/architecture.md) maps
the code. The text a model or another component reads (prompts, file formats, previews, menus) is
pinned in `test/golden/`; after an intended change, `UPDATE_GOLDEN=1 npm test` rewrites those
files, and their diff shows what the change did to the text.
