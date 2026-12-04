# Meta-dreaming: a dream that learns from its own outcomes

Status: idea, not started. Written 2026-12-04.

## Why

A dream already sees `rejected/`, but only to avoid proposing the same thing twice. It never learns
how its proposals fared: which kinds you approve, which you reject and why, what you change before
approving. Pi-dream is listed in the tooling inventory as "yours", so a dream can already propose
ideas for pi-dream itself, but only from session friction, not from its own track record.

## Signals

- Review outcomes: approved, rejected with a reason, approved after an edit (and what changed),
  skipped again and again.
- Filing outcomes: candidates dropped at filing, with the reason (bad citation, copied text,
  unknown project, over the limit).
- Ideas: done or dropped, and whether the friction stopped after a done idea.
- Run records: coverage and the skipped friction groups from each `worker.log`.

## Layers, cheapest first

### 1. Outcome log (do first)

- Review and filing append one JSON line per event to `memory/outcomes/<host>.jsonl`: date, action,
  note kind or idea target, outcome, reason, whether it was edited, and a rough edit summary
  (shorter, kind changed, `when` line rewritten).
- One file per host, so synced hosts never write the same file.
- The dream gives the worker `context/outcomes.md`: a short summary of recent outcomes with the
  rejection reasons grouped, for example "situational notes: 7 proposed, 3 rejected as too niche".
- Show reasons and patterns, not an acceptance score, so the worker calibrates instead of chasing
  approval.

### 2. Self-ideas (when the log shows a pattern)

- A new idea target, `dream`: the worker proposes changes to its own prompts or defaults, citing
  outcome patterns, for example "the last 5 rejections say too niche; raise the bar for
  situational notes".
- `/dream ideas`, "Work on it": a normal session edits pi-dream's source under the usual rules
  (plan first, the user commits). The change is code, versioned and visible.
- Needs a second evidence type: outcome events instead of transcript entries.

### 3. Dream notes (decide after 50 to 100 outcomes)

- A note kind `dream` in `notes/dream/`, loaded into the dream worker's prompt the way core notes
  are loaded into sessions, for example "a lesson needs two sessions unless the incident was costly".
- Proposed, reviewed, supported and retired like any note, so every rule the dream follows was
  approved by the user.
- Improves the dream without code changes.

## Risks

- Optimizing for approval: a worker that sees acceptance rates may propose only safe, generic
  notes. Keep the summary about reasons, never a rate to beat.
- Too little data: about 25 reviewed proposals so far, most rejection reasons one word. Layers 2 and
  3 need volume; layer 1 starts collecting it.
- A feedback loop on its own prompt: every change still passes review, and layer 2 keeps changes
  in versioned code.
- Evidence format: dream notes and dream ideas cite review events, so filing must validate a second
  kind of citation.

## Open questions

- Should a rejection reason be required to be longer than one word, or offered as a short pick
  list (too niche, belongs to a project, outdated, duplicate, wrong), so the log groups cleanly?
- Should an approval after an edit record the diff itself, or only the summary?
