# ReviewQuest

Guided, AI-assisted code review inside VS Code and Grok Build, the editor formerly called Cursor. ReviewQuest reads a whole pull request, groups its changes into short quests, and walks you through them. The code opens in your normal editor, and the panel on the right explains it, points at what deserves a closer look, and lets you question the agent. Grok Build reserves the right side bar for its own agent, so there the panel opens as a tab to the right of your code.

![A chunk in the editor with its changes and a likely bug highlighted, a draft comment below the line, and the review panel on the right](docs/chunk.png)

## Install

ReviewQuest is not in the extension marketplaces yet. Download the package from [GitHub](https://github.com/naibaf7/ReviewQuest/releases) and install it. The same package works in VS Code (1.106 or later) and in Grok Build.

```sh
wget -O reviewquest.vsix https://github.com/naibaf7/ReviewQuest/releases/download/v0.1.0/reviewquest.vsix
code --install-extension reviewquest.vsix --force     # or: grok-build --install-extension reviewquest.vsix --force
```

To build the package yourself, with Node.js 22 or later, run `npm install` and `npm run package` in a clone of this repository. That writes `reviewquest.vsix`, which you install the same way.

Run **Developer: Reload Window** afterwards, also after every update. If the repository's folder opens in Restricted Mode, trust it first: ReviewQuest runs git and an agent in it, so it stays off until then.

With WSL, SSH or a dev container, ReviewQuest runs next to the code. Install it from a terminal in that window, and have git, the agent CLI and its login there too.

You need git, plus at least one agent CLI that is logged in:

| Agent | Found automatically in |
| --- | --- |
| Claude Code (`claude`) | `PATH`, the usual install locations, and the Claude Code editor extension |
| Grok Build (`grok`) | `PATH`, `~/.grok/bin` and `~/.local/bin` |

The Grok Build editor does not come with `grok`. Install it from [docs.grok.com/build](https://docs.grok.com/build), or turn an existing Cursor CLI into it with `cursor-agent update --channel grok`.

If you are not logged in to the agent yet, run **ReviewQuest: Log In to the Agent CLI** from the command palette. For pull requests, sign in to GitHub when the editor asks. `GITHUB_TOKEN` and the `gh` CLI's login are used if they are available.

## Review a pull request

1. Click the ReviewQuest icon in the activity bar on the left. Choose the agent, model and effort, then review the branch you have checked out or pick a PR from a list.
2. Read the intent and overview, then start the first quest. Each quest is a handful of chunks that belong together.
3. Go through the chunks. The panel explains each one, marks spots that deserve a closer look, and has a chat with the agent. Mark the chunk **Looks good** or **Flag** it.
4. Click **Finish review**, add a summary and a verdict, and post everything to GitHub as one review, with each comment on its own line. Nothing is posted before you confirm.

Chunks are numbered through the whole review. The number is the same in the panel and in the editor, where a frame marks the chunk you are on.

| Start or continue | Pick a quest | Finish and post |
| --- | --- | --- |
| ![The panel behind the ReviewQuest icon, with the current review, agent, model, effort and settings](docs/start.png) | ![The overview, with points to watch out for and the list of quests](docs/quests.png) | ![The finish page, with the summary, verdict and Post to GitHub button](docs/finish.png) |

### Without a pull request

You choose between the changes since your main branch, the latest commit, the whole project, or a comparison with any other branch or commit. Branches are compared with the commit where they split off, as on GitHub, so newer work on main never shows up in the review. A repository with a single commit is reviewed in full. The finished review is kept locally, and **Copy as Markdown** lets you share it.

### Draft comments

A comment goes on the line named above the comment box. Click or select lines of the current chunk in the editor to move it. For removed lines, switch to the diff and select them on the left, which needs two columns. Comments on removed lines appear where those lines used to be.

**Write it for me** words a comment from your notes and the discussion. On the finish page, **Draft comments from findings** turns the bugs and risks the agent marked into drafts for you to check. It covers the quests the agent has looked into so far, which are the ones you opened and usually the next one.

### Editor or diff

Chunks open in the regular editor. **Show as diff** switches to the diff view, which uses one column when the editor is narrower than 900 pixels. **Always two columns in diffs**, behind the ReviewQuest icon, prevents that: while you review in the diff view it turns off `diffEditor.useInlineViewWhenSpaceIsLimited` in your user settings, and puts it back afterwards.

![The same review in the diff view, with two columns](docs/diff.png)

### Discuss on GitHub from the editor

Open review threads show up on their lines in the editor and in the panel, along with the PR's conversation. You can reply and resolve threads in both places. Replies are posted right away, under your account; they are not part of the review you are drafting. New comments are fetched every minute and a half while the window is active, when you come back to it, and with **Refresh**.

### Pause, update and close

- **Switching branches** pauses the review, stops the agent, and takes the highlights off the code until you are back. **Switch back and resume** does that for you, and never stashes or discards uncommitted work.
- **New commits** can be added with **Update the review**, or by starting again. Chunks you cleared that have not changed can be skipped, even after a rebase. If you reviewed the PR elsewhere, your last review on GitHub is the starting point.
- **Close for now** puts a review away and keeps everything. Unfinished reviews are listed behind the ReviewQuest icon, also after a restart; click one to continue on its branch.

### Shortcuts

| Shortcut | macOS | |
| --- | --- | --- |
| `Ctrl+Alt+→` / `←` | `Cmd+Alt+→` / `←` | Next or previous chunk |
| `Ctrl+Alt+Enter` | `Cmd+Alt+Enter` | Looks good |
| `Ctrl+Alt+F` | `Cmd+Alt+F` | Flag |
| `Ctrl+Alt+M` | `Cmd+Alt+M` | Comment on the selected lines |
| `Ctrl+Alt+A` | `Cmd+Alt+A` | Ask about this chunk |

## Agent, model and settings

Each agent remembers its own model and effort, and you can switch in the middle of a review. **ReviewQuest: Choose Agent, Model and Effort** in the command palette does the same as the panel behind the ReviewQuest icon.

These settings are only in the editor's settings:

| Setting | |
| --- | --- |
| `reviewquest.claude.path`, `reviewquest.grok.path` | Where the agent CLI is, if it is not found automatically |
| `reviewquest.diffBudget` | Most characters of diff sent to the agent at once, 400,000 by default. Longer diffs are shortened, and the agent opens files as needed. |

## Token usage

The top of the panel shows what the review has used so far, across all rounds. Open it for the split per model.

| | Claude Code | Grok Build |
| --- | --- | --- |
| Tokens: new, cached, output | yes | yes |
| Cost at API prices | yes | when Grok Build reports it |
| Context window and how full it is | yes | size always, how full only after replies without file reads |
| Subscription limits | yes | not reported |

## Progress and points

The bar at the top shows how much of the change you have covered, with one segment per quest. Points reward care: opening marked spots, asking questions, commenting, answering the optional quiz, and taking time to read. Skimming earns a quarter, approving and flagging earn the same, and nothing pays twice. Turn points off with `reviewquest.points.enabled`; the progress bar stays.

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
