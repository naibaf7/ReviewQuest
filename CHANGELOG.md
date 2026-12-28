# Changelog

Notable changes to ReviewQuest. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

Version numbers are `major.minor.patch`. Even minor versions, such as 0.2, are releases. Odd ones, such as 0.1, are pre-releases.

## [0.1.7] - 2026-12-28

A pre-release.

### Added

- A setting for which quests the agent explains on its own: every quest, all but simple ones, or only those you ask about.

### Changed

- To save tokens, simple quests are no longer explained unless you click **Explain this quest**. Those are mechanical changes, and small ones with a low risk. To get the old behaviour back, set **Explain** to **Every quest**.

## [0.1.6] - 2026-12-28

A pre-release.

### Changed

- The panel, the model and effort pickers and the README recommend a small, cheap model with low effort, because reviews can use many tokens. The README lists good choices with their prices.

## [0.1.5] - 2026-12-28

A pre-release.

### Fixed

- Codes such as `\u2014` no longer show up in place of dashes, arrows and other characters in the agent's explanations and suggested comments. Saved reviews are corrected when you open them.

## [0.1.4] - 2026-12-28

A pre-release.

### Added

- Draft comments can be edited and deleted right where they appear in the editor. Until now, that only worked in the panel.

## [0.1.3] - 2026-12-28

A pre-release.

### Added

- An icon for the extension marketplaces and the Extensions view.

### Changed

- The README links to the VS Code Marketplace and Open VSX.

## [0.1.2] - 2026-12-28

A pre-release.

### Added

- Cursor as an agent, through its older CLI `cursor-agent`. It is meant for Cursor accounts without access to Grok Build, and comes with the same help for installing and logging in.

### Changed

- Installing the Grok Build CLI leaves an existing Cursor CLI alone, because both can be used now.

### Fixed

- Grok Build with a Cursor login no longer fails with "outputSchema (--json-schema) does not apply to Cursor-managed inference".
- When an account has no access to Grok Build yet, the message says so and what to do.

## [0.1.1] - 2026-12-27

A pre-release.

### Added

- Codex, GitHub Copilot and Antigravity as agents, each with its own model and effort.
- Any server with an OpenAI-compatible API as the agent, including models on your own computer.
- Help with installing and logging in to Git, the agent CLIs and the GitHub CLI. ReviewQuest fills in the command for your system, and you run it.

### Changed

- Messages about a missing tool say where ReviewQuest looked, such as in the dev container, and when an editor does not include the CLI of the same name.
- In WSL, SSH and containers, logging in to Grok Build uses a code instead of opening a browser.

## [0.1.0] - 2026-12-27

The first version, as a pre-release.

### Added

- Guided reviews in VS Code and Grok Build (formerly Cursor): an AI agent explains a change and splits it into short quests that you go through chunk by chunk.
- Claude Code and Grok Build as agents, with a choice of model and effort.
- Reviews of GitHub pull requests, and of local changes without one: a branch, the latest commit, the whole project, or a comparison with any branch or commit.
- Marked spots that deserve a closer look, and a chat with the agent about each chunk.
- Draft comments on lines you select, posted to GitHub as one review after you confirm.
- GitHub review threads in the editor and the panel, where you can reply and resolve them.
- Pausing and resuming, also after a restart or on another branch. When new commits arrive, chunks you cleared that have not changed can be skipped.
- Chunks in the regular editor or as a diff.
- Token usage for each review.
- Points for careful reviewing, which you can turn off.

[0.1.7]: https://github.com/naibaf7/ReviewQuest/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/naibaf7/ReviewQuest/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/naibaf7/ReviewQuest/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/naibaf7/ReviewQuest/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/naibaf7/ReviewQuest/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/naibaf7/ReviewQuest/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/naibaf7/ReviewQuest/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/naibaf7/ReviewQuest/releases/tag/v0.1.0
