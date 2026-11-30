# Herdr GitHub Issues & PRs

A Herdr mod: a right-side panel with the open pull requests and issues for the
repo in the terminal you're looking at.

- **Follows the focused terminal** — switch tabs or spaces and the list follows
  that folder, machine and branch. The branch is read from the checkout itself,
  so a `git checkout` shows up in a couple of seconds (Herdr's own branch can
  trail one by half a minute), and clicking into the panel keeps the terminal it
  was following.
- **Pull requests, issues, or both** — a three-way toggle above the list, saved
  between restarts. Pull request rows keep their checks and mergeability;
  issue rows show their author, labels and last update.
- **Current branch first** — the branch's PR is pinned above the repo's open
  PRs. If it has no open PR, a merged or closed one is shown instead. This
  section only appears when pull requests are in the filter.
- **Status and mergeability at a glance** — every PR row shows the pull
  request's state, its checks and whether GitHub would let it merge: mergeable,
  blocked, behind, unstable or conflicts. Hover a badge for why.
- **Read-only, bar one button** — click a row to open it in the browser, or
  copy its link. The only thing it writes is a pull request for the current
  branch, made in the panel. It never checks out, merges or comments.
- **Auth stays local** — every `gh` call runs on the machine running Herdr,
  with that machine's GitHub login. A remote space only pays for an
  unauthenticated `git` read of its remote URL and branch.

## Requirements

- The GitHub CLI (`gh`) on the machine running Herdr, signed in:

  ```sh
  gh auth login
  ```

- A git repo with a GitHub remote (`origin`, `upstream`, or another remote with
  a GitHub-looking host).

Herdr's app/core PATH is usually the minimal launchd PATH, so tools activated
only in `.zshrc` (mise, asdf, nix) are not inherited. The mod resolves `gh`
from the usual install paths, `mise which gh`, or your login shell. If it still
cannot find it, put `gh` in `~/.local/bin` or add its directory to the PATH
Herdr starts with.

## Install

Clone the repo straight into the Herdr mods folder, then run its installer:

```sh
git clone https://github.com/joe-p/herdr-app-gh ~/.config/herdr-app/mods/gh-prs
~/.config/herdr-app/mods/gh-prs/install.sh   # right panel + cmd-shift-g
```

Options:

```sh
./install.sh --no-key        # ...without touching keys.json
./install.sh --no-layout     # ...without touching layouts/main.json
GH_PRS_KEY=cmd-shift-r ./install.sh
GH_PRS_LAYOUT=my-layout ./install.sh
```

The installer adds a hidden block beside the existing right panel in the chosen
layout, and binds the key to `layout.toggle {id: "<mod folder name>"}`. Because
the key runs an app command, it also opens the panel the first time, before the
mod has started.

The script does not copy or symlink anything; the checkout is the mod, so Herdr
hot-reloads it on save and `git pull` is all it takes to update. The layout edit
is backed up once as `<layout>.json.bak-gh-prs`, and re-running the installer is
safe.

The command palette has *GitHub issues & pull requests* as a popup fallback,
even without the panel or key.

## Use

- **Key** — show/hide the panel (default `cmd-shift-g`).
- **Both / PRs / Issues** — what the list shows. The choice is remembered.
- **Click a row** — open the pull request or issue on github.com.
- **The status line** — on a PR, the dot is the state (open, draft, merged,
  closed). The check glyph (✓ pass, ✕ fail, ● running) says how CI is going, and
  its hover counts the checks. The merge chip is GitHub's own answer on merging:
  `mergeable` (green), `blocked` and `conflicts` (red), or `behind` and
  `unstable` (yellow). Draft, merged and closed rows have no merge chip, and
  neither does a pull request GitHub is still calculating — `UNKNOWN` is common
  just after a push, and the chip appears on the next refresh.
- **Issue rows** — the dot marks the issue, and the line below lists the
  author and up to two labels (hover for all of them).
- **⧉** — copy the pull request or issue link.
- **↻** — refresh now. The panel also refreshes when the repo or branch
  changes — a checkout is noticed within a couple of seconds — and once a minute
  while it is visible.
- **×** — hide the panel.
- **Create** — when the current branch has no PR, compose it in the panel:
  title, body, base branch and a draft toggle. It runs `gh pr create` in the
  focused terminal's checkout, then refreshes and pins the new PR. Nothing
  leaves Herdr, and the branch is pushed by `gh` if GitHub does not have it
  yet. Title starts as the branch name; base starts as the branch PR's base or
  the repo's default branch.

  Create is disabled, with the reason on hover, when the checkout is not on
  this machine: a remote space's branch lives on that machine, so `gh` here
  cannot read it. Push there and open the pull request on GitHub instead.

### When something is missing

- **GitHub CLI not found** — a button opens cli.github.com.
- **Not signed in** — *Sign in* opens `gh auth login` in a new local terminal.
  Finish there, then press ↻.
- **No GitHub remote / not a git repo / machine unreachable** — the panel says
  which; no GitHub call is made.
- **Rate limit or network error** — retry after a moment. Failures back off for
  30 seconds so a broken connection is not hammered.

## Remote spaces

A space on another machine works as long as that machine is reachable: Herdr
runs `git` there to find the remote, then the panel runs `gh` **here** against
`owner/repo`. Nothing is installed, authenticated or queried on the remote
machine.

## Limits

- GitHub only (github.com or a GitHub Enterprise host).
- GitHub: at most 100 open pull requests and 100 open issues per repo; the
  footer says when either list is capped. If issues are disabled on the repo (or
  the issue call fails), the issue section says so while PRs keep working.
- Mergeability is GitHub's own computation, so it can lag a push by a few
  seconds, and asking for it makes the list call heavier on a busy repo.
- No checkout, merge, review or comment actions — and no editing a PR once it
  exists.
- Creating needs the branch's checkout on the machine running Herdr.
- The remote machine must be reachable for its git remote and branch; if it
  isn't, the panel shows a machine error instead of stale PRs.

## Develop

```sh
bun test                 # remote parsing, checks, PR selection, issues, links
herdr-app check .        # validates mod.json + main.js
./install.sh             # re-apply layout and key after edits
```

While developing, the panel has a `debug` link in its footer and always shows
**Diagnostics** under an error state. The same log is mirrored to
`~/.config/herdr-app/gh-prs-debug.log`, including the PATH `exec` actually sees,
each `gh` lookup candidate, and the final resolved executable.

`lib.js` is dependency-free so it stays testable under plain `bun test`;
`gh.js` and `main.js` touch the Herdr runtime.
