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
- `/dream cancel`: stop a running dream. Nothing is filed and the sessions stay new.
- `/dream config` (or `/dream settings`): change the settings below in a menu; each value picker starts with "Reset to
  default", and nothing is written until you choose Save. The menu and the model and extension
  lists filter as you type and page with PgUp and PgDn.
- `/dream-review`: walk every pending candidate from every host, oldest first: approve, edit,
  reject (pick a reason: too niche, belongs to a project, outdated, duplicate, wrong, or type your
  own) or skip.
- `/dream-ideas`: act on approved tooling ideas: put a work prompt in the editor, mark an idea
  done, or drop it with a reason.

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

## Outcomes

Review, filing and `/dream-ideas` append one line per decision to `outcomes/<host>.jsonl`: approved
(and what you changed first), rejected with the reason, skipped, dropped at filing, done or dropped
ideas (with `by`: `user` from `/dream-ideas`, `agent` from `dream_idea_done`), and the friction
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
| Dream dir: settings, state, runs | `PI_DREAM_DIR` | `<pi agent dir>/dreams` (`~/.pi/agent/dreams`) |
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
