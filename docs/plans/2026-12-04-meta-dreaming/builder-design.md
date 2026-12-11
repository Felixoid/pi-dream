# Builder: build an approved idea in its own checkout

Status: design, not started. Written 2026-12-10. Part of
[meta-dreaming-plan.md](meta-dreaming-plan.md), stage A of "Closing the loop".

## Goal

`/dream-build` takes one open idea for the user's own tooling, makes a checkout of its target, runs
a `pi` worker in it to make the change, runs the checks, and records the result in the idea file.
A target in a git repository gets a worktree; any other target gets a copy in the build folder. The
user reviews and closes the idea. pi-dream never pushes or posts.

## Prerequisite: settings.json (done)

The settings moved from `<dream dir>/config.json` to `<dream dir>/settings.json`, the name pi uses
and the code already used (`src/settings.ts`, the "pi-dream settings" menu). Session start renames
an old `config.json` and says so; `/dream settings` is an alias of `/dream config`.

## Flow

1. `/dream-build` lists the open ideas that are not upstream and whose target resolves to a file;
   type to filter. With a slug it takes that idea.
2. pi-dream resolves the target to a file through the tooling inventory and follows symlinks. A file
   inside a git work tree gets a worktree, any other a copy.
3. A confirm dialog shows the idea, the target, the checkout kind (with branch and base for a
   worktree), model, thinking level and check.
4. pi-dream makes the checkout, and the builder worker runs in the background in it.
5. pi-dream runs the check. On a failure the worker gets the failing output for one more round;
   two rounds at most.
6. pi-dream finishes the build (leave or commit, below) and marks the idea `built`.

## Checkout

The worker starts with the checkout as its working directory: pi's tools resolve paths from there,
and so does any protection extension the user loads.

### Worktree, for a target in a git repository

- `prepareCheckout`, a plain function: `git -C <repo> worktree add -b dream/<slug>
  <dreamDir>/builds/<id>/checkout <base>`. The base is HEAD unless `--base <ref>` says otherwise.
- A discarded build keeps its branch, so when `dream/<slug>` is taken the branch is
  `dream/<slug>-2`, then `-3`.
- `--in <dir>` builds in a checkout the user prepared; it must be a git work tree.

### Copy, for any other target

- pi-dream copies the target into `<dreamDir>/builds/<id>/original/` and
  `<dreamDir>/builds/<id>/checkout/`, following symlinks to the real files: a skill's folder, an
  extension's file or package folder, an `AGENTS.md` file. A folder's contents become the
  checkout root; `.git` and `node_modules` are not copied, and Apply never writes them.
- `original/` is the backup and the base of `change.diff`, one `git diff --no-index` per file
  Apply would write or delete, saved next to `summary.md`.
- Apply writes the changed files over the live ones, through symlinks, and deletes the ones the
  build deleted. It first checks that each of those live files still matches `original/`; when
  one doesn't, it writes nothing and names it.
- Restore does the same the other way round: the live files must still match `checkout/`, so an
  edit made after Apply is never overwritten.

## The builder worker

- Its own context, never the user's `AGENTS.md`: personal rules can forbid what the builder must
  do (edit without a planning round, work on a branch the user did not make). The worker runs with
  `--no-context-files` and gets:
  - pi-dream's builder prompt: build the approved idea, do not wait for approval, never commit,
    push or post, set up whatever environment the change needs and leave the checkout clean, add a
    test for changed behavior when the target has tests, and end with what changed, how it was
    checked and a suggested commit message;
  - the repository's own `AGENTS.md` or `CLAUDE.md` from the checkout root;
  - the files in `builder.contextFiles`, for the user's own style or rules;
  - the idea's Problem, Change and Check, and other open ideas for the same target and name.
- Tools: read, grep, find, ls, edit, write and bash. pi-dream's builder guard keeps edit and write
  inside the checkout, refuses `gh`, and refuses `git` other than status, diff, log, show, grep,
  ls-files and blame.
- The git filter is best effort: it reads the command's words, so `sh -c` or an alias gets past
  it. The fence for bash is the user's own protection extension, loaded through
  `builder.extensions`.
- `builder.bash: false` drops bash, for users without such a fence. The worker then cannot run the
  check or set up an environment; pi-dream's check rounds give it the output.
- `builder.extensions` lists the extensions it loads (`--no-extensions` plus `-e` for each). The
  rest of the user's extensions stay out, so there is no tool to post with.

## Checks

- `builder.checks` maps a repository root or a target folder to a command.
- Without an entry, a `package.json` with a `check` script, else a `test` script, runs it with npm.
- Otherwise the check is `none`, and the idea file says so.
- pi-dream runs the check after the worker exits and records that result, never the worker's claim.

## Finishing

- `builder.finish: leave` (default): the change waits for the user. In a worktree it stays
  uncommitted; in a copy it waits for Apply in `/dream-ideas`.
- `builder.finish: commit`: after a passing check (or `none`), pi-dream lands the change. In a
  worktree it commits on the build branch with the summary's message and the user's git config. In
  a copy it applies the change to the live files. A failing check never lands anything. When the
  commit or apply fails (signing that needs a prompt, a hook, live files that changed), the change
  waits as with `leave` and the result says why.
- The worker's reply is saved as `summary.md` in the build folder.

## Idea lifecycle and outcomes

- New status `built`, with `build:` fields: kind (worktree or copy), the build folder, checkout,
  the live target for a copy, repo, branch and base for a worktree, check (passed, failed or none),
  landed (true or false), date.
- A build that fails twice, times out or is cancelled leaves the idea `open` with the reason.
- `/dream-ideas` on a built idea shows the checkout and summary, and offers Mark as done or
  Discard with a reason (back to `open`). A copy also offers Apply, or Restore once applied;
  discarding an applied copy restores first. The worktree, branch and build folder stay; pi-dream
  shows the cleanup commands and runs none.
- Outcome events with `source: "build"`: `built`, `failed`, `applied`, `restored` and `discarded`,
  each with its reason.

## Command and settings

- `/dream-build [<slug>] [--in <dir>] [--base <ref>] [--model provider/model] [--thinking level]`
  and `/dream-build cancel`. Completions list the buildable slugs; unknown arguments are refused.
- One build at a time under its own lock; a dream and a build can run together.
- A `builder` section in `settings.json`, with its own submenu in `/dream config`:

  ```json
  "builder": {
    "model": "provider/model",
    "thinking": "medium",
    "extensions": [],
    "contextFiles": [],
    "bash": true,
    "finish": "leave",
    "checks": { "~/src/repo": "make test" },
    "timeoutMinutes": 30
  }
  ```

  The model and thinking level default to the session's and pi's, as the dream's do; they do not
  inherit the dream's, which may be a cheaper model.
- Build folders live in `<dreamDir>/builds/<id>/` (run.json, worker.log, check.log, summary.md,
  checkout, and for a copy original and change.diff) and are not pruned.

## Testing pi-dream

- `prepareCheckout` against a real temporary git repository: branch and worktree, base, a taken
  branch, `--in` with a work tree and with a plain folder.
- The copy: a target behind a symlink, `change.diff`, Apply, Apply after the live file changed,
  Restore.
- The builder guard: edit or write outside the checkout, `git commit`, `git push` and `gh` refused,
  `git diff` allowed, bash off.
- End to end with the fake `pi` from the dream tests: the check passes, fails once, fails twice;
  leave and commit for a worktree and a copy; the idea file and outcome events after each.
- Settings: the `builder` submenu saves a nested section.

## Build order

Each step passes `npm run check` on its own.

1. The `built` status and `build:` fields; `/dream-ideas` Mark as done and Discard for a built idea;
   `dream_idea_done` accepts it.
2. Target resolution: an idea to its file, following symlinks, and whether a git work tree holds it.
3. `prepareCheckout` for a worktree.
4. The copy: `original/`, `checkout/`, `change.diff`, Apply and Restore, also in `/dream-ideas`.
5. The builder guard.
6. The `builder` settings section and its submenu.
7. `spawnWorker` takes its tools, guard, environment and working directory from the caller; the
   dream does not change.
8. The build run: lock, worker, check, two rounds, leave or commit, the build folder, the idea
   marked `built`, outcome events.
9. `/dream-build`: picker, completions, confirm dialog, flags, cancel, refused arguments, README.

## Not in this slice

- The idle trigger, duplicate detection and merge proposals.
- Upstream ideas: drafts and local workarounds.
- The worker committing on its own (stage B).
- `git clone`, for an owned target without a local checkout; no such target exists yet.
- A tool that lets a regular session ask for a checkout.
