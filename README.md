# git-band

**Your Claude Code plan usage (5-hour and weekly %), context %, prompt-cache countdown and git status, in one band above the prompt.**

Claude no longer shows the 5-hour usage bar in its usage panel. git-band puts it back, right where you type, together with the things you check before every message: which branch you are on, whether anything is unpushed, how full the context is and whether the prompt cache is still warm.

```
⎇ main ✓ · ↻ 5m                     💤 3d · cache 42m · ctx 31% 5h 12% ↺16:40 · 7d 21%
⎇ feature ↑1 · ↓3 from main · ●2 · ⚠ ↑1 ●4 · 📦1 · ↻ 2h       cache 0m $$ · ctx 64% 5h 81% ↺14:05 · 7d 40%
```

It reads plan usage from the same figures Claude Code's own `/usage` uses, which arrive with every response: **no API calls, no credentials, no tokens spent.** It works in the terminal and in the Claude desktop app (Code tab).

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
| `no git` · `no remote` · `no upstream` · `↑N no upstream` | what it says; the last one is red because those commits are on no remote |
| `⬇ Pull` | on `main`/`master`, behind and with nothing of your own: `git merge --ff-only` |
| `⬆ Push` | commits to push and nothing to pull. Two clicks (the first turns it into `⬆ push N?` for 8 s). Without an upstream it runs `git push -u origin HEAD`. Diverged branches get no button: that is a rebase, a job for Claude |

On the right, the session:

| Sign | Meaning |
|---|---|
| `💤 3d` | time since the last message of this chat, shown when it was over an hour ago (opening an old chat, you know at a glance whether it is from today or from last month). Hover for the date |
| `cache 42m` | minutes until the prompt cache expires. `⏳` in its last sixth. Once expired, `cache 0m $` / `$$` / `$$$` tells you how expensive the next message will be, because it re-sends the whole context (`$$` and up in red). Hover for the exact time |
| `ctx 31%` | context used (yellow from 70 %, red from 85 %) |
| `5h 12% ↺16:40` | **plan usage, 5-hour window**, and the time it resets (yellow from 70 %, red from 90 %) |
| `7d 21%` | plan usage, weekly window. Hover for when each window resets and how old the reading is |

Plan usage only exists on a Claude subscription (Pro, Max, Team, Enterprise); with an API key there is nothing to show and the band leaves it out. The figure is the account's, so the latest reading is shared by every session: a chat you just opened shows the last known value until its own first response. A window whose reset time has passed shows `0%`.

On the desktop app, hover over any sign to see what it is; a click pins the details of `💤`, `cache` and `⚠`. In the terminal, hover is not reliable and the details are shown inline where there is room.

When Claude asks you a question (the `AskUserQuestion` card), the same line, without buttons, goes on top of the card so it is not hidden.

## Install

Requires a recent Claude Code with plugin hooks modules ("mods"); tested on 2.1.346. Check yours with `claude --version` and update with `claude update`.

### Terminal

At the Claude Code prompt:

```
/plugin marketplace add webstarted/git-band
/plugin install git-band@git-band
```

Or in one line, from a shell:

```bash
claude plugin install git-band --marketplace webstarted/git-band
```

The band appears after `/reload-plugins` (or in the next session).

### Claude desktop app

Either of these:

- **Same commands:** in a Code-tab session, type the two `/plugin` lines above. Plugins installed this way are shared with the terminal.
- **Upload the zip:** download [`git-band-1.0.0.zip`](https://github.com/webstarted/git-band/releases/latest) from the latest release and upload it in claude.ai → **Customize → Plugins**. The desktop app picks it up in new sessions.

Don't install it both ways: two plugins with the same name override each other and neither shows.

### Update and remove

```
/plugin marketplace update git-band
/plugin uninstall git-band@git-band
```

## How it works

The long version, with how to build your own status line: [Claude Code status line guide](https://tools.webstarted.com/blog/claude-code-statusline/).

- Every minute (and at the end of every turn) it runs a handful of read-only `git` commands in the session's folder. It runs `git fetch` only if the last one is more than 15 minutes old. It never pulls, pushes, merges or stashes unless you press a button.
- Plan usage and context come from the session's own usage figures (`rateLimits` and `context`), the same that feed `/usage` and the status line.
- The prompt-cache countdown follows each main-thread request. It assumes a 1-hour TTL and notices on its own when the cache behaves like a 5-minute one (shown as `(5m)`).
- `💤` reads the modification time of the chat's transcript (`~/.claude/projects/…`, or `$CLAUDE_CONFIG_DIR/projects/…`).
- Nothing leaves your machine. It keeps two small values in the plugin's store: the latest plan-usage reading and the cache time per session (two days).

## Develop

```bash
claude plugin validate .
claude plugin test .
claude --plugin-dir .
```

The tests mock git, the clock and the session usage (`tests/band.test.tsx`). `.claude-plugin/types/` and `tsconfig.json` are generated by Claude Code when the plugin loads.

## More

How it works, and how to build your own status line with plan usage: [Claude Code status line guide](https://tools.webstarted.com/blog/claude-code-statusline/).

Made by [Webstarted](https://tools.webstarted.com/). MIT license.
