# ReviewQuest

Guided, AI-assisted code review inside VS Code and Grok Build, the editor formerly called Cursor. ReviewQuest reads a whole pull request, groups its changes into short quests, and walks you through them. The code opens in your normal editor, and the panel on the right explains it, points at what deserves a closer look, and lets you question the agent.

## Install

```sh
npm install
npm run package
code --install-extension reviewquest.vsix     # or: grok-build --install-extension reviewquest.vsix
```

You need git, plus at least one agent CLI that is logged in:

| Agent | Found automatically in |
| --- | --- |
| Claude Code (`claude`) | `PATH`, the usual install locations, and the Claude Code editor extension |
| Grok Build (`grok`) | `PATH`, `~/.grok/bin` and `~/.local/bin` |

The Grok Build editor does not come with `grok`. Install it from [docs.grok.com/build](https://docs.grok.com/build), or turn an existing Cursor CLI into it with `cursor-agent update --channel grok`.

To post reviews, sign in to GitHub when the editor asks. `GITHUB_TOKEN` and the `gh` CLI's login are used if they are available.

## Review a pull request

1. Click the ReviewQuest icon in the activity bar on the left. Review the branch you have checked out, or pick a PR from a list. The same actions are in the command palette. Without a PR, you choose between the changes since your main branch, the latest commit, the whole project, or a comparison with any other branch or commit. Branches are compared with the commit where they split off, as on GitHub, so newer work on main never shows up in the review. A repository with a single commit is reviewed in full. Without a PR, you can review a local branch against any base.
2. Read the intent and overview, then start the first quest. Each quest is a handful of chunks that belong together.
3. Chunks are numbered through the whole review. The number is the same in the panel and in the editor, where a frame marks the chunk you are on. For each chunk, open the marked spots, ask questions, and draft comments. A comment goes on the line named above the box; click or select lines of the chunk in the editor to move it. For removed lines, switch to the diff and select them on the left. Mark it **Looks good** or **Flag** it.
4. Finish with a summary and verdict, and post everything to GitHub as one review, with each comment on its own line. **Draft comments from findings** turns the bugs and risks the agent marked into drafts for you to check. Nothing is posted before you confirm.

### Discuss on GitHub from the editor

Open review threads show up on their lines in the editor and in the panel, along with the PR's conversation. You can reply and resolve threads in both places. Replies are posted right away, under your account; they are not part of the review you are drafting. New comments are fetched every minute and a half while the window is active, when you come back to it, and with **Refresh**.

When the author pushes changes, start again: chunks you cleared that have not changed are skipped, even after a rebase. If you reviewed the PR elsewhere, your last review on GitHub is the starting point.

You can switch branches at any time. The review pauses by itself, stops the agent, and takes its highlights off the code until you are back. **Switch back and resume** does that for you, and never stashes or discards uncommitted work. Unfinished reviews are listed behind the ReviewQuest icon, also after a restart; click one to continue on its branch.

Chunks open in the regular editor. **Show as diff** switches to VS Code's diff view, which uses one column when the editor is narrower than 900 pixels. **Always two columns in diffs**, behind the ReviewQuest icon, prevents that: while you review in the diff view it turns off `diffEditor.useInlineViewWhenSpaceIsLimited` in your user settings, and puts it back afterwards.

**Close for now**, in the panel and behind the ReviewQuest icon, puts a review away and keeps everything. **Finish review** concludes it: with a pull request you post it to GitHub, without one it is kept locally.

| Shortcut | macOS | |
| --- | --- | --- |
| `Ctrl+Alt+→` / `←` | `Cmd+Alt+→` / `←` | Next or previous chunk |
| `Ctrl+Alt+Enter` | `Cmd+Alt+Enter` | Looks good |
| `Ctrl+Alt+F` | `Cmd+Alt+F` | Flag |
| `Ctrl+Alt+M` | `Cmd+Alt+M` | Comment on the selected lines |
| `Ctrl+Alt+A` | `Cmd+Alt+A` | Ask about this chunk |

## Agent and model

Choose the agent, model and effort above the start buttons, behind the ReviewQuest icon in the activity bar. **ReviewQuest: Choose Agent, Model and Effort** does the same from the command palette. Each agent remembers its own choice, and you can switch in the middle of a review.

## Token usage

The top of the panel shows what the review has used so far, across all rounds. Open it for the split per model.

| | Claude Code | Grok Build |
| --- | --- | --- |
| Tokens: new, cached, output | yes | yes |
| Cost at API prices | yes | when Grok Build reports it |
| Context window and how full it is | yes | size always, how full only after replies without file reads |
| Subscription limits | yes | not reported |

## Progress and points

The bar at the top shows how much of the change you have covered, with one segment per quest. Points reward care: opening marked spots, asking questions, commenting, and taking time to read. Skimming earns a quarter, approving and flagging earn the same, and nothing pays twice. Turn points off with `reviewquest.points.enabled`; the progress bar stays.

## Where things are stored

- Review state, with drafts, chats and the unposted summary: `.git/reviewquest/` in the repository. It is never committed, and VS Code and Grok Build share it.
- Points: `~/.reviewquest/profile.json`.

The diff, the PR description and any files the agent opens go to the provider of the agent you choose.

## Reviewing code you do not trust

The agent gets read-only tools. Claude Code also ignores settings, hooks and MCP servers that come with the repository. Grok Build ignores the Cursor and Claude hooks and MCP servers of the repository. It only starts the ones from `.grok/` and `.mcp.json` if you marked the repository as trusted in Grok Build yourself. If a change edits those files, ReviewQuest asks before starting it. In a trusted repository, a change can still edit a script that one of your existing hooks runs, so do not trust repositories that take changes from strangers.

## Development

```sh
npm run watch       # then press F5 in VS Code
npm run typecheck
npm test
```

- `src/core`: diff parsing, planning, agents, GitHub, state and scoring. It does not import `vscode`.
- `src/vscode`: editor highlighting, inline comments, the startup flow, and the panel host.
- `src/webview`: the panel's UI, in Preact.

Grok Build, the editor, reserves the right side bar for its own agent, so there ReviewQuest opens as a panel docked on the right.
