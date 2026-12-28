# ReviewQuest

**Get it from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=Smartapes.reviewquest) or [Open VSX](https://open-vsx.org/extension/Smartapes/reviewquest).**

Guided, AI-assisted code review inside VS Code and Grok Build, the editor formerly called Cursor. ReviewQuest reads a whole pull request, groups its changes into short quests, and walks you through them. The code opens in your normal editor, and the panel on the right explains it, points at what deserves a closer look, and lets you question the agent. Grok Build reserves the right side bar for its own agent, so there the panel opens as a tab to the right of your code.

![A chunk in the editor with its changes and a likely bug highlighted, a draft comment below the line, and the review panel on the right](docs/chunk.png)

## Install

Search for **ReviewQuest** in the Extensions view and click **Install**. VS Code needs to be version 1.106 or later. From a terminal:

```sh
code --install-extension Smartapes.reviewquest
```

Grok Build gets its extensions from Open VSX. If ReviewQuest does not show up there, install the package from [GitHub](https://github.com/naibaf7/ReviewQuest/releases), which works in both editors:

```sh
wget -O reviewquest.vsix https://github.com/naibaf7/ReviewQuest/releases/download/v0.1.7/reviewquest.vsix
grok-build --install-extension reviewquest.vsix --force     # or: code --install-extension reviewquest.vsix --force
```

To build the package yourself, with Node.js 22 or later, run `npm install` and `npm run package` in a clone of this repository. That writes `reviewquest.vsix`, which you install the same way.

Run **Developer: Reload Window** afterwards, also after every update. If the repository's folder opens in Restricted Mode, trust it first: ReviewQuest runs git and an agent in it, so it stays off until then.

With WSL, SSH or a dev container, ReviewQuest runs next to the code. Install it from a terminal in that window. Git, the agent CLI and its login have to be there too, not only on your own computer.

You need git, plus one agent: either a CLI from this table that is logged in, or [your own endpoint](#openai-compatible-endpoints). If a CLI is missing, the panel behind the ReviewQuest icon offers to install it: that opens a terminal with the command for your system filled in, and you press Enter to run it. **Install or log in to tools** in the same panel lists everything, including the optional GitHub CLI.

| Agent | Found automatically in |
| --- | --- |
| Claude Code (`claude`) | `PATH`, the usual install locations, and the Claude Code editor extension |
| Codex (`codex`) | `PATH`, the usual install locations, and the Codex editor extension |
| GitHub Copilot (`copilot`) | `PATH` and the usual install locations. The Copilot in VS Code does not include it |
| Antigravity (`agy`) | `PATH` and the usual install locations. The Antigravity app does not include it |
| Grok Build (`grok`) | `PATH`, `~/.grok/bin` and `~/.local/bin` |
| Cursor (`cursor-agent`) | `PATH` and the usual install locations |

The Grok Build editor does not come with `grok` or `cursor-agent`, so they need installing there as well. `cursor-agent` is Cursor's CLI from before it became Grok Build. Use it if your Cursor account has no access to Grok Build yet. Both can be installed side by side.

If you are not logged in to the agent yet, run **ReviewQuest: Log In to the Agent CLI** from the command palette. For pull requests, sign in to GitHub when the editor asks. `GITHUB_TOKEN` and the `gh` CLI's login are used if they are available.

## Review a pull request

1. Click the ReviewQuest icon in the activity bar on the left. Choose the agent, model and effort, then review the branch you have checked out or pick a PR from a list. A small, cheap model with low effort is usually enough, see [Token usage](#token-usage).
2. Read the intent and overview, then start the first quest. Each quest is a handful of chunks that belong together.
3. Go through the chunks. The panel explains them, marks spots that deserve a closer look, and has a chat with the agent. Mark the chunk **Looks good** or **Flag** it.
4. Click **Finish review**, add a summary and a verdict, and post everything to GitHub as one review, with each comment on its own line. Nothing is posted before you confirm.

Chunks are numbered through the whole review. The number is the same in the panel and in the editor, where a frame marks the chunk you are on.

| Start or continue | Pick a quest | Finish and post |
| --- | --- | --- |
| ![The panel behind the ReviewQuest icon, with the current review, agent, model, effort and settings](docs/start.png) | ![The overview, with points to watch out for and the list of quests](docs/quests.png) | ![The finish page, with the summary, verdict and Post to GitHub button](docs/finish.png) |

### Without a pull request

You choose between the changes since your main branch, the latest commit, the whole project, or a comparison with any other branch or commit. Branches are compared with the commit where they split off, as on GitHub, so newer work on main never shows up in the review. A repository with a single commit is reviewed in full. The finished review is kept locally, and **Copy as Markdown** lets you share it.

### Draft comments

A comment goes on the line named above the comment box. Click or select lines of the current chunk in the editor to move it. For removed lines, switch to the diff and select them on the left, which needs two columns. Comments on removed lines appear where those lines used to be.

Until you post the review, you can edit and delete drafts in the panel and in the editor, with the pencil and the trash can on the draft.

**Write it for me** words a comment from your notes and the discussion. On the finish page, **Draft comments from findings** turns the bugs and risks the agent marked into drafts for you to check. It covers the quests the agent has looked into so far, which are the ones you opened and usually the next one, apart from [simple quests](#token-usage) you did not ask about.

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

With Claude Code, Codex, Grok Build and your own endpoint, the next quest is prepared while you read or chat. Copilot, Antigravity and Cursor work on one thing at a time, because their conversations cannot branch. Antigravity can open files but not search them.

### OpenAI-compatible endpoints

Any server with OpenAI's chat completions API works: a provider, a company gateway, or a model on your own computer, for example with Ollama, LM Studio or vLLM.

1. Choose **OpenAI-compatible endpoint** as the agent behind the ReviewQuest icon, then click **Set up**.
2. Enter the address, which usually ends in `/v1` (`http://localhost:11434/v1` for Ollama), and the API key if the server needs one.
3. Choose a model. One that supports tool calls can open and search files in the repository. Others only see the diff.

The key is kept in the editor's secret storage and only sent to that server. With WSL, SSH or a container, `localhost` is the remote machine, not your own computer.

Reviews need a model with a large context. Ollama shortens prompts that do not fit without saying so; ReviewQuest stops with an error when it notices. Raise `OLLAMA_CONTEXT_LENGTH` on the server, or lower `reviewquest.diffBudget`.

### Other settings

These are only in the editor's settings:

| Setting | |
| --- | --- |
| `reviewquest.claude.path`, and the same for `codex`, `copilot`, `antigravity`, `grok` and `cursor` | Where the agent CLI is, if it is not found automatically |
| `reviewquest.diffBudget` | Most characters of diff sent to the agent at once, 400,000 by default. Longer diffs are shortened, and the agent opens files as needed. |

## Token usage

**Use a small, cheap model with low effort.** A review can use a lot of tokens, because the agent reads the whole diff, prepares every quest you open and answers your questions. Explaining changes and pointing at risky spots rarely needs a frontier model. **Default** uses whatever the agent's CLI is set to, which may be its largest model. For a tricky quest, you can switch to a stronger model in the middle of the review.

**Simple quests are not explained unless you ask.** Those are mechanical changes, and changes of up to 40 lines that the agent rated as low risk when it planned the review. Click **Explain this quest** if you want to know more; the chat works either way. Under **Explain** behind the ReviewQuest icon, choose **Only when I ask** to save the most, or **Every quest** to have everything explained.

These are good choices. Prices are API list prices in US dollars per million tokens, as of December 2026:

| Model | Input | Cached input | Output | Available in |
| --- | --- | --- | --- | --- |
| Muse Ember 1.1 | $0.07 | $0.002 | $0.35 | Your own endpoint, for example OpenRouter (`meta/muse-ember-1.1`), and Grok Build |
| GPT-6 Luna | $0.10 | $0.01 | $0.50 | Codex, Copilot, Grok Build |
| Claude Haiku 5.5 | $0.10 | $0.01 | $0.50 | Claude Code (`haiku`), Copilot, Grok Build |

Muse Ember is cheap enough to use with **Max** effort. Claude Haiku 5.5 costs five times as much for prompts over 100,000 tokens, and GPT-6 Luna costs more above 272,000. For very large reviews, a lower `reviewquest.diffBudget` helps to stay below that. Which models you get, and how they count towards a subscription, depends on your plan.

The top of the panel shows what the review has used so far, across all rounds. Open it for the split per model.

| | Tokens: new, cached, output | Cost | Context window |
| --- | --- | --- | --- |
| Claude Code | yes | yes, at API prices | size and how full it is |
| Grok Build | yes | when Grok Build reports it | size; how full only after replies without file reads |
| Codex | yes | no | size |
| Copilot, Antigravity, Cursor | yes | no | no |
| Your own endpoint | when the server reports them | when the server reports it | when the server's model list includes it |

Subscription limits are shown for Claude Code only.

## Progress and points

The bar at the top shows how much of the change you have covered, with one segment per quest. Points reward care: opening marked spots, asking questions, commenting, answering the optional quiz, and taking time to read. Skimming earns a quarter, approving and flagging earn the same, and nothing pays twice. Turn points off with `reviewquest.points.enabled`; the progress bar stays.

## Where things are stored

- Review state, with drafts, chats and the unposted summary: `.git/reviewquest/` in the repository. It is never committed, and VS Code and Grok Build share it.
- Points: `~/.reviewquest/profile.json`.
- Conversations with your own endpoint: `~/.reviewquest/sessions/`, deleted after 60 days without use. The agent CLIs keep their own.

The diff, the PR description and any files the agent opens go to the provider of the agent you choose, or to the server you entered.

## Reviewing code you do not trust

The agent gets read-only access. Settings, hooks and MCP servers that come with a repository could start programs on your computer, so ReviewQuest keeps them off:

- **Claude Code** ignores them.
- **Codex** treats the repository as untrusted during reviews, even if you trusted it before. It may run commands to read files, in a sandbox without write or network access. Your own MCP servers are off too.
- **Copilot and Antigravity** run from an empty folder and can only read the repository from there. Antigravity can also read the system's temporary folder.
- **Cursor** runs from an empty folder too, in its read-only ask mode. It starts the hooks of the folder it runs in, so the repository is only added to it as a second folder.
- **Your own endpoint** only gets ReviewQuest's tools to read, list and search files in the repository. They leave out `.git` and files git ignores, such as `.env`.
- **Grok Build** needs some care, as described below.

Grok Build ignores the Cursor and Claude hooks and MCP servers of the repository. It only starts the ones from `.grok/` and `.mcp.json` if you marked the repository as trusted in Grok Build yourself. If a change edits those files, ReviewQuest asks before starting it. In a trusted repository, a change can still edit a script that one of your existing hooks runs, so do not trust repositories that take changes from strangers.

## Development

```sh
npm run watch       # then press F5 in VS Code
npm run typecheck
npm test
```

- `src/core`: diff parsing, planning, agents, GitHub, state and scoring. It does not import `vscode`.
- `src/vscode`: editor highlighting, inline comments, the startup flow, and the panel host.
- `src/webview`: the panel's UI, in Preact.
