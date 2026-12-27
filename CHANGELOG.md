# Changelog

Notable changes to ReviewQuest. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

Version numbers are `major.minor.patch`. Even minor versions, such as 0.2, are releases. Odd ones, such as 0.1, are pre-releases.

## [0.1.0] - 2026-12-27

The first version, as a pre-release. It is available on GitHub only, not yet in the extension marketplaces.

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

[0.1.0]: https://github.com/naibaf7/ReviewQuest/releases/tag/v0.1.0
