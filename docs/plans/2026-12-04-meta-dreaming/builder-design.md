# Builder: build an approved idea in its own checkout

Written 2026-12-10. Part of [meta-dreaming-plan.md](meta-dreaming-plan.md), stage A of "Closing
the loop".

## Status

All nine steps of the [build order](#build-order) are done, and so is the review loop the first
real build showed was missing (see "Finishing a build" below). Next are more real builds on this
machine. A new session starts here. The paths in the table are as each commit left them;
[docs/architecture.md](../../architecture.md) maps the code after the
[refactor](../2026-12-11-refactor/refactor-plan.md).

### Done

| Step | Commit | Where |
| --- | --- | --- |
| 1. `built` status | `960d7e4` Add the built idea status for /dream-build | `src/format.ts` (`IdeaBuild`), `src/ideas.ts` |
| 2. Target resolution | `760d601` Resolve an idea to the file a build changes | `src/targets.ts` (`resolveTarget`) |
| 3. Worktree | `ef57136` Prepare the worktree a build works in | `src/checkout.ts` (`prepareCheckout`, `useCheckout`) |
| 4. Copy | `19778b1` Build copies for targets outside git, with Apply and Restore | `src/copy.ts`, `src/ideas.ts` |
| 5. Guard | `bc4c98a` Add the builder guard | `src/builder-guard.ts` |
| 6. Settings | `9a1887f` Add the builder settings and resolve its extensions | `src/config.ts` (`config.builder`), `src/settings.ts`, `src/builder-extensions.ts` |
| 6. Settings | `a4584b4` Let the builder use the dream worker's extensions | `src/settings.ts` |
| 7. Worker | `f2f439d` Move the worker process into its own module | `src/worker.ts` (`spawnPi`) |
| 8. Build run | `25f990e`, `fd24b76`, `dded969`, `b452602` | `src/build.ts` (`startBuild`), `src/build-check.ts`, `src/lock.ts`, `src/prompt.ts` (`builderPrompt`), `src/builder-extensions.ts` (`buildInstallers`), `src/ideas.ts` (`markBuilt`, `markBuildFailed`) |
| 9. `/dream-build` | `8d51249` Add /dream-build with progress and a review that finishes the work, `a6fef4b` List every open idea in /dream-build with what to do | `src/build-command.ts`, `src/build-folders.ts`, `src/completions.ts` (`buildCompletions`), `src/builder-extensions.ts` (`cacheUpdates`, `updateCache`), `src/extension.ts` |
| Review loop | `60a1d60` Read a worker's progress from pi's JSON mode, `fdb6859` Land a worktree build in the user's checkout with a three-way merge, `8d51249` | `src/build-review.ts`, `src/land.ts`, `src/build-progress.ts`, `src/worker.ts` (JSON mode), `src/build.ts` (`reviseBuild`) |

### Finishing a build

The first real build (`rule1-no-stash-red-green-copies`) left its change in a worktree with no way
to finish: `/dream-build` only started builds, showed a status line, and a worktree build could only
be marked done or discarded. Now:

- `/dream-build` lists the running build, the built ideas waiting for review, the buildable ideas,
  and done builds whose folder still exists. `/dream-build <slug>` opens a built or done idea's
  review and starts an open one. `/dream-ideas` opens the same review for a built idea.
- The builder runs with `--mode json`; pi-dream reads its events (checked with a real run: one
  `tool_execution_start` per tool call, the final reply in the last assistant `message_end`). A
  widget shows the phase, the time and the last three tool calls; `summary.md` is the final reply
  alone, `worker-N.jsonl` the events and `worker-N.stderr.log` pi's stderr.
- A finished build opens its review when the session is idle (`ctx.isIdle()`); otherwise the
  notice names `/dream-build <slug>`.
- The review offers the diff (in pi's editor dialog, read only), Land, Ask for changes, Mark as
  done and Discard. A done build offers the diff and Clean up now.
- Land merges a worktree build into the user's checkout as uncommitted edits, per file with
  `git merge-file` against the build's base. `git apply --3way` was tried first and refuses any
  file with uncommitted edits ("does not match index"). A conflict writes nothing; the user can
  choose to land with conflict markers. Checked on a clone of the dotfiles with the real Rule 1
  build: the Rule 1 hunks merged, the revision history conflicted, because the user's Rule 3 and
  Rule 10 entries and the build's entry were all added at its top. The idea's build gets
  `applied: true`, and an `applied` event.
- Ask for changes runs `reviseBuild`: up to two more rounds in the same checkout, the first with
  the user's note, then the check; the idea stays built with a `revised` event. A failed extra round
  leaves the build as it was.
- Discard offers to remove the build right away (worktree, branch, folder); Clean up now does the
  same for a done build. Pruning still keeps the branch.
- The dialog before a build notes uncommitted edits to the target in the user's checkout. It is a
  menu (Build it, Show the idea, Cancel) with the first line of the idea's Change; Show the idea
  opens the idea and its related ideas read-only and returns to the dialog.
- A folder outside git whose target file is a symlink into a repository, at the same place in a
  folder there, builds in that repository. On this machine `~/.pi/agent/skills/work-report/` is a
  plain folder of per-file symlinks into the dotfiles, so it built a copy; it now resolves to
  `dotfiles/tag-pi/pi/agent/skills/work-report` (checked with `resolveTarget` on the real path).
- The builder prompt tells it to skip a part of the idea whose premise does not hold and say why;
  the Rule 1 build invented a "Fixup batching" rule for text the file never had.

### How step 9 settled its points

- `/dream-build` takes the build lock first, then lists the open ideas whose target resolves; the
  others are left out, and their reasons shown only when none can be built or a named slug cannot.
- Completions offer open ideas for the user's own tooling that change a file, a cheap filter;
  the picker and the run resolve the target for real.
- `--in` with `--base` is refused: `--in` builds on the HEAD of the user's checkout.
- The dialog shows the real branch (`freeBranch`), the base as a short hash, the check, finish,
  limits, extensions, model and thinking with their source, the related ideas, and the cache's
  updates when pi's check (`checkForAvailableUpdates` over the cache, at most 10 seconds) has
  answered by then; it never waits for it.
- `/dream-build update` runs `pi update --extensions` with the cache as `PI_CODING_AGENT_DIR`,
  under the build lock, its output in `<dreamDir>/extensions/update.log`. Checked by hand: the
  check found `is-number` after its installed version was set back to 1.0.0, and the update
  brought it to 7.0.0.
- `builder.keepBuilds` (default 20) prunes the oldest build folders before a build, except those
  of ideas still built. A pruned worktree is removed with `git worktree remove --force`; its
  branch stays.
- A second `/dream-build` in the same session while the first is in its dialog hears "a build is
  already starting in this session", not "another pi process".

### Next

- Add `git-root-protection` to `builder.extensions` and a `builder.checks` entry for the dotfiles
  (`node --test tag-pi/pi/agent/extensions/tests/`).
- Finish the Rule 1 build in its review: land it with markers and resolve the history entries, or
  ask for changes without the "Fixup batching" paragraph first. Then build
  `work-report-verify-source-claims`.
- With the next real builds, check the points below.

### How step 8 settled the open points

- A check that fails in both rounds still marks the idea `built`, with `check: failed` and nothing
  landed, so the user can look at the work. Only a worker that crashes, times out or is cancelled,
  and a build that changed nothing, leave the idea `open` with the reason and a `failed` event.
- A build that cannot start (a bad `--base`, `--in` that is not a work tree, a context file that
  cannot be read, an extension that will not install) leaves the idea untouched and logs no event.
  Its build folder is removed unless it holds an `install.log`.
- A worktree counts as landed when HEAD moved past the base and nothing is left uncommitted, by the
  worker or by pi-dream.
- The guard's variables are always set (`PI_DREAM_BUILD_BASH=0` or `1`, `GIT=read` or `full`,
  `GH=0` or `1`), so a value inherited from the parent cannot lift a limit.
- `builder.timeoutMinutes` limits each worker round and each check, not the whole build.
- The build folder holds `run.json`, `prompt.md`, `worker-1.log`, `check-1.log`, `worker-2.log`
  and `check-2.log` for a second round, `install.log` when the cache installed something,
  `summary.md`, `commit-message.txt` when pi-dream committed, and for a copy `original/`,
  `checkout/` and `change.diff`.
- The commit message is the text after the reply's last `## Commit message` heading, without
  fences; the idea's title when there is none.
- A copy of a single file, such as the user's `AGENTS.md`, never gives that file to the builder as
  the repository's rules.
- The check runs in its own process group, so stopping it stops what it started.
- The cache installs with `pi install <source>` in a child process with
  `PI_CODING_AGENT_DIR=<dreamDir>/extensions`, its output in `install.log`. The user's
  `npmCommand` is copied into the cache's `settings.json` first. Checked by hand: pi installs
  `npm:is-number` into `<cache>/npm/node_modules`, and the cache lookup finds it there.

### Not verified yet

- `--tools '*'` turning on extension tools, and MCP staying off without `builtin:mcp`: both come
  from pi's `docs/cli.md`. The first real build should list the builder's tools.
- `resolveTarget` on real ideas: the picker now shows it. The three owned ideas on this machine
  should resolve to `AGENTS.md`, the work-report skill folder and the pi-dream checkout (through
  the package name `@felixoid/pi-dream`).
- The builder guard has not been seen refusing a call in a real run.
- The review loop (JSON mode progress, Land, Ask for changes) has run only against the fake
  worker; landing alone was checked on the real Rule 1 build, against a clone.
- The Rule 1 build ran before JSON mode, so its `summary.md` is the old log, stderr included.
- A copy of a package folder has no `node_modules`; its check fails unless the worker installs
  them, which it cannot do with bash off.

## Goal

`/dream-build` takes one open idea for the user's own tooling, makes a checkout of its target, runs
a `pi` worker in it to make the change, runs the checks, and records the result in the idea file.
A target in a git repository gets a worktree; any other target gets a copy in the build folder. The
user reviews and closes the idea. pi-dream itself never pushes or posts; the builder does only as
far as `builder.git` and `builder.gh` allow.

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
  - pi-dream's builder prompt: build the approved idea, do not wait for approval, commit, push or
    post only as far as `builder.git` and `builder.gh` allow, set up whatever environment the
    change needs and leave the checkout clean, add a test for changed behavior when the target has
    tests, and end with what changed, how it was checked and a suggested commit message;
  - the repository's own `AGENTS.md` or `CLAUDE.md` from the checkout root;
  - the files in `builder.contextFiles`, for the user's own style or rules;
  - the idea's Problem, Change and Check, and other open ideas for the same target and name.
- Tools: every tool of what it loads (`--tools '*'`, with `--exclude-tools bash` when bash is
  off): pi's built-ins and the tools of `builder.extensions`. pi-dream's builder guard keeps edit
  and write inside the checkout. In bash it follows two settings:
  - `builder.git`: `read` (default) allows status, diff, log, show, grep, ls-files, blame and
    rev-parse; `full` allows any git command;
  - `builder.gh`: `false` (default) refuses `gh`; `true` allows it.
- The git filter is best effort: it reads the command's words, so `sh -c` or an alias gets past
  it. The fence for bash is the user's own protection extension, loaded through
  `builder.extensions`.
- `builder.bash: false` drops bash, for users without such a fence. The worker then cannot run the
  check or set up an environment; pi-dream's check rounds give it the output.
- It loads `workerExtensions` first, so the providers the dream worker gets work for the builder
  too, then `builder.extensions`, without duplicates (`--no-extensions` plus `-e` for each); the
  rest of the user's extensions stay out. A `builder.extensions` entry is resolved when a build
  starts:
  - a package source (`npm:`, `git:`, a URL) the user installed in pi: the copy in their agent
    dir, found with pi's own `DefaultPackageManager`;
  - any other package source: a shared cache in `<dreamDir>/extensions/`, installed there on first
    use with pi's package manager and in-memory settings, so pi's `settings.json` never changes;
  - a path or `builtin:<name>`: as it is. MCP is the built-in `builtin:mcp`, and `codemode`
    servers also need `builtin:codemode`; without them the builder has no MCP tools.
- A loaded extension reads its own settings from the user's agent dir as usual: pi-github's
  `writes: confirm` refuses every write, because the builder has no UI to ask.
- pi runs npm with inherited output, which would draw over pi's screen, so the build installs into
  the cache from a child process whose output goes to the build log.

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
- With `builder.git: full` the worker may commit on the build branch itself; pi-dream then commits
  only what is left uncommitted, and the build counts as committed when the branch moved past the
  base.
- The worker's reply is saved as `summary.md` in the build folder.

## Idea lifecycle and outcomes

- New status `built`, with `build:` fields: kind (worktree or copy), the build folder, checkout,
  the live target for a copy, repo, branch and base for a worktree, check (passed, failed or none),
  landed (true or false), date.
- A build whose worker fails, times out or is cancelled, or that changed nothing, leaves the idea
  `open` with the reason. A check that fails twice still makes it `built`, with `check: failed`.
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
    "git": "read",
    "gh": false,
    "finish": "leave",
    "checks": { "~/src/repo": "make test" },
    "timeoutMinutes": 30
  }
  ```

  The model and thinking level default to the session's and pi's, as the dream's do; they do not
  inherit the dream's, which may be a cheaper model.
- Build folders live in `<dreamDir>/builds/<id>/` (run.json, prompt.md, worker-N.log,
  check-N.log, summary.md, checkout, and for a copy original and change.diff). `keepBuilds` of
  them stay; older ones go when a build starts, except those of ideas still built.

## Testing pi-dream

- `prepareCheckout` against a real temporary git repository: branch and worktree, base, a taken
  branch, `--in` with a work tree and with a plain folder.
- The copy: a target behind a symlink, `change.diff`, Apply, Apply after the live file changed,
  Restore.
- The builder guard: edit or write outside the checkout, `git commit`, `git push` and `gh` refused,
  `git diff` allowed, bash off, and `builder.git: full` and `builder.gh: true` each lifting its
  limit.
- End to end with the fake `pi` from the dream tests: the check passes, fails once, fails twice;
  leave and commit for a worktree and a copy; the idea file and outcome events after each.
- Settings: the `builder` submenu saves a nested section; `builder.extensions` resolves an
  installed package from the agent dir, installs another once into the cache, and passes paths
  and built-ins through.

## Build order

Each step passes `npm run check` on its own.

1. The `built` status and `build:` fields; `/dream-ideas` Mark as done and Discard for a built idea;
   `dream_idea_done` accepts it.
2. Target resolution: an idea to its file, following symlinks, and whether a git work tree holds it.
3. `prepareCheckout` for a worktree.
4. The copy: `original/`, `checkout/`, `change.diff`, Apply and Restore, also in `/dream-ideas`.
5. The builder guard.
6. The `builder` settings section and its submenu, and resolving `builder.extensions`.
7. `spawnWorker` takes its tools, guard, environment and working directory from the caller; the
   dream does not change.
8. The build run: lock, worker, check, two rounds, leave or commit, the build folder, the idea
   marked `built`, outcome events.
9. `/dream-build`: picker, completions, confirm dialog, flags, cancel, refused arguments, README.

## Not in this slice

- The idle trigger, duplicate detection and merge proposals.
- Upstream ideas: drafts and local workarounds.
- `git clone`, for an owned target without a local checkout; no such target exists yet.
- A tool that lets a regular session ask for a checkout.
