# Builder: build an approved idea in its own checkout

Status: design, not started. Written 2026-12-10. Part of
[meta-dreaming-plan.md](meta-dreaming-plan.md), stage A of "Closing the loop".

## Goal

`/dream-build` takes one open idea for the user's own code, makes a git worktree of its
repository, runs a `pi` worker in it to make the change, runs the checks, and records the result in
the idea file. The user reviews and closes the idea. pi-dream never pushes or posts.

## Prerequisite: settings.json

The settings move from `<dream dir>/config.json` to `<dream dir>/settings.json`, the name pi uses
and the code already uses (`src/settings.ts`, the "pi-dream settings" menu). When only
`config.json` exists, pi-dream renames it and says so once. `/dream settings` is an alias of
`/dream config`. Its own commit, before the builder.

## Flow

1. `/dream-build` lists the open ideas whose target resolves to a git repository; type to filter.
   With a slug it takes that idea.
2. pi-dream resolves the target to a file through the tooling inventory, follows symlinks, and
   finds the file's git root. An idea without one is not offered.
3. A confirm dialog shows the idea, repository, branch, base, model, thinking level and check.
4. pi-dream makes the checkout, and the builder worker runs in the background in it.
5. pi-dream runs the check. On a failure the worker gets the failing output for one more round;
   two rounds at most.
6. pi-dream finishes the build (leave or commit, below) and marks the idea `built`.

## Checkout

- `prepareCheckout`, a plain function: `git -C <repo> worktree add -b dream/<slug>
  <dreamDir>/builds/<id>/checkout <base>`. The base is HEAD unless `--base <ref>` says otherwise.
- `--in <dir>` builds in a checkout the user prepared; it must be a git work tree.
- A `node_modules` folder in the main checkout is linked into the worktree, so a check can run
  offline. A lockfile change then shows up as a failing check.
- The worker starts with the checkout as its working directory: pi's tools resolve paths from
  there, and so does any protection extension the user loads.

## The builder worker

- Its own context, never the user's `AGENTS.md`: personal rules can forbid what the builder must
  do (edit without a planning round, work on a branch the user did not make). The worker runs with
  `--no-context-files` and gets:
  - pi-dream's builder prompt: build the approved idea, do not wait for approval, never commit,
    push or post, add a test for changed behavior when the repository has tests, and end with
    what changed, how it was checked and a suggested commit message;
  - the repository's own `AGENTS.md` or `CLAUDE.md` from the checkout root;
  - the files in `builder.contextFiles`, for the user's own style or rules;
  - the idea's Problem, Change and Check, and other open ideas for the same target and name.
- Tools: read, grep, find, ls, edit, write. pi-dream's builder guard keeps edit and write inside the
  checkout.
- `builder.bash` (off by default) adds bash, for users with their own fence such as a protection
  extension in `builder.extensions`. The guard still refuses `git` other than status, diff, log,
  show, grep, ls-files and blame, and refuses `gh`. Without bash the worker cannot run the check
  itself; pi-dream's check rounds give it the output.
- `builder.extensions` lists the extensions it loads (`--no-extensions` plus `-e` for each). The
  rest of the user's extensions stay out, so there is no tool to post with.

## Checks

- `builder.checks` maps a repository root to a command.
- Without an entry, a `package.json` with a `check` script, else a `test` script, runs it with npm.
- Otherwise the check is `none`, and the idea file says so.
- pi-dream runs the check after the worker exits and records that result, never the worker's claim.

## Finishing

- `builder.finish: leave` (default): the change stays uncommitted in the worktree.
- `builder.finish: commit`: after a passing check (or `none`), pi-dream commits on the build branch
  with the summary's message and the user's git config. A failing check never commits. When the
  commit fails (signing that needs a prompt, a hook), the change stays uncommitted and the result
  says why.
- The worker's reply is saved as `summary.md` in the build folder.

## Idea lifecycle and outcomes

- New status `built`, with `build:` fields: checkout, branch, base, check (passed, failed or none),
  committed (true or false), date.
- A build that fails twice, times out or is cancelled leaves the idea `open` with the reason.
- `/dream-ideas` on a built idea shows the checkout and summary, and offers Mark as done or
  Discard with a reason (back to `open`). The worktree, branch and build folder stay; pi-dream
  shows the cleanup commands and runs none.
- Outcome events with `source: "build"`: `built`, `failed` and `discarded`, each with its reason.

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
    "bash": false,
    "finish": "leave",
    "checks": { "~/src/repo": "make test" },
    "timeoutMinutes": 30
  }
  ```

  The model and thinking level default to the session's and pi's, as the dream's do; they do not
  inherit the dream's, which may be a cheaper model.
- Build folders live in `<dreamDir>/builds/<id>/` (run.json, worker.log, check.log, summary.md,
  checkout) and are not pruned.

## Testing pi-dream

- `prepareCheckout` against a real temporary git repository: branch and worktree, base, linked
  `node_modules`, `--in` with a work tree and with a plain folder.
- The builder guard: edit or write outside the checkout, bash off, and with bash on `git commit`,
  `git push`, `gh` refused and `git diff` allowed.
- End to end with the fake `pi` from the dream tests: the check passes, fails once, fails twice;
  leave and commit; the idea file and outcome events after each.
- Settings: the `builder` submenu saves a nested section; `config.json` is renamed once.

## Not in this slice

- The idle trigger, duplicate detection and merge proposals.
- Upstream ideas: drafts and local workarounds.
- The worker committing on its own (stage B).
- `git clone`, for an owned target without a local checkout; no such target exists yet.
- A tool that lets a regular session ask for a checkout.
