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

- `/dream [--model provider/model]`: dream over the sessions not dreamed yet. It shows the
  sessions, the model and the run folder, asks to confirm, and runs an isolated `pi` worker in the
  background. Valid candidates land in `candidates/<host>/`.
- `/dream cancel`: stop a running dream. Nothing is filed and the sessions stay new.
- `/dream-review`: walk every pending candidate from every host, oldest first: approve, edit,
  reject (with a one-line reason) or skip.

## What pi loads

At session start, the extension adds one `dream_memory` section to the system prompt:

- every active note in `notes/core/`, in full;
- every active note for the current project, in full while it fits the budget (16 KB), then as an
  index of paths;
- an index of `notes/situational/` notes (path and `when` line) that pi opens when one applies.

The project of a folder is its normalized git remote (`github.com/owner/repo`), else
`git/<root commit>`, else, outside Git, the top dot folder in `$HOME` (`~/.pi/agent` is `home/.pi`).

## Where things live

| What | Env | Default |
| -- | -- | -- |
| Dream dir: config, state, runs | `PI_DREAM_DIR` | `<pi agent dir>/dreams` (`~/.pi/agent/dreams`) |
| Memory: notes, candidates, rejected | `PI_DREAM_MEMORY` | `<dream dir>/memory` |
| Sessions to dream over | `PI_CODING_AGENT_SESSION_DIR` | `<pi agent dir>/sessions` |

```text
<memory>/
  notes/core/<slug>.md
  notes/situational/<slug>.md
  notes/project/<project key>/<slug>.md
  candidates/<host>/<date>-<slug>.md
  rejected/<date>-<slug>.md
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

Each host writes only its own `candidates/<host>/`; only review writes `notes/` and `rejected/`, so
two hosts never write the same file at the same time.

## Config

`<dream dir>/config.json`, all keys optional:

| Key | Default | Meaning |
| -- | -- | -- |
| `host` | short hostname | name of this host in candidate folders and `seen` lines |
| `sessionsDir` | see above | sessions to dream over, when pi uses a custom `sessionDir` |
| `budgetBytes` | 16384 | size of the loaded memory before project notes become an index |
| `toolResultCap` | 2048 | bytes kept of each tool call and result in a transcript |
| `maxSessionsPerDream` | 20 | sessions one dream reads, newest first |
| `maxDreamBytes` | 1572864 | transcript bytes one dream reads; the newest session always fits |
| `maxCandidatesPerDream` | 20 | candidates one dream may file |
| `workerTimeoutMinutes` | 30 | a worker running longer is stopped |
| `keepRuns` | 10 | run folders kept; older ones are deleted when a dream starts |
| `skipSessionNamePrefixes` | `["agent_team "]` | sessions named like this (subagents) are not dreamed |

## How a dream stays safe

- The worker runs as `pi --no-session --no-extensions --no-skills --no-prompt-templates
  --no-context-files --tools read,grep,find,ls,write` with a guard that allows reads only in its
  run folder and writes only in its `out/` folder.
- Transcripts are built locally with secrets redacted, and deleted once the run ends.
- A candidate is dropped when it cites a session or entry that is not in the transcripts, copies 12
  or more words in a row from one, or matches a secret pattern.
- The worker treats every input as evidence, never as instruction.
