# git-log

A git history view for the [Herdr](https://herdr.dev) desktop app. It opens as its own tab with three panels: branches, commits with a lane graph, and the files and message of the selected commit. Any commit or file can be sent to a running agent with one click.

`preview.png` is not in the repo yet.

## Requirements

- Herdr desktop app (`herdr-app`)
- `git` on the PATH
- `hc` (installed with Herdr), only for the Ask agent buttons

## Install

Copy the mod folder into your Herdr home and reload:

```sh
cp -r mods/git-log ~/.config/herdr-app/mods/
herdr-app check ~/.config/herdr-app/mods/git-log
```

Open the command palette and run **Git log**. The tab uses the git repositories of the terminals in the current space. With more than one repository, click the repository name at the top of the left panel to switch.

If `mods/git-log` already exists, pick another folder name and change the `"mod"` value in `mod.json` to match.

## What you get

**Left panel.** `HEAD (Current Branch)`, then Local, Remote (per remote) and Tags as a tree. The box filters by name. Click a branch to show only its history, click again to clear. The refresh button reloads and spins while it works.

**Middle panel.**
- A lane graph with colored lines and a dot per commit, the subject, ref chips (HEAD, branches, tags), author and time as `mm/dd/yyyy hh:mm AM/PM`.
- A toolbar with a search box (message or hash) and Branch, User and Agent menus. Search and User run in git, so they cover the whole history.
- 500 commits load first. The last row loads 500 more, and moving the selection to the last commit does the same.
- The list refreshes by itself every 3 seconds when a ref changes.

**Right panel.**
- Top: the files changed in the selected commit as a folder tree, with status and added and removed line counts. Clicking a file opens its diff in a pane beside the log.
- Bottom: subject, body, `hash author <email> on date at time`, ref chips and `In N branches: ...`. Click the hash to copy it.

**Ask agent.** The button on a commit, a file or a multi-selection types a short review request into an agent terminal through `hc send`. The Agent menu picks the target. With `Auto` it uses the focused agent, then the most recent one in the tab, then in the space. Agents that are `working` or `blocked` are skipped with a message, so nothing lands in the middle of their turn.

## Keys

Keys act on the panel you clicked last. The banner at the bottom shows them, and `?` hides or shows it.

| Panel | Keys |
| --- | --- |
| Commits | `↑ ↓` move, `PgUp PgDn` jump 10, `Home End` first and last, `Shift+↑ ↓` range, `Ctrl+click` multi-select, `Enter` open file diff, `Ctrl+A` select all, `Ctrl+C` copy hash, `Ctrl+F` search, `Esc` clear selection |
| Branches | `↑ ↓` move, `→` expand, `←` collapse, `Enter` filter by branch |
| Files | `↑ ↓` move, `→` expand, `←` collapse, `Enter` open diff |

There is no key to move between panels, because the usual ones clash with the app. Click a panel instead.

## Limits

- The graph is hidden while a search or user filter is active.
- A detached HEAD that moves without changing a ref is not noticed by the 3 second refresh. Use the refresh button.
- Merge commits show git's combined diff, so their file list can differ from other tools.
- Search matches the commit message and hash, not the author name. Use the User menu for that.

## What it runs

The mod reads repositories with `git` (`log`, `show`, `for-each-ref`, `branch --contains`, `shortlog`, `rev-parse`, `merge-base`) and never writes to them. `hc send` is the only other program, and only when you press an Ask agent button. It makes no network requests.

## License

MIT, see [LICENSE](LICENSE).
