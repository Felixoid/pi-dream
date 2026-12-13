# Dream metadata: let the workers see where each lesson came from

Written 2026-12-11. Part of [meta-dreaming-plan.md](meta-dreaming-plan.md). Not started; written
while the code is being refactored, so the file and function names below are what the feature
needs, not where it goes. Check them against the code before building.

## Why

A dream or tidy worker sees a note's `seen` lines (host, date, session ID) but not the project
behind each session. A rejected proposal keeps its reason but drops its evidence. So the workers
cannot tell a lesson learned in one repository from one seen across many.

The review log shows the cost:

- 7 rejections with the reason "belongs to a project" by 2026-12-11, 5 of them new situational
  notes.
- The 3 from the 2026-12-11 dream each drew all their evidence from one project: two from
  `acme/internal-service`, one from `Felixoid/pi-dream`. The
  approved `adjust-workflow-checkpoints` from the same run cites two projects.
- One project is a signal, not a rule: 6 active situational notes rest on one project and were
  approved (`check-legacy-data-lineage`, `trace-event-contracts-before-redesign`,
  `write-designs-for-the-reader`, `avoid-repeating-known-gate-failures`, `check-evidence-coverage`,
  `keep-credentials-out-of-tool-logs`). Filing must not drop single-project notes.

## What it adds

### 1. A session index

One line per dreamed session: session ID, host, date, project key, and whether the session is
private (by its path, as the private memory classifies sessions). Written when sessions are marked
dreamed. No paths, names or text.

Lines follow the session's privacy, like candidates do: public sessions to `sessions/<host>.jsonl`
in the shared memory, private ones to `private/sessions/<host>.jsonl`. Private project keys then
never sync, and other hosts still see the public sessions.

A one-time backfill per host builds the index from `state.json` and the session files there.
`seen` lines from sessions no host has indexed stay unknown.

### 2. A memory index for the workers

`context/memory-index.md` in every dream and tidy run, one line per note, idea and rejection,
computed from the index:

    notes/situational/check-legacy-data-lineage.md: seen in 2 sessions, 1 project
      (acme/internal-service), last 2026-12-10

A private worker run sees both memories' lines; the index never names a private project in a file
that syncs.

Prompt rules that go with it:

- Dream: a new note whose evidence all comes from one project is a project note, unless the
  rationale says why the lesson holds elsewhere.
- Dream: a rejection's projects tell what "belongs to a project" meant; do not propose the same
  lesson as general again.
- Tidy: a general note seen in one project only may move to a project note (a revise that changes
  kind).

### 3. Rejected files keep their evidence sessions

A rejected file records the session IDs of its evidence, so the memory index can show its
projects. A private candidate's rejection already goes to the private memory.

### 4. Review shows it, and offers a better answer than Reject

- The header says where the evidence comes from: "Evidence from 1 project:
  acme/internal-service". Filing knows each transcript's project and stores
  it on the candidate.
- For a new core or situational note with single-project evidence, review offers "Make it a
  project note": it sets the kind, `project:` from the evidence and the path, and opens the
  editor. The three notes rejected on 2026-12-11 were valid lessons for their projects and would
  have been kept.

## Build order

1. The session index, its writer and the backfill.
2. Evidence projects stored on candidates at filing, and evidence sessions in rejected files.
3. The memory index in dream and tidy runs, and the prompt rules.
4. Review: the evidence line and "Make it a project note".

Each step is useful alone; step 1 is the base for the rest.

## Open

- Whether the outcome summary should also count rejections by project, so a dream reads "3
  rejected as belonging to acme/internal-service" without opening the index.
- How a session that never got a project key (outside git, outside a dot folder in `$HOME`) shows
  in the index: probably as its top folder label, as transcripts name it.
