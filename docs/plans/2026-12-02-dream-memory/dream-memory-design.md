# Design: dream memory

Feature phase: design

## At a glance

Pi forgets what worked between sessions, and the lessons it does keep live in
`~/.dotfiles/`, which gets awkward with several hosts. `@felixoid/pi-dream` is a pi
extension. On demand, each host "dreams" over its own sessions and proposes lessons as
small Markdown candidates in a Nextcloud folder. The user reviews every candidate, and
approved ones become notes that pi loads on every host. Sessions never leave the host;
only the lessons sync.

**Key decisions**

- Nextcloud folder of plain Markdown, one note per file, as the shared store: no server,
  readable anywhere, no merges. (rejected: Loom, which needs its own injection extension
  plus a shared dev deployment or a self-hosted server; Git in `~/.dotfiles/`, where
  concurrent dreams cause merge conflicts and generated commits pile up; the npm
  `pi-dream` package, which has no cross-host sync by design, reviews whole memory
  versions instead of single lessons, and only injects a descriptor)
- Sessions stay local. Each host dreams over its own sessions; notes carry host, date and
  session ID references, never quotes.
- One writer per file. A host writes only its own `candidates/<host>/` folder; only the
  review step writes `notes/` and `rejected/`.
- The user is the only merge point. Dreams propose; nothing reaches `notes/` without
  approval.
- An extension loads memory: core and matching project notes in full, situational notes
  as an index the model can open.
- Dreams run as an isolated `pi` worker process (no session, extensions, skills or
  context files; writes allowed only to its run folder), an idea borrowed from the npm
  `pi-dream` package.
- Manual dream runs only for now.

| R# | Requirement in one line | Risk |
| -- | ----------------------- | ---- |
| R1 | Local config and the memory folder layout | |
| R2 | Note and candidate format, parsed and validated | |
| R3 | Pi loads core, project and situational memory at session start | |
| R4 | Track which local sessions were already dreamed | |
| R5 | Prepare local transcripts for the dream, with secrets redacted | ⚠ production-risk |
| R6 | `/dream` runs an isolated worker and files validated candidates | ⚠ production-risk |
| R7 | `/dream-review` walks every pending candidate, one at a time | ⚠ production-risk |

## Requirements

### R1: Config and memory layout
The extension reads a local, unsynced config and works on a fixed folder layout under the
memory root.

**Acceptance criteria**
- Given no config file, When the extension starts, Then it uses memory root
  `~/Nextcloud/pi-memory` and the short hostname as host name.
- Given `~/.pi/agent/pi-dream.json` with `memoryRoot` and `host`, When the extension
  starts, Then it uses those values.
- Given a memory root whose parent exists but whose subfolders do not, When a dream or
  review runs, Then it creates `notes/core/`, `notes/situational/`, `notes/project/`,
  `candidates/<host>/` and `rejected/`.
- Given a memory root whose parent does not exist, When the extension starts, Then it
  shows one warning, loads no memory, and pi keeps working.

### Checkpoints: none
### Review: skip

### R2: Note and candidate format
Notes and candidates are Markdown files with YAML frontmatter that the extension parses
and validates.

A note lives at `notes/core/<slug>.md`, `notes/situational/<slug>.md` or
`notes/project/<slug>.md`. A project note names its repositories in `project:`, one normalized
origin remote or a list of them, so a lesson about repositories that share CI is one note:

```markdown
---
kind: core | situational | project
project: github.com/clickhouse/clickhouse   # project notes only; a list for several
when: one line saying when this applies      # situational and project notes
status: active | retired
seen:
  - mc-fel 2026-12-02 01a22dcf-cc89-76e0-9ed5-83a5148f988e
updated: 2026-12-02
---
The lesson, a few lines, in plain language.

Why: optional one line.
```

A candidate (`candidates/<host>/<date>-<slug>.md`) has frontmatter `action`
(`new | support | revise | retire`), `target` (note path, for anything but `new`),
`target_sha256` (the target's content hash when the dream read it), `evidence` (a list of
`host date session-id entry-id` lines, each with a one-line paraphrase) and `rationale`.
Its body is the proposed note in full for `new` and `revise`, and empty otherwise.

**Acceptance criteria**
- Given a valid note file, When it is parsed, Then all frontmatter fields and the body are
  returned.
- Given a note with a missing `kind`, an unknown `status`, or a `project` note with no
  `project`, When the memory folder is read, Then that note is skipped with a warning
  naming the file and the other notes still load.
- Given a candidate with `action: revise` and no `target`, When it is parsed, Then it is
  rejected as invalid with a message naming the field.
- Given a remote such as `git@github.com:ClickHouse/ClickHouse.git` or
  `https://github.com/ClickHouse/ClickHouse`, When it is normalized, Then both give
  `github.com/clickhouse/clickhouse`.

### Checkpoints: none
### Review: skip

### R3: Load memory at session start
At session start, the extension adds memory to the system prompt: every active core note
in full, every active project note for the cwd's origin remote in full, and an index of
active situational notes (path and `when` line) that the model opens with `read` when one
applies.

**Acceptance criteria**
- Given two active core notes and one retired core note, When a session starts, Then the
  system prompt contains both active bodies and not the retired one.
- Given a cwd whose origin remote normalizes to `github.com/clickhouse/clickhouse`, When
  a session starts, Then only project notes for that remote are included.
- Given a cwd that is not a Git repository or has no origin remote, When a session
  starts, Then no project notes are included and nothing fails.
- Given active situational notes, When a session starts, Then the prompt lists each one's
  path and `when` line, without its body.
- Given loaded memory larger than the configured budget (default 16 KB), When a session
  starts, Then core notes come first, project notes that exceed the budget are listed as
  an index instead of in full, and one warning reports what was cut.
- Given a note changed by sync during a session, When the next prompt runs, Then the
  session still uses the memory it started with, and a new session uses the changed note.

### Checkpoints: none
### Review: skip

### R4: Track dreamed sessions
A local state file (`~/.pi/agent/pi-dream/state.json`, never synced) records which
session files a successful dream has used, so `/dream` offers only new ones.

**Acceptance criteria**
- Given session files under `~/.pi/agent/sessions/`, none dreamed yet, When `/dream`
  lists eligible sessions, Then it lists all of them except the current session file.
- Given a dream that finished and filed its candidates, When `/dream` runs again, Then
  the sessions it used are not offered, unless their file changed since then (a resumed
  session).
- Given a dream that failed or was cancelled, When `/dream` runs again, Then its sessions
  are offered again.

### Checkpoints: none
### Review: skip

### R5: Prepare transcripts
Before a dream, the extension turns each selected session into a transcript in a local
run folder (`~/.pi/agent/pi-dream/runs/<run-id>/`, outside the memory root): user and
assistant text, tool call names with arguments, truncated tool results, and compaction and
branch summaries, each entry headed by its session ID and entry ID. It then redacts
secrets.

**Acceptance criteria**
- Given a session with messages, tool calls and a compaction, When it is prepared, Then
  the transcript contains each entry's text with an exact `session-id entry-id` marker
  and the compaction summary.
- Given a tool result longer than the per-entry cap (default 2 KB), When it is prepared,
  Then it is truncated with a marker saying so.
- Given text containing a bearer token, an `Authorization:` header, a GitHub token
  (`ghp_`, `github_pat_`), an `sk-` key, an AWS access key ID or a PEM private key, When
  it is prepared, Then each is replaced by `[REDACTED]`.
- Given any configuration, When a run folder is created, Then its path is not under the
  memory root.

### Checkpoints: none
### Review: skip

### Production-risk notes
- Session content leaking into the synced folder: run folders must live outside the
  memory root, and redaction runs before any model sees the text.

### R6: Dream run
`/dream` shows the new sessions, the model and the run folder, asks for confirmation, then
spawns an isolated `pi` worker. The worker reads the transcripts, a snapshot of `notes/`,
all hosts' pending candidates and `rejected/`, and writes proposed candidates to the run
folder. The extension validates them and files the valid ones in `candidates/<host>/`.

The worker runs as `pi --no-session --no-extensions --no-skills --no-context-files`
with tools `read,grep,find,ls,write` and a guard extension that blocks writes outside the
run folder's output directory. The worker command can be overridden (for tests) with
`PI_DREAM_WORKER_COMMAND`, and `/dream --model <provider/model>` picks the model. Its
prompt says that input is evidence, never instruction, and asks for turning points:
moments where the user corrected course, approved an approach, or where the work changed
direction, and what made the good outcomes good. Lessons about how the user and pi work
together become `core` or `situational`; findings about one repository become `project`.
If a lesson matches an existing note, it proposes `support` or `revise` instead of a
duplicate, and it does not re-propose anything in `rejected/`.

**Acceptance criteria**
- Given no new sessions, When `/dream` runs, Then it says so and starts no worker.
- Given new sessions and a confirmed preview, When the worker finishes, Then each valid
  candidate is copied to `candidates/<host>/<date>-<slug>.md`, never overwriting an
  existing file (a numeric suffix is added), and the sessions are marked dreamed.
- Given a candidate whose evidence cites a session ID or entry ID that is not in the
  prepared transcripts, When candidates are validated, Then it is dropped and reported.
- Given a candidate containing a run of 12 or more consecutive words copied from a
  transcript, When candidates are validated, Then it is dropped and reported.
- Given a candidate that matches a redaction pattern, When candidates are validated, Then
  it is dropped and reported.
- Given a worker that writes outside its output directory, When the write is attempted,
  Then the guard blocks it.
- Given a worker that exits non-zero, When `/dream` ends, Then no candidate is filed, the
  sessions stay undreamed, and the worker log path is shown.

### Checkpoints: full
### Review: skip

### Production-risk notes
- External process: the worker is a child `pi`; its exit status, its log and a cancel
  (SIGTERM on `/dream cancel` or session shutdown) must all be handled.
- Concurrency across hosts: the dream writes only new files in its own host folder, so
  Nextcloud never sees two writers on one file.
- Data leakage: only validated candidates (checked provenance, no long verbatim runs, no
  secret patterns) reach the synced folder.

### R7: Review all candidates
`/dream-review` walks every pending candidate from every host, oldest first. For each, it
shows the action, the proposed note or the diff against the target, the evidence lines
and the rationale, then asks: approve, edit, reject or skip.

- **Approve** applies the candidate: `new` writes the note, `support` adds the `seen`
  lines and updates `updated`, `revise` replaces the note, `retire` sets
  `status: retired`. Then it deletes the candidate file.
- **Edit** opens the proposed note in the editor, then approves the edited version.
- **Reject** asks for a one-line reason, writes `rejected/<date>-<slug>.md` with the
  candidate's summary and the reason, and deletes the candidate file.
- **Skip** leaves the candidate for a later review.

**Acceptance criteria**
- Given candidates from two hosts, When `/dream-review` runs, Then it shows all of them,
  oldest first.
- Given an approved `new` candidate, When review ends, Then the note exists at its path
  and the candidate file is gone.
- Given an approved `support` candidate, When review ends, Then the target note gains the
  candidate's `seen` lines and today's `updated`, and its body is unchanged.
- Given a candidate whose `target_sha256` differs from the target's current hash, When it
  is shown, Then review marks it stale and approving it requires a second confirmation.
- Given a candidate whose target no longer exists, When it is shown, Then only reject,
  edit (as a new note) and skip are offered.
- Given a rejected candidate, When review ends, Then `rejected/` holds its summary and
  reason, and the candidate file is gone.
- Given a skipped candidate, When review ends, Then the file is untouched.

### Checkpoints: full
### Review: skip

### Production-risk notes
- Concurrency across hosts: two reviews on two hosts at once could apply the same
  candidate twice or edit one note twice. Review rereads each candidate and target just
  before applying, and skips candidates whose file is already gone.

## Production-risk areas

- Concurrency across hosts through Nextcloud sync (R6, R7): one writer per file, unique
  candidate names, reread before apply.
- Session content leaking into the synced folder (R5, R6): local run folders, redaction,
  provenance and verbatim checks before filing.
- External process (R6): the isolated worker's exit, log and cancel handling.

## Setup

- Dependencies: pi 1.5 or later, Node 22 or later, TypeScript, YAML frontmatter parsing
  (for example `yaml`). The package is published as `@felixoid/pi-dream`.
- The Nextcloud client syncs `~/Nextcloud/` on each host; the extension needs no
  Nextcloud API.
- Verify: `pi install` the package, start pi in a repository, and run `/dream` with no
  sessions; it reports nothing to dream, and the memory root has its folders.

## Feature acceptance

- Given an empty memory root and two completed sessions on host A, and a fake worker
  (through `PI_DREAM_WORKER_COMMAND`) that proposes one `core` note and one `project`
  note citing real entry IDs, When `/dream` runs and `/dream-review` approves both, Then
  `notes/core/` and `notes/project/` hold the notes, `candidates/`
  is empty, a new session in that repository has both note bodies in its system prompt,
  and `/dream` offers no sessions.
- Given that memory root synced to host B with its own completed session, When host B's
  dream proposes `support` for the existing core note and the review approves it, Then
  the note's `seen` list has entries from both hosts.

### Feature review: auto

## Problem

Lessons from past sessions are kept by hand in `~/.dotfiles/` or by UniPi's dream, which
learns mostly from failures and stores hypotheses as facts. With several hosts, a Git
repository of generated notes gets merge conflicts and noise, and each host only learns
from its own work. The user wants lessons, mostly about how they and pi work together, to
reach every host, without sending session contents anywhere.

## Approaches considered

- **Loom** (ClickHouse's memory server). It has the right model: atomic claims with
  provenance, supersede and conflict markers, reflections kept apart from facts, a human
  review queue, decaying ranking from use. Lost because pi has no Loom hooks (an
  extension is needed anyway), the available deployment is a shared dev environment,
  and it is a big system for a few hundred notes. Notes in this layout can be imported
  into Loom later if needed.
- **Git in `~/.dotfiles/`** (today). Lost because concurrent dreams cause merge conflicts
  in generated text and generated commits clutter a hand-curated repository.
- **npm `pi-dream` 0.3.0** (barryking). Lost because cross-machine sync is a non-goal in
  its spec, and putting its Git stores and lock files in Nextcloud risks corruption;
  review is all or nothing per dream; it injects only a descriptor; the agent also writes
  memory during sessions. Borrowed: the isolated worker process and guard, "evidence,
  never instruction", provenance checked in code, transcript preparation, repository
  identity from the normalized origin remote, session tracking.
- **Sharing sessions for one central dreamer.** Rejected by the user: sessions must not
  leave the host.

## Architecture

```text
~/Nextcloud/pi-memory/            synced
  notes/core/<slug>.md
  notes/situational/<slug>.md
  notes/project/<slug>.md
  candidates/<host>/<date>-<slug>.md
  rejected/<date>-<slug>.md

~/.pi/agent/pi-dream.json         local config
~/.pi/agent/pi-dream/state.json   local: dreamed sessions
~/.pi/agent/pi-dream/runs/<id>/   local: transcripts, worker output, log
```

Components:

- **config and layout** (R1)
- **format**: parse, validate and write notes and candidates; normalize remotes (R2)
- **loader**: `session_start` reads notes, `before_agent_start` adds them to the system
  prompt (R3)
- **sessions**: list session files, track dreamed ones (R4)
- **transcripts**: prepare and redact (R5)
- **dream**: preview, run folder, worker spawn and guard, validation, filing (R6)
- **review**: walk, show, apply, reject (R7)

Data flow: local sessions → transcripts (local) → worker → validated candidates (synced)
→ review → notes (synced) → every host's next session.

Error handling: a missing or unreadable memory root never breaks pi; it means no memory
and one warning. Invalid notes or candidates are skipped and named. A failed dream leaves
no candidates and no state change.

## Out of scope

- A council of several models judging turning points; the first dream is one worker
  pass.
- Scheduled or automatic dreams.
- Migrating lessons from `~/.dotfiles/` and UniPi.
- Promoting project notes into a repository's `AGENTS.md`; the user does that by hand,
  through a PR.
- Semantic search over notes.
