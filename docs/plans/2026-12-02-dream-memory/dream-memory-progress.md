# Progress: dream-memory

Design: docs/plans/2026-12-02-dream-memory/dream-memory-design.md

Branch: dream-memory

Setup: done

Started: 2026-12-02T18:00:00Z

Last updated: 2026-12-03T20:25:57.441Z

Feature phase: implementing (2/7)

## Requirements
| # | Done | Requirement | Per-req ceremony | Commit |
|---|------|-------------|-----------------|--------|
| 1 | ✅ | Config and memory layout | — | 18b2b8a |
| 2 | ✅ | Note and candidate format | — | 3ff6918 |
| 3 | 🔄 | Load memory at session start | — | — |
| 4 | ⬜ | Track dreamed sessions | — | — |
| 5 | ⬜ | Prepare transcripts | — | — |
| 6 | ⬜ | Dream run | ⏸ full | — |
| 7 | ⬜ | Review all candidates | ⏸ full | — |

## Execution summary
| R# | Requirement | How it was built | Deviated? | Evidence |
|----|-------------|------------------|-----------|----------|
| 1 | Config and memory layout | loadConfig takes pi's own agent dir (getAgentDir from the pi package) and resolves a dream dir (PI_DREAM_DIR, default `<agent dir>/dreams`) that holds config.json, state and runs, and a memory root (PI_DREAM_MEMORY, default `<dream dir>/memory`); ensureLayout creates the folder tree; session start warns once when a custom memory root's parent is missing. | Paths moved to `<agent dir>/dreams` with env overrides (see deviation record); added maxSessionsPerDream (default 20), approved at setup. | test/config.test.ts: 10 tests green, including one warning and no prompt section for a missing parent |
| 2 | Note and candidate format | src/format.ts parses and serializes notes and candidates from YAML frontmatter (the candidate's proposed note is a second frontmatter document in its body), validates each field with an error naming it, keeps unknown note keys for round trips, reads a notes folder skipping invalid files with a warning, and normalizes SSH and HTTPS remotes to host/owner/repo. | Candidates gain an optional created field, approved at setup. | test/format.test.ts: 9 tests green, including the revise-without-target error and both remote forms giving github.com/clickhouse/clickhouse |
| 3 | Load memory at session start | At session start src/loader.ts reads active core notes, active project notes from the folder of the cwd's normalized origin remote, and situational notes, then renders one dream_memory prompt section: core in full first, project notes in full while they fit the byte budget and as a path index after, situational notes as path and when lines. before_agent_start puts that session's snapshot into systemPromptOptions.sections, so mid-session syncs wait for the next session; all warnings go into one notification. | no | test/loader.test.ts: 8 tests green (retired excluded, remote filter, no Git, situational index, budget cut with one warning, snapshot per session); pi --mode rpc -e ./index.ts loads the extension |
| 4 | Track dreamed sessions | | | |
| 5 | Prepare transcripts | | | |
| 6 | Dream run | | | |
| 7 | Review all candidates | | | |

## Deviation records

<!-- One short paragraph per design-decision reversal -->

**R1 paths.** The design put config at `~/.pi/agent/pi-dream.json`, state and runs under `~/.pi/agent/pi-dream/`, and the memory root at `~/Nextcloud/pi-memory`. The user asked for a neutral default built around one dream dir inside pi's agent dir: `PI_DREAM_DIR` (default `<agent dir>/dreams`, where the agent dir comes from pi's exported `getAgentDir()`, so it follows `PI_CODING_AGENT_DIR`) holds `config.json`, `state.json` and `runs/`; `PI_DREAM_MEMORY` (default `<dream dir>/memory`) is the synced memory root, pointed at Nextcloud by env or a symlink. Sessions follow `PI_CODING_AGENT_SESSION_DIR`, then a `sessionsDir` config key, then `<agent dir>/sessions`, because pi does not export its effective sessions dir. The config file no longer sets the memory root; env does. Rejected: Nextcloud as the default, which ties a neutral package to one sync tool; reimplementing pi's path rules, which can drift from the running pi. Consequence for R5: runs and the default memory root are siblings, so the "run folder not under the memory root" check must resolve symlinks.

## Code digest

<!-- Written once, after the feature review passes; never back-filled per requirement. -->

### Summary
### Flow
### Gotchas
### Key files
