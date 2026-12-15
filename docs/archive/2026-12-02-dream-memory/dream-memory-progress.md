# Progress: dream-memory

Design: docs/archive/2026-12-02-dream-memory/dream-memory-design.md

Branch: dream-memory

Setup: done

Started: 2026-12-02T18:00:00Z

Last updated: 2026-12-04T13:39:52.121Z

Feature phase: ship-paused

## Requirements
| # | Done | Requirement | Per-req ceremony | Commit |
|---|------|-------------|-----------------|--------|
| 1 | ✅ | Config and memory layout | — | f9df399 |
| 2 | ✅ | Note and candidate format | — | 43a35ed |
| 3 | ✅ | Load memory at session start | — | cd35f00 |
| 4 | ✅ | Track dreamed sessions | — | 2fb2644 |
| 5 | ✅ | Prepare transcripts | — | 96a17a6 |
| 6 | ✅ | Dream run | ⏸ full | dea4743 d698a8b |
| 7 | ✅ | Review all candidates | ⏸ full | cdfdc95 0c70fd1 50c4c10 |

## Execution summary
| R# | Requirement | How it was built | Deviated? | Evidence |
|----|-------------|------------------|-----------|----------|
| 1 | Config and memory layout | loadConfig takes pi's own agent dir (getAgentDir from the pi package) and resolves a dream dir (PI_DREAM_DIR, default `<agent dir>/dreams`) that holds config.json, state and runs, and a memory root (PI_DREAM_MEMORY, default `<dream dir>/memory`); ensureLayout creates the folder tree; session start warns once when a custom memory root's parent is missing. | Paths moved to `<agent dir>/dreams` with env overrides (see deviation record); added maxSessionsPerDream (default 20), approved at setup. | test/config.test.ts: 10 tests green, including one warning and no prompt section for a missing parent |
| 2 | Note and candidate format | src/format.ts parses and serializes notes and candidates from YAML frontmatter (the candidate's proposed note is a second frontmatter document in its body), validates each field with an error naming it, keeps unknown note keys for round trips, reads a notes folder skipping invalid files with a warning, and normalizes SSH and HTTPS remotes to host/owner/repo. | Candidates gain an optional created field (approved at setup) and a merge action (see deviation record), committed after R3 as 1aabba1 | test/format.test.ts: 12 tests green, including the revise-without-target error, both remote forms giving github.com/clickhouse/clickhouse, and merge parsing |
| 3 | Load memory at session start | At session start src/loader.ts reads active core notes, active project notes from the folder of the cwd's normalized origin remote, and situational notes, then renders one dream_memory prompt section: core in full first, project notes in full while they fit the byte budget and as a path index after, situational notes as path and when lines. before_agent_start puts that session's snapshot into systemPromptOptions.sections, so mid-session syncs wait for the next session; all warnings go into one notification. | no | test/loader.test.ts: 8 tests green (retired excluded, remote filter, no Git, situational index, budget cut with one warning, snapshot per session); pi --mode rpc -e ./index.ts loads the extension |
| 4 | Track dreamed sessions | src/sessions.ts walks the sessions dir for .jsonl files, leaves out the current session, and offers the ones the local state.json (in the dream dir, never synced) has no matching size and mtime for, newest first; markDreamed records size, mtime, run ID and time atomically and is the only thing that marks a session, so a failed or cancelled dream changes nothing. | State lives at <dream dir>/state.json per the R1 path change. | test/sessions.test.ts: 5 tests green, including a resumed (appended) session offered again and a corrupt state file starting empty with a warning |
| 5 | Prepare transcripts | src/transcripts.ts turns a session into Markdown headed by date, cwd and the cwd's normalized remote, with one '### session-id entry-id role' block per user, assistant, tool call, tool result, user shell, compaction and branch-summary entry; tool calls, results and shell output are capped at toolResultCap bytes with a marker; eight secret patterns are redacted before and after the cut; createRunFolder puts runs in <dream dir>/runs and refuses one that resolves, through symlinks, inside the memory root. | no | test/transcripts.test.ts: 5 tests green (markers, truncation marker, all six required secret kinds redacted, symlinked memory root refused); real sessions of 0.6 to 6.8 MB became 74 to 638 KB with no secret pattern left |
| 6 | Dream run | /dream prepares a run folder (transcripts within maxSessionsPerDream and 1.5 MiB, a dereferenced snapshot of notes, candidates and rejected, the worker prompt), confirms a preview, and starts an isolated pi worker in the background with a guard extension that allows reads only in the run folder and writes only in out/; on exit 0 src/dream.ts validates each output (parse, evidence IDs, targets in the snapshot, project, 12-word verbatim runs, secrets), fills host, dates, hashes and seen, files with wx plus a suffix, and marks the sessions; failure, cancel and shutdown file nothing. | Background worker, maxDreamBytes, project and folder checks, failsafe YAML, no line wrapping (see the R6 deviation record). | test/dream.test.ts 11 and test/guard.test.ts 3 green; a real sandboxed dream with github-copilot/gpt-6.1-sol filed 3 valid candidates in 40 s, and the real guard blocked a write to ../escape.md |
| 7 | Review all candidates | /dream-review lists every host's candidates oldest first, shows one menu per candidate (action, target with gone, stale or conflict marks, rationale, evidence, and the proposed note, a diff or the merged note with its sources), and applies approve, edit, reject or skip; it rereads the candidate and targets right before acting, writes notes through a temp file and rename, retires merge sources, and deletes the candidate last. | Merge handling per the R2 merge record; a new note whose path is taken counts as a conflict and offers reject, edit as a new note, or skip. | test/review.test.ts: 14 tests green; the feature E2E is green; a manual TUI review of the 3 real sandbox candidates rendered as expected |

## Deviation records

<!-- One short paragraph per design-decision reversal -->

**R1 paths.** The design put config at `~/.pi/agent/pi-dream.json`, state and runs under `~/.pi/agent/pi-dream/`, and the memory root at `~/Nextcloud/pi-memory`. The user asked for a neutral default built around one dream dir inside pi's agent dir: `PI_DREAM_DIR` (default `<agent dir>/dreams`, where the agent dir comes from pi's exported `getAgentDir()`, so it follows `PI_CODING_AGENT_DIR`) holds `config.json`, `state.json` and `runs/`; `PI_DREAM_MEMORY` (default `<dream dir>/memory`) is the synced memory root, pointed at Nextcloud by env or a symlink. Sessions follow `PI_CODING_AGENT_SESSION_DIR`, then a `sessionsDir` config key, then `<agent dir>/sessions`, because pi does not export its effective sessions dir. The config file no longer sets the memory root; env does. Rejected: Nextcloud as the default, which ties a neutral package to one sync tool; reimplementing pi's path rules, which can drift from the running pi. Consequence for R5: runs and the default memory root are siblings, so the "run folder not under the memory root" check must resolve symlinks.

**R2 merge action.** The design had four actions, which can only change one note at a time, so a dream could not combine overlapping notes without leaving a half-merged state if review approved only part of it. The user approved a fifth action, `merge`: `sources` lists two or more note paths (the extension fills each `sha256` from the snapshot), `target` is where the merged note goes and defaults to the first source, and the body is the merged note in full. R6 must check that every source exists in the snapshot and that a target outside the sources does not, and builds the merged note's `seen` from the sources' `seen` plus the evidence. R7 shows the merged note with each source, marks the candidate stale when any source hash changed, offers only reject, edit (as a new note) and skip when a source is gone, and on approval writes the merged note at the target and retires every other source, all before deleting the candidate. Rejected for now: `/dream --consolidate` over notes alone (a follow-up after R7) and usage-based forgetting (needs data we do not collect).

**R6 dream run.** Additions to the design, all within its intent: `/dream` starts the worker in the background and returns, because pi awaits a command handler before reading the next input, so a blocking `/dream` would make `/dream cancel` impossible to type; the result arrives as a notification. A total transcript budget `maxDreamBytes` (default 1.5 MiB, user decision) joins `maxSessionsPerDream`; the newest session always goes in. The worker also gets `--no-prompt-templates`, and its instructions go in `<run>/prompt.md` through `--append-system-prompt`. A new project note must name the project of one of the dreamed sessions, and revise or merge must keep the target's kind and project, so the code catches a model that invents a repository or moves a note across folders. Frontmatter is parsed with YAML's failsafe schema (every value is text), so a hash or date never turns into a number. Follow-up noted by the user: a swarm of dream workers for later stages.

**Project key (after R7).** The design keyed projects by the normalized `origin` remote alone, so a session in `~/.pi` (not a Git repository) had no project, and a dream could only scope a lesson from it as situational. `src/project.ts` now names a folder's project the same on every host: the normalized `origin`, else the first other remote, skipping remotes that are local paths; else `git/<root commit>`; outside Git, the top dot folder in `$HOME` (`~/.pi/agent` is `home/.pi`, user decision: no other splitting); otherwise none. R3, R5 and R6 all use it. The worker prompt also gained a rule that decisions settled for one product's design are not lessons, after a real dream proposed a pi-dream requirement as a situational note.

**Feature review fixes and hardening.** The parallel feature review (spec, tracing, smell, hazard) found no blocker. The fix commit: Edit on a stale candidate also needs the second confirmation; review remembers the hash of every file it showed and shows the candidate again if one changed before applying; a merge into a taken new path is a conflict; project keys reject empty, `.` and `..` segments and every computed path is checked before writing; dot folder keys are lowercase; a session without a header timestamp takes its file date and every candidate is reparsed before filing; prepare errors and partial filing are reported; failed candidate deletes are reported; project notes need `when`; subagent child sessions (name prefix `agent_team `, configurable) are not dreamed. The hardening commit: a worker timeout (30 minutes), a cap of 20 candidates per dream, run folders scrubbed of transcripts and memory copies when a run ends and pruned to the last 10, a snapshot of regular `.md` files only, a hashed transcript word index built once per dream, a per-host dream lock across pi processes, temp-file cleanup on a failed atomic write, the sessions listed in the preview, a test that pins the worker prompt's rules, a warning for unknown config keys, a README that warns against syncing the dream dir, and the reviewers' smell fixes (shared path, file and format helpers; named constants; one session and transcript list; `remote` renamed to `projectKey`; review's apply split in two). Additions the reviewers flagged as unrecorded scope, all within the design's intent: the guard limits reads to the run folder, transcripts include user shell (`!`) entries, and one generic `key=value` secret pattern joins the required ones. User decisions: keep the design doc as written (this file tracks the changes); skip child sessions. Not done: a quadratic review diff (notes are small) and a detached worker.

## Code digest

<!-- Written once, after the feature review passes; never back-filled per requirement. -->

### Summary
pi now has a memory of reviewed lessons that it loads at every session start, and a way to grow it: `/dream` runs an isolated pi worker over this host's own sessions and files proposed lessons as candidates, and `/dream-review` lets the user approve, edit, reject or skip each one. Only the memory folder (notes, candidates, rejected) is meant to sync between hosts; sessions, transcripts and state stay local, and the code, not the model, checks provenance, copying, secrets and every path before anything reaches the synced folder.

### Flow
- **Spine (load)** — `session_start` -> `loadConfig` [R1] -> `projectKey` -> `readMemory` [R2, R3] -> `renderMemory` -> `before_agent_start` puts the `dream_memory` section into `systemPromptOptions.sections` [R3]
- **Spine (dream)** — `/dream` -> `acquireDreamLock` -> `pruneRuns` -> `eligibleSessions` [R4] -> `prepareDream` (`prepareTranscript` with `redact` [R5], `copyNotes`, `workerPrompt`) -> `confirm` preview -> `startWorker` with the guard [R6] -> `fileCandidates` (`validate`, `resolveTargets`, `VerbatimCheck`) -> `markDreamed` [R4] -> `scrubRun`
- **Spine (review)** — `/dream-review` -> `listPending` -> per candidate `assess` -> `select` -> `apply` (`stillPending`, `unchangedSince`, `applyToTarget` or `applyAsNew`) -> `removeCandidate` [R7]
- **Branches**
  - custom memory root whose parent is missing -> one warning, no memory [R1]
  - no new sessions -> "no new sessions", no worker; another pi process holds the lock -> refused [R6]
  - worker exit not 0, `/dream cancel`, session shutdown or timeout -> nothing filed, sessions stay new [R6]
  - unknown session or entry, 12 copied words, secret, missing target, over the candidate cap -> dropped with the reason [R6]
  - ⚠️ target hash differs from the dream's -> stale, approve or edit needs a second confirmation [R7]
  - ⚠️ a touched file changed while the menu was open -> nothing written, the candidate is shown again [R7]
  - target or source gone, or a new or merge path already taken -> only reject, edit as a new note, skip [R7]
  - project key: `git@github.com:ClickHouse/ClickHouse.git` -> `github.com/clickhouse/clickhouse`; `~/.pi/agent` outside Git -> `home/.pi` — was: origin remote only
- **Side effects** — reads: session files, notes, candidates, rejected, `config.json`, `state.json`, git remotes; writes: run folders and `state.json` in the dream dir, `candidates/<host>/`, `notes/`, `rejected/` in the memory root; spawns one `pi` worker per dream

### Gotchas
- The dream dir must never sit in a synced folder: run folders hold redacted transcripts while a dream runs, and the code can only refuse a run folder inside the memory root (README warns).
- Redaction is pattern-based; a secret in an unknown format reaches the local transcript and the worker, though the candidate check uses the same patterns again before anything syncs.
- Two reviews on two hosts at the same moment can still meet in Nextcloud: the reread-before-apply narrows the window to the sync delay, and a conflicted copy in `notes/` would load as an extra note.
- macOS short hostnames change with the network (`Mac` vs `mc-fel`); set `host` in `config.json` for stable candidate folders and `seen` lines.

### Key files
- `src/dream.ts` — run preparation, the isolated worker, validation and filing of candidates
- `src/review.ts` — the review menu, stale and change checks, and applying each action
- `src/extension.ts` — wiring of session start, the prompt section and both commands
- `src/format.ts` — note and candidate format, validation, and the shared format helpers
- `src/transcripts.ts` — transcript rendering, redaction and the run folder check
