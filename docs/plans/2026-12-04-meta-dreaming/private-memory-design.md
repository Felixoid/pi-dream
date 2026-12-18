# Private memory: lessons from private work never leave this host

Written 2026-12-11. Part of [meta-dreaming-plan.md](meta-dreaming-plan.md).

## Status

Built on 2026-12-11, all six steps, tested against fake workers.

Moved on the real memory on 2026-12-18, by a one-off script calling `moveToPrivate` and
`moveOutcomes`, the code `/dream config` uses, with `privatePaths` set to the folder of work
checkouts and `publicPaths` to two public checkouts in it, and a full copy of the shared memory in
`<dream dir>/mem.bak` first. Moved: 4 project notes about work repositories, 3 ideas naming internal
tools, 5 rejected files, and 14 outcome events. Afterwards the shared memory names none of those
tools, `/dream-ideas` lists the three ideas under `private/ideas/`, and a session in a work
repository loads the private project notes. Found on the way:

- The planner's defaults missed the three ideas: they cite private sessions, but ideas start as
  "keep", and only their text says they are about internal tools.
- `moveOutcomes` matches events by the moved file's slug, so it missed the review event of the
  tidy proposal that revised one of the moved ideas; that one line was moved by hand.
- Left for the user: purge the old copies from Nextcloud's versions and trash, and delete
  `mem.bak` once the result holds.

Two changes from the text below, after a read-only plan of the move on the real memory put 21
files in "move without asking", most of them general notes and ideas about the user's own tools:

- The move takes without asking only candidates and rejected files citing private sessions (their
  evidence describes the work) and project notes from private sessions only. Every other file
  citing a private session goes into one editable list of `move` and `keep` lines: general notes
  and ideas start as `keep`, project notes as `move`.
- Review offers Approve to shared first for a private general note or idea, and Approve first for
  a private project note.

## Why

The memory root is a symlink into Nextcloud, so everything a dream files syncs. By 2026-12-11 it
held 4 project notes naming work repositories (a private one among them) and their internal
workflows, 3 ideas about internal tools, and candidates and rejected files whose evidence
paraphrases work sessions. No secret reached it, but repository names and methods from private work
did. All of it traces back to sessions started under the folder of work checkouts, `~/work/` here.

## Which sessions are private

Two settings in `settings.json`, which lives in the dream dir and never syncs:

```json
"privatePaths": ["~/work"],
"publicPaths": [
  "~/work/oss",
  "~/work/oss-fork",
  "~/work/oss-worktree"
]
```

- A session is private when the `cwd` in its header, through symlinks, sits inside a private path,
  unless a more specific public path holds it too. The most specific match decides; a session
  outside both lists is shared, as today.
- Paths are more reliable than project keys: one folder covers an organization, and a checkout
  without a remote still counts.
- What paths cannot see: a session started in `~` or `~/.pi` that dealt with private work, and a
  session in a public checkout that touched internal systems. The README says so.

## Two memories

- The shared memory stays where it is (`PI_DREAM_MEMORY`, or `<dream dir>/memory`).
- The private memory is `privateMemory` in `settings.json`, else `<dream dir>/private-memory`;
  `PI_DREAM_PRIVATE_MEMORY` overrides both, as `PI_DREAM_MEMORY` does for the shared one. It has
  the same layout. pi-dream refuses a private memory inside the shared one, or the shared one
  inside it, as it refuses a run folder there; it cannot tell whether some other folder syncs, so
  the README warns.
- Every path pi-dream shows or stores names its memory: `notes/core/x.md` is shared,
  `private/notes/core/x.md` is private. Candidates, ideas' build fields, outcome subjects,
  `dream_idea_done` and the workers' snapshots all use this form, so a path never needs its root
  beside it.

## What goes where

- Filing: a candidate that cites at least one private session, or a tidy candidate with a private
  file in its basis, is filed in `private/candidates/<host>/`. Everything else is filed as today.
- Review lists both memories' candidates, oldest first; a private one says
  `private: cites sessions under ~/work`.
- Approving a private candidate writes into the private memory: a new note, a new idea, a merge's
  result. "Approve to shared" writes a new note or idea into the shared memory instead, for a
  general lesson; the note keeps its `seen` lines (host, date, session ID), and the paraphrased
  evidence is never copied, since it stays in the private candidate's rejected or approved record.
- A private candidate may act on a shared note. A `support` only adds `seen` lines and goes
  ahead. A `revise`, `merge` or `retire` of a shared note shows "rewrites a shared note from
  private sessions" and asks before writing.
- Rejecting a private candidate files it in `private/rejected/`; its outcome event goes to
  `private/outcomes/<host>.jsonl`. The outcome summary a worker gets reads both.

## Readers

- Sessions load core and situational notes from both memories, and project notes from both for
  the current project; the index names each note by its real path.
- A dream or tidy copies the private memory into the run folder under `private/`, next to the
  shared copy, and its prompt says what the prefix means. Transcripts from private sessions are
  marked private in their header and in the prompt's list.
- `/dream-ideas`, `/dream-build` and `dream_idea_done` work on ideas from both memories; a
  private idea's build is private like the idea.

## Moving what is already shared

A step in `/dream config`: "Move private content to the private memory". It classifies by the
sessions in `seen` lines and evidence, using the session files on this host:

- moved without asking: project notes, ideas, candidates and rejected files whose sessions are
  all private, which covers the 7 files above, and their outcome events;
- listed for a decision, one by one (move, keep shared, skip): general notes whose sessions mix
  private and shared, and anything citing a session this host does not have;
- the dialog reminds the user to purge the old copies from Nextcloud's versions and trash, which
  pi-dream cannot reach.

## The session index

Once the private memory exists, the session index from the outcomes discussion goes there:
`private/sessions/<host>.jsonl`, one line per dreamed session with its date, project key and
whether it was private. The memory index a worker gets (which projects stand behind each note's
`seen` lines) and the review line "evidence from 1 project" come from it. That is its own step,
after this design.

## Build order

1. Settings: `privatePaths`, `publicPaths`, `privateMemory` and `PI_DREAM_PRIVATE_MEMORY`, the
   most-specific-match rule, and their place in `/dream config`.
2. Paths: the `private/` prefix in path validation and resolution, and a store that reads and
   writes either memory by path.
3. Loading: sessions read notes from both memories.
4. Dream and tidy: the private snapshot under `private/`, private transcripts marked, filing by
   evidence and basis, outcomes by candidate.
5. Review, ideas and builds over both memories; Approve to shared; the warning on shared notes.
6. The move in `/dream config`.

## Not in this slice

- The session index and the memory index (above).
- Syncing a private memory between this user's own hosts by some other channel.
- Detecting private work in sessions outside the listed paths.
