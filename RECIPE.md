# git-log

A git history tab for Herdr. Three panels fill the tab: branches on the left, a commit list with a colored lane graph in the middle, the changed files and the message of the selected commit on the right. A help banner sits under them. Commits and files can be sent to a running agent with one button.

![git-log](preview.png)

## What you see

The mod is one pane. Its root is a column: the three panels in a row (they take all the height left), then the help banner. Background is the theme's `background`, text `foreground`, base size 13px.

**Left panel, 230px wide, right border 1px `border`.**
- A 30px row with the repository folder name in semibold 12px. With more than one repository it also shows `n/m ⇄` in `dim` and is clickable.
- A 40px row: a 28px search box (placeholder `Branch or tag`, border 1px `border`, radius 6), a 28px refresh button with a 15px circular-arrow icon, and a 28px `?` button.
- A scrolling tree, rows 24px: `HEAD (Current Branch)`, then groups `Local`, `Remote` (one sub-group per remote, such as `origin`) and `Tags`. Groups show `▾` or `▸` in 10px. The checked-out branch is semibold. The branch used as the log filter has the `selected` background.

**Middle panel, takes the remaining width.**
- Toolbar 40px: a search box (placeholder `Text or hash`), a result count in 11px `dim` when a filter is active, and three buttons 28px high: `Branch ▾`, `User ▾`, `Agent: auto ▾`. A button with a value set shows the value, has an `accent` border and the `selected` background.
- Under the toolbar, only while a message exists, a status strip: 11px, `dim` for success, `ansi1` for errors.
- When two or more commits are selected, a 36px bar on the `raised` background: `N commits selected`, `Copy hashes`, a solid `Ask agent (N)` button 120px wide, `Clear`.
- The commit list, rows 26px, 8px side padding, 8px gap: lane graph, subject (takes the free width, truncated), up to three ref chips (+`+n` in 10px `dim` for more), author (100px, `dim`), time (160px, `dim`) as `mm/dd/yyyy hh:mm AM/PM` in local time with zero padding, and a solid 70px `Ask agent` button.
- The last row, 40px, appears while more commits exist: `N commits loaded` and `Load 500 more` in `accent`.

**Graph cell.** Width is `lanes * 12 + 4` px (at most 12 lanes), 26px high. Each lane is a 1.5px stroke. Lane colors in order: `ansi4`, `ansi2`, `ansi5`, `ansi3`, `ansi6`, `ansi1`, `ansi12`, `ansi10`, reused modulo 8. Each commit has an 8px round dot in its lane color at the middle of the row.

**Ref chips.** 10px text, 1px border and text in the same color, radius 4, 5px side padding. `HEAD` is `accent`. A tag (label without the `tag: ` prefix) is `blocked`. A remote branch (contains `/`) is `ansi4`, falling back to `muted`. Any other is `ansi2`. `HEAD -> main` becomes two chips, `HEAD` and `main`.

**Right panel, 380px wide, left border 1px.**
- A 32px caption in 12px `dim`: `N files changed`, or `No commit selected`.
- A scrolling folder tree, rows 26px. Folders with a single sub-folder and no files fold into one row such as `tools/training-pptx`. A folder row shows `▾` or `▸`, the name, and `N files` in 11px `dim`. A file row shows its status letter (`A` `ansi2`, `D` `ansi1`, other `blocked`), the name, `+n` in `ansi2`, `-n` in `ansi1` (10px, only when above zero) and a 40px solid `Ask` button.
- A 260px message box with a top border: subject in 14px semibold, body in 12px `muted`, then a wrapping line `hash8` (a bordered button with `Copy` in 10px, `Copied` in `ansi2` for 1.5s), author, `<email>` in `accent`, `on mm/dd/yyyy at hh:mm AM/PM`; the ref chips; and `In N branches: a, b, c` in 12px `muted` (first 8 names, then `…`; `HEAD` first when the commit is reachable from HEAD).

**Dropdowns.** A menu opens at 42px from the top and 8px from the right of the middle panel, 240px wide (360px for the agent menu), at most 320px high, `raised` background, 1px `border`, radius 8, rows 26px.

**Help banner.** At least 32px high, `raised` background, top border, 11px `dim`. It starts with `<Panel> keys` in semibold `accent`, then pairs of a key chip (10px, 1px `border`, `foreground` text) and its meaning, then `? hide` and a `✕` button on the right. It wraps on narrow windows.

**Diff pane.** The same mod opened with `props.diff = true` shows one file diff: a 34px title row with `path · hash8`, and the diff below in the app's terminal font at its size. Added lines have an `ansi2` tint (`+"18"` alpha), removed lines an `ansi1` tint, hunk headers sit on `raised` in `dim`. Line numbers are in a gutter.

## How it behaves

**Repository.** The mod has no folder of its own. It takes the working folders of the terminals in the active space, agents first and most recently changed first, adds the space folder, asks `git rev-parse --show-toplevel` for each, and keeps the distinct roots. The first is used. Clicking the repository name cycles through them and resets filters and search.

**Loading.** Refs: `git for-each-ref` over `refs/heads`, `refs/remotes`, `refs/tags` (skipping `*/HEAD`). Log: `git log --topo-order <target> -n <limit>` with fields separated by `\x01` (hash, parents, author, email, unix time, decorations, subject). The target is `--all` or the chosen branch, tag or `HEAD`. The limit starts at 500 and grows by 500. Authors come from `git shortlog -sn <target>`.

**Search and user.** Typing waits 300ms, then adds `-F -i --grep=<text>`. The User menu adds `--author=<name>`. If the text is 4 to 40 hex characters and no user is chosen, `git log -1 <text>^{commit}` also runs and a hit goes first. While either filter is active the graph column is not drawn.

**Selecting a commit.** Five git calls run in parallel: the message, `--name-status -z`, `--numstat -z`, `branch -a --contains`, and `merge-base --is-ancestor <hash> HEAD`. Clicking a file sets the shared selection `{root, on, hash, path}`. If no diff pane has beaten the heartbeat in the last 1.5s, `pane.split {direction: "right", mod: "git-log", props: {diff: true}}` opens one. A live diff pane checks the shared selection every 400ms and reloads when it changes.

**Multi-select.** Click selects one. `Ctrl` or `Cmd`+click toggles a commit. `Shift`+click or `Shift`+arrows select the range from the anchor commit. Changing branch, user or repository clears the set.

**Keyboard.** Keys act on the panel clicked last, and only when no text box has focus. Commits: `↑ ↓`, `PgUp PgDn` (10), `Home End`, `Shift` with those to extend, `Enter` (open the selected file's diff, or the first file), `Ctrl+A`, `Ctrl+C` (full hash, or one per line for several), `Esc` (clear selection). Branches and files: `↑ ↓ PgUp PgDn Home End`, `→` expands, `←` collapses or goes to the parent, `Enter` or `Space` filters by the branch or opens the file or toggles the folder. `Ctrl+F` focuses the commit search, `Esc` in either text box, or `Enter` in the commit search, returns to the list, `?` or `Shift+/` toggles the banner. A moved selection loads its details 120ms after the last key. Reaching the last loaded commit loads the next 500 when no filter is active. No key moves between panels.

**Ask agent.** Target: the agent chosen in the Agent menu, else the focused agent, else the most recently active agent of the current tab, else of the current space. If the target's status is `working` or `blocked`, nothing is sent and the strip says so. Otherwise `hc send <address> <text>` runs. Texts: `Review commit <hash8> in <repo>: run git show <hash>`; `Review <path> in commit <hash8> (<repo>): run git show <hash> -- <path>`; for several commits `Review these N commits in <repo> (newest first): <hash8> "<subject>"; ... Run git show on each.` (at most 20). The strip shows `Sent to <agent> (<space> / <tab>)` for 5 seconds.

**Refresh.** The refresh button reloads everything and spins for at least 600ms. Every 3 seconds, while the app window is active, `for-each-ref` output is compared with the last one and the log reloads when it differs, or when an error is showing. A failure shows `Auto refresh failed: ...` until the next success.

**Copy.** Writes to the clipboard with `cx.write_to_clipboard`.

## Built from

- `mods/git-log/mod.json`: `{"place": "none", "title": "Git", "focusable": true, "palette": [{"title": "Git log", "command": "tab.new", "args": {"mod": "git-log", "name": "Git log"}, "words": "git history graph branches commits"}]}`. The palette entry opens the mod in a new tab. `focusable` lets `pane.go` give it the keyboard, and the mod calls `handle.focus()` on `nextCommand()` returning `"focus"` and on every click.
- `main.js`: one `View` class. `init(props, cx)` branches on `props().diff === true` into the diff pane or the log. It imports `View, div, svg, PathBuilder` from `gpui-kit`; `v_flex, h_flex, InputState, Input, Scrollbar, ScrollHandle, v_virtual_list` from `gpui-base`; `spaces, panes, agents, focused, exec, theme, settings, props, run, nextCommand, window` from `herdr`.
- `graph.js`: `layoutGraph(commits, rowHeight)` takes children-first commits `{hash, parents}` and returns `{rows: [{segs: [[x1, y1, x2, y2, colorIndex]], nodeX, color}], width}`. Lanes hold the hash they wait for. A commit uses the lane waiting for it, or a free lane. Lanes waiting for the same hash join it with a diagonal from the top, its first parent continues in the same lane, other parents get an existing or free lane with a diagonal to the bottom. Lane width 12px, at most 12 lanes.
- `diff.js`: `diffRows`, `diffRow`, `displayColumns`, `rowHeight` (`ceil(size * 1.8)`), `charWidth` (`size * 0.64`). Tabs are padded to 4-column stops.
- `refresh.svg`: a 24px circular arrow, stroke 1.5, `currentColor`, drawn with `svg("mods/git-log/refresh.svg").size(15)`, `.spin(900)` while loading.
- The two views share state through `globalThis[Symbol.for("git-log.v1")]`: `{rev, diff, diffAt, agentPick, helpOpen}`.
- Setup: none. There is no `keys.json`, no layout block, no settings edit and nothing outside `mods/git-log/`. Copy that folder to `~/.config/herdr-app/mods/git-log/` (never over an existing folder), run `herdr-app check` on it, and the palette entry appears by itself. To open it without the palette: `herdr-app do tab.new '{"mod":"git-log","name":"Git log"}'`. If the folder name is taken, rename the folder, the `"mod"` value in `mod.json`, the `mod: "git-log"` in the `pane.split` call in `main.js`, and the `svg("mods/git-log/refresh.svg")` path.
- Programs it runs: `git` (read-only commands only, with `--no-optional-locks -c core.fsmonitor=false`) and `hc send`. No network.
- Timers: a 3s poll on the log view and a 400ms tick on the diff pane, both `cx.timer.every`.

## Watch out

- A virtual list refuses `on_click` inside its row renderer, and the commit rows need click handlers and a button. The commit list is a plain scrolling column. Only the diff pane uses `v_virtual_list`.
- `PathBuilder` calls return a new builder. Reassign: `path = path.move_to(...).line_to(...)`. Dropping the result paints nothing.
- `ScrollHandle.scroll_to_item(i)` counts direct children of the scroll element, so the rows must be its direct children, with no wrapper.
- A mod pane has no folder and the space folder is often a parent of the repositories, so the repository is found from terminal panes. Do not read `focused().cwd` for a mod pane.
- `git for-each-ref` takes `%00` for NUL. `git show --format= -z` output starts with a newline: strip leading newlines before splitting.
- `git log` gets `-F` whenever search or user is set, so `fix(api)` is text. The query goes in `--grep=<text>` as one argument.
- Do not rely on `Tab` or `Alt+digit` for moving between panels: the app uses them.
- The graph is laid out for the whole loaded list. It is skipped while filtering, otherwise lanes end on commits that are not shown. Loading more re-runs `git log -n` with a larger number, never `--skip`.
- The refresh poll misses a detached HEAD that moves without changing a ref. Merge commits show git's combined diff.
- Read-only: the mod never commits, checks out or edits anything.
- Search matches message and hash only.
- `gpui-kit.d.ts` and `jsconfig.json` in the mod folder are written by the app. Do not ship them.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/git-log` passes and `herdr-app status` shows no errors.
- The palette lists **Git log**, and running it opens a tab with three panels and the help banner.
- In a repository with a merge commit, the graph shows a fork and a join with different lane colors and no line that ends mid-list.
- Selecting a commit fills the file tree and the message box. Clicking a file opens a diff pane on the right, and clicking another file updates that pane without opening a second one.
- Typing part of an old commit message in the search box, 600 commits back, finds it. Typing a hash prefix puts that commit first.
- Making a commit in a terminal adds it to the list within about 5 seconds, without a click.
- Pressing `↓` five times moves the selection five commits and the details follow after the last press. `Ctrl+click` on two commits shows the 36px selection bar.
- Ask agent on an idle agent types the request into that terminal. On a working agent it sends nothing and shows the reason.
- Clicking the hash puts the full 40 characters on the clipboard.
