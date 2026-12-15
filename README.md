# git-band

**Your Claude Code plan usage (5-hour and weekly %), context %, prompt-cache countdown and git status, in one band above the prompt.**

> [!WARNING]
> 🚧 **Under construction.** git-band is new and changing fast: signs, colors and behavior may change from one version to the next, and something may break. Keep it updated (see [Update to a new version](#update-to-a-new-version)) and tell us what you find in [Issues](https://github.com/webstarted/git-band/issues).

Claude no longer shows the 5-hour usage bar in its usage panel. git-band puts it back, right where you type, together with the things you check before every message: which branch you are on, whether anything is unpushed, how full the context is and whether the prompt cache is still warm.

```
⎇ main ✓ · ↻ 5m                     💤 3d · cache 42m · ctx 31% 5h 12% ↺16:40 · 7d 21%
⎇ feature ↑1 · ↓3 from main · ●2 · ⚠ ↑1 ●4 · 📦1 · ↻ 2h       cache 0m $$ · ctx 64% 5h 81% ↺14:05 · 7d 40%
```

It reads plan usage from the rate-limit figures Claude Code receives with every response: **the band makes no model calls of its own, needs no credentials and spends no tokens.** It works in the terminal and in the Claude desktop app (Code tab).

Made by [Webstarted](https://webstarted.com/). More free tools for Claude Code at [tools.webstarted.com](https://tools.webstarted.com/).

## Install

You need a recent Claude Code with plugin hooks modules ("mods"); git-band is tested on 2.1.346. Check yours with `claude --version` and update it with `claude update`.

### In the terminal

At the Claude Code prompt:

```
/plugin marketplace add webstarted/git-band
/plugin install git-band@git-band
/reload-plugins
```

Or from a shell, in one line:

```bash
claude plugin install git-band --marketplace webstarted/git-band
```

The band shows up above the prompt after `/reload-plugins`, or in your next session.

### In the Claude desktop app

Pick one of these, not both:

- **With commands (recommended):** in a session of the **Code** tab, type the same three `/plugin` lines above. Plugins installed this way are shared with the terminal, and updating them is one command.
- **With the zip:** download `git-band-<version>.zip` from the [latest release](https://github.com/webstarted/git-band/releases/latest) and upload it in claude.ai → **Customize → Plugins**. The desktop app picks it up in new sessions.

Two copies with the same name override each other and neither shows, so if you switch from one way to the other, remove the first one.

## Update to a new version

New versions are listed in [Releases](https://github.com/webstarted/git-band/releases) and in [Versions](#versions) below.

**Installed with commands** (terminal or Code tab):

```
/plugin marketplace update git-band
/plugin update git-band@git-band
/reload-plugins
```

From a shell: `claude plugin marketplace update git-band && claude plugin update git-band@git-band`, then `/reload-plugins` in any open session (or start a new one).

**Installed with the zip:** download the new `git-band-<version>.zip` from the [latest release](https://github.com/webstarted/git-band/releases/latest). In claude.ai → **Customize → Plugins**, remove the old git-band and upload the new zip. New sessions in the desktop app get it.

**Which version do I have?** `claude plugin list` shows it under `git-band@git-band`.

### Remove

```
/plugin uninstall git-band@git-band
/plugin marketplace remove git-band
```

If you installed the zip, remove it in claude.ai → **Customize → Plugins**.

## What each sign means

On the left, the git state of the session's repo:

| Sign | Meaning |
|---|---|
| `⎇ main` | current branch (`claude/<name>-<hash>` worktree branches show as `<name>`) |
| `✓` | up to date with its upstream |
| `↓N` (yellow) | N commits to pull |
| `↑N` (red) | N commits not pushed: they only exist on this machine |
| `↓N from main` | on another branch: how far behind `origin/main` it is |
| `●N` | uncommitted files |
| `⚠ ↑N ●M` (red) | outside this branch: N unpushed commits on other local branches, M uncommitted files in other worktrees. Hover (or click) for which |
| `📦N` | stash entries (shared by all worktrees, never pushed); red if the oldest is over a day old |
| `↻ 5m` | time since the last `git fetch` (`↻ failed` in red if it failed) |
| `?` | git could not read how far ahead or behind the branch is; no buttons until it can |
| `no git` · `no remote` · `no upstream` · `↑N no upstream` | what it says; the last one is red because those commits are on no remote |
| `⬇ Pull` | on `main`/`master`, behind and with nothing of your own: `git merge --ff-only` to the upstream commit the band showed |
| `⬆ Push` | commits to push and nothing to pull. Two clicks (the first turns it into `⬆ push N?` for 8 s). It pushes only this branch, at the commit the band showed, never forced, without tags or submodules; without an upstream it runs `git push -u <remote> <branch>`. If the repo changed in between, it does nothing. Diverged branches get no button: that is a rebase, a job for Claude |

On the right, the session:

| Sign | Meaning |
|---|---|
| `💤 3d` | time since the last message of this chat, shown when it was over an hour ago (open an old chat and you know at a glance whether it is from today or from last month). Hover for the date |
| `cache 42m` | estimated minutes until the prompt cache expires. `⏳` in its last sixth. Once expired, `cache 0m $` / `$$` / `$$$` tells you how expensive the next message will be, because it re-sends the whole context (`$$` and up in red). Hover for the exact time |
| `ctx 31%` | context used (yellow from 70 %, red from 85 %) |
| `5h 12% ↺16:40` | **plan usage, 5-hour window**, and the time it resets (yellow from 70 %, red from 90 %) |
| `7d 21%` | plan usage, weekly window. Hover for when each window resets and how old the reading is |
| `⚙` | settings: a click opens the language picker (English, Español) |

Plan usage only exists on a Claude subscription (Pro, Max, Team, Enterprise); with an API key there is nothing to show and the band leaves it out. The figure is the account's, so the latest reading is shared by every session: a chat you just opened shows the last known value until its own first response. A window whose reset time has passed shows `—` until the next response brings a new figure (another session may already have used part of it). If several sessions write a reading, the newest window and, within a window, the highest figure win.

On the desktop app, hover over any sign to see what it is; a click pins the details of `💤`, `cache` and `⚠`. In the terminal, hover is not reliable and the details are shown inline where there is room.

**Language.** The band speaks English or Spanish. It follows your system locale (`LANG`) until you pick one with `⚙`; the pick is remembered for every session.

When Claude asks you a question (the `AskUserQuestion` card), the same line, without buttons, goes on top of the card so it is not hidden.

## How it works

- Every minute (and at the end of every turn) it runs a handful of read-only `git` commands in the session's folder (with `core.fsmonitor` off). If the last `git fetch` is more than 15 minutes old it runs one, which contacts your remote with your usual git credentials. It never pulls, pushes, merges or stashes unless you press a button.
- Plan usage and context come from the session's own usage figures (`rateLimits` and `context`), the ones Claude Code also hands to status lines.
- The prompt-cache countdown is an estimate: it follows each main-thread request, assumes a 1-hour TTL and notices on its own when the cache behaves like a 5-minute one (shown as `(5m)`).
- `💤` reads the modification time of the chat's transcript (`~/.claude/projects/…`, or `$CLAUDE_CONFIG_DIR/projects/…`).
- Apart from `git fetch` and the buttons, it sends nothing anywhere. It keeps two small values in the plugin's local store: the latest plan-usage reading and the cache time per session (two days).

## Learn more

- [Claude Code status line guide](https://tools.webstarted.com/blog/claude-code-statusline/): how the status line works and how to build your own with plan usage.
- [Claude usage limits explained](https://tools.webstarted.com/blog/claude-usage-limits-explained/): the 5-hour and weekly windows, and what counts against them.
- [tools.webstarted.com](https://tools.webstarted.com/): free tools from Webstarted.
- [webstarted.com](https://webstarted.com/): who we are.

## Versions

- **1.1.0** (2026-12-14): `⚙` with a language picker (English, Español; follows the system locale until you pick). Safer buttons (Push names one branch and the commit the band showed, never forced; Pull fast-forwards to the commit it showed; both do nothing if the repo changed), `?` instead of ✓ when git cannot read ahead/behind, `5h —` after a window resets until a new reading arrives, clearer README.
- **1.0.0** (2026-12-14): first public release.

## Feedback

Bugs, ideas and questions: [open an issue](https://github.com/webstarted/git-band/issues). It is under construction, so reports are very welcome.

## Develop

```bash
claude plugin validate .
claude plugin test .
claude --plugin-dir .
```

The tests mock git, the clock and the session usage (`tests/band.test.tsx`). `.claude-plugin/types/` and `tsconfig.json` are generated by Claude Code when the plugin loads.

## License

MIT. Made by [Webstarted](https://webstarted.com/).
