import * as path from 'node:path';
import * as vscode from 'vscode';
import { parseDiff, toChunks } from '../core/diff';
import { findProgram } from '../core/find';
import { Git, GitError, GitMissing, type LocalScope } from '../core/git';
import type { GitHub, PullSummary } from '../core/github';
import { freshState, messageOf, nextRound, type NewReview } from '../core/session';
import { branchesOf, ReviewStore } from '../core/store';
import type { BackendId, PullRequest, RemoteThread, RepoRef, ReviewState } from '../core/types';
import { connectGitHub } from './context';
import { NeedsTool, UserError } from './errors';
import { place } from './place';

export interface Opened {
  git: Git;
  store: ReviewStore;
  state: ReviewState;
  github?: GitHub;
  me?: string;
}
type Report = (message: string) => void;


export async function pickRepo(): Promise<Git | undefined> {
  const active = vscode.window.activeTextEditor?.document.uri;
  const folder = active?.scheme === 'file' ? vscode.workspace.getWorkspaceFolder(active) : undefined;
  const folders = vscode.workspace.workspaceFolders ?? [];
  const target =
    folder ?? (folders.length > 1 ? await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Which repository do you want to review?' }) : folders[0]);
  if (!target) {
    if (folders.length) return undefined;
    throw new UserError('Open a folder that contains a git repository first.');
  }
  try {
    return await Git.open(target.uri.fsPath);
  } catch (e) {
    if (e instanceof GitMissing) throw new NeedsTool(`Git was not found ${place()}. ReviewQuest needs it to read your changes.`, 'git');
    throw new UserError(`${target.name} is not a git repository with commits.`);
  }
}

async function connect(git: Git) {
  const remotes = await git.remotes();
  const remote = remotes.find((r) => r.repo.host === 'github.com') ?? remotes[0];
  if (!remote) return {};
  try {
    const github = await connectGitHub(remote.repo);
    return { remotes, github, repo: remote.repo, remote: remote.name };
  } catch (e) {
    void vscode.window.showWarningMessage(`GitHub is not reachable, so this review stays local for now: ${messageOf(e)}`);
    return { remotes, repo: remote.repo, remote: remote.name, unreachable: true };
  }
}

/** Look through every remote, since with forks the PR lives on the upstream repository. */
async function findPull(git: Git, first: GitHub, remotes: { name: string; repo: RepoRef }[], sha: string) {
  const branch = await git.branch();
  const merge = branch && (await git.config(`branch.${branch}.merge`));
  const number = Number(/^refs\/pull\/(\d+)\/head$/.exec(merge ?? '')?.[1] ?? /^reviewquest\/pr-(\d+)$/.exec(branch ?? '')?.[1]) || undefined;
  const upstreamBranch = /^refs\/heads\/(.+)$/.exec(merge ?? '')?.[1] ?? branch;
  const pushRemote = branch && (await git.config(`branch.${branch}.remote`));
  const headOwner = remotes.find((r) => r.name === pushRemote)?.repo.owner;
  for (const r of remotes.filter((x) => x.repo.host === first.repo.host)) {
    const gh = r.repo === first.repo ? first : first.at(r.repo);
    const pr = await gh.findPull({ number, sha, branch: upstreamBranch, headOwner });
    if (pr) return { pr, github: gh, remote: r.name };
  }
  return undefined;
}

/** The PR a saved review belongs to, which may have been closed since. */
async function samePull(first: GitHub, remotes: { name: string; repo: RepoRef }[], saved: ReviewState) {
  const at = saved.repo;
  const remote = at && remotes.find((r) => r.repo.host === at.host && r.repo.owner === at.owner && r.repo.name === at.name);
  if (!remote || !saved.pr) return undefined;
  const github = first.at(remote.repo);
  try {
    const pr = await github.findPull({ number: saved.pr.number, sha: saved.headSha });
    return pr && { pr, github, remote: remote.name };
  } catch (e) {
    void vscode.window.showWarningMessage(`PR #${saved.pr.number} could not be refreshed: ${messageOf(e)}`);
    return undefined;
  }
}

/** The scope of a saved review without a PR, at the branch's current commit. */
async function sameScope(git: Git, saved: ReviewState, head: string): Promise<LocalReview> {
  const same = { from: saved.mergeBase, title: saved.title, key: saved.key, base: saved.base ?? '' };
  const ref = /^(.+) at [0-9a-f]{7}$/.exec(saved.base ?? '')?.[1];
  if (head === saved.headSha || !saved.key.startsWith('branch-') || !ref || !(await git.has(ref))) return same;
  await git.refresh(ref);
  const fork = await git.forkPoint(ref, head);
  return fork?.ahead ? { ...same, from: fork.sha, base: `${ref} at ${fork.sha.slice(0, 7)}` } : same;
}

/**
 * Get the branch of a review checked out again. Uncommitted changes are never stashed or discarded: git takes them
 * along, or refuses when they are in the way. Returns false when cancelled.
 */
export async function returnTo(git: Git, s: ReviewState): Promise<boolean> {
  const [head, current] = await Promise.all([git.head(), git.branch()]);
  const names = branchesOf(s);
  if (head === s.headSha || (current && names.includes(current))) return true;
  let branch: string | undefined;
  for (const n of names) if (!branch && (await git.has(`refs/heads/${n}`))) branch = n;
  const commit = s.headSha.slice(0, 7);
  if (!branch) {
    if (!(await git.has(s.headSha))) throw new UserError(`The reviewed commit ${commit} no longer exists in this repository.`);
    const go = 'Check out the commit';
    if (names.length && (await vscode.window.showWarningMessage(`The branch ${names[0]} no longer exists here.`, { modal: true, detail: `You can continue on the commit you were reviewing, ${commit}, without a branch.` }, go)) !== go) return false;
  }
  try {
    await git.switchTo(branch ? { branch } : { commit: s.headSha });
  } catch (e) {
    const files = e instanceof GitError ? e.inTheWay : [];
    if (files.length) throw new UserError(`Not switched, because you have uncommitted changes in ${files.slice(0, 3).join(', ')}${files.length > 3 ? ` and ${files.length - 3} more` : ''} that would be overwritten. Commit or stash them, then resume.`);
    throw new UserError(`Could not switch to ${branch ?? commit}: ${messageOf(e).replace(/^(fatal|error): /, '')}`);
  }
  if (await git.isDirty()) void vscode.window.showInformationMessage(`Your uncommitted changes came along to ${branch ?? commit}.`);
  return true;
}

/** Without `saved`, works out what the current checkout is about. With it, continues that review. */
export async function openReview(git: Git, backend: BackendId, report: Report, saved?: ReviewState): Promise<Opened | undefined> {
  report('Finding the pull request');
  let headSha: string;
  try {
    headSha = await git.head();
  } catch {
    throw new UserError('This repository has no commits yet. Commit your files first, then review that commit.');
  }
  const conn = await connect(git);
  const store = new ReviewStore(git.commonDir);
  const branch = await git.branch();
  const canAsk = conn.github && conn.remotes && (!saved || saved.pr);
  const found = !canAsk ? undefined : saved ? await samePull(conn.github!, conn.remotes!, saved) : await findPull(git, conn.github!, conn.remotes!, headSha);
  // A single commit never changes, and without GitHub there is no telling what is new in a PR.
  if (saved && (saved.pr ? !found : saved.key.startsWith('commit-'))) return { git, store, state: { ...saved, branch: branch ?? saved.branch } };

  let pr = found?.pr;
  let github = found?.github ?? conn.github;
  if (pr && found && pr.headSha !== headSha) {
    headSha = await reconcile(git, pr, found.remote, headSha);
    if (!headSha) return undefined;
  }

  let mergeBase: string | undefined;
  let local: LocalReview | undefined;
  if (pr && found) {
    report(`Finding where it split off from ${pr.baseRef}`);
    mergeBase = await pullBase(git, pr, found.remote, headSha);
  } else {
    github = undefined;
    local = saved ? await sameScope(git, saved, headSha) : await pickLocal(git, headSha);
    if (!local) return undefined;
    mergeBase = local.from;
  }

  report('Splitting the diff');
  const chunks = toChunks(parseDiff(await git.diff(mergeBase, headSha)));
  if (!chunks.length) throw new UserError('There is nothing to review here: no files changed.');

  const repo = pr ? github?.repo : conn.repo;
  const title = pr?.title ?? local?.title ?? headSha.slice(0, 8);
  let threads: RemoteThread[] = [];
  let conversation: ReviewState['conversation'];
  if (pr && github) {
    report('Loading review threads');
    try {
      ({ threads, conversation } = await github.discussion(pr.number, headSha));
    } catch (e) {
      void vscode.window.showWarningMessage(`Could not load existing review threads: ${messageOf(e)}`);
    }
  }
  const fresh: NewReview = {
    key: pr && repo ? `${repo.host}-${repo.owner}-${repo.name}-pr-${pr.number}` : (local?.key ?? `branch-${title}`),
    base: pr ? `${pr.baseRef} at ${mergeBase.slice(0, 7)}` : local?.base,
    repo, pr, title, mergeBase, headSha, branch, chunks, threads, conversation, backend,
  };
  const state = await decide(git, store, fresh, github, found?.remote);
  return state && { git, store, state, github, me: await github?.login() };
}

/** Local checkout and PR head disagree: let the reviewer choose which one to review. */
async function reconcile(git: Git, pr: PullRequest, remote: string, local: string): Promise<string> {
  await git.ensureCommit(pr.headSha, remote);
  const behind = (await git.mergeBase(local, pr.headSha)) === local;
  const update = 'Update and review';
  const keep = 'Review my checkout';
  const choice = await vscode.window.showWarningMessage(
    behind
      ? `Your checkout is behind PR #${pr.number}.`
      : `Your checkout differs from what is pushed to PR #${pr.number}. GitHub may reject comments on commits it does not have.`,
    { modal: true },
    ...(behind ? [update, keep] : [keep]),
  );
  if (choice === keep) return local;
  if (choice !== update) return '';
  await git.run(['merge', '--ff-only', pr.headSha]);
  return pr.headSha;
}

interface LocalReview {
  from: string;
  title: string;
  key: string;
  base: string;
}
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** Without a PR, choose what to review. Skips the question when there is only one possible answer. */
async function pickLocal(git: Git, head: string): Promise<LocalReview | undefined> {
  const [scopes, name] = await Promise.all([git.localScopes(head), git.branch()]);
  const branch = name ?? head.slice(0, 8);
  const describe = (s: LocalScope): { label: string; detail: string; review: LocalReview } => {
    if (s.kind === 'branch')
      return {
        label: `Changes since ${s.name}`,
        detail: `${count(s.ahead!, 'commit')} since the split at ${s.from.slice(0, 7)}${s.behind ? `, without ${s.behind} newer on ${s.name}` : ''}`,
        review: { from: s.from, title: branch, key: `branch-${branch}`, base: `${s.name} at ${s.from.slice(0, 7)}` },
      };
    if (s.kind === 'commit') return { label: 'Latest commit only', detail: s.name, review: { from: s.from, title: s.name, key: `commit-${head}`, base: `the previous commit, ${s.from.slice(0, 7)}` } };
    // One key for the whole project, so later commits continue the same review.
    return { label: 'The whole project', detail: 'Every file, from the first commit on', review: { from: s.from, title: scopes.length === 1 ? s.name : `Everything on ${branch}`, key: `all-${branch}`, base: '' } };
  };
  const options = scopes.map(describe);
  if (options.length === 1) return options[0].review;
  const other = { label: 'Compare with another branch or commit…', detail: 'Only what changed since the split from it', review: undefined };
  const pick = await vscode.window.showQuickPick<vscode.QuickPickItem & { review?: LocalReview }>([...options, other], {
    title: 'Review without a pull request',
    placeHolder: 'No open pull request was found for this checkout. What do you want to review?',
    ignoreFocusOut: true,
  });
  if (!pick || pick.review) return pick?.review;
  const ref = await pickRef(git);
  if (!ref) return undefined;
  await git.refresh(ref);
  const fork = await git.forkPoint(ref, head);
  if (!fork) throw new UserError(`${branch} shares no history with ${ref}.`);
  if (!fork.ahead) throw new UserError(`${ref} already contains everything on ${branch}.`);
  return { from: fork.sha, title: branch, key: `branch-${branch}`, base: `${ref} at ${fork.sha.slice(0, 7)}` };
}

async function pickRef(git: Git): Promise<string | undefined> {
  const typed = 'Enter a commit or tag…';
  const pick = await vscode.window.showQuickPick([...(await git.branches()).map((b) => ({ label: b.name, description: b.updated })), { label: typed, description: '' }], {
    title: 'Compare with',
    placeHolder: 'Changes since the split from this branch are reviewed',
    ignoreFocusOut: true,
  });
  if (pick?.label !== typed) return pick?.label;
  const ref = await vscode.window.showInputBox({
    title: 'Compare with',
    prompt: 'Commit or tag',
    ignoreFocusOut: true,
    validateInput: async (v) => ((await git.has(v.trim() || '-')) ? undefined : 'Not a known commit or tag'),
  });
  return ref?.trim();
}

/**
 * Where the PR branch split off from its base, which is what GitHub diffs against. The base commit GitHub reports
 * can be older than the main the branch last merged, so prefer the base branch's current tip.
 */
async function pullBase(git: Git, pr: PullRequest, remote: string, head: string): Promise<string> {
  const tip = await git.remoteTip(remote, pr.baseRef);
  const fork = tip && (await git.mergeBase(tip, head));
  if (fork && fork !== head) return fork;
  if (!(await git.ensureCommit(pr.baseSha, remote))) throw new UserError(`Could not fetch ${pr.baseRef} from ${remote}.`);
  const old = await git.mergeBase(pr.baseSha, head);
  if (!old) throw new UserError('This branch shares no history with its base. If the clone is shallow, run "git fetch --unshallow".');
  return old;
}

async function decide(git: Git, store: ReviewStore, fresh: NewReview, github: GitHub | undefined, remote: string | undefined): Promise<ReviewState | undefined> {
  const saved = await store.load(fresh.key);
  if (saved && saved.headSha === fresh.headSha && saved.mergeBase === fresh.mergeBase) {
    if (saved.submitted) {
      const show = 'Show the finished review';
      const again = 'Review everything again';
      const pick = await vscode.window.showQuickPick([show, again], { title: 'Next review round', placeHolder: `Nothing has changed since you finished round ${saved.round}.`, ignoreFocusOut: true });
      if (!pick) return undefined;
      if (pick === again) return nextRound(saved, fresh, false);
    }
    // Same commits: pick up exactly where the reviewer left off, with fresh PR data.
    return { ...saved, pr: fresh.pr, repo: fresh.repo, threads: fresh.threads, conversation: fresh.conversation, base: fresh.base, branch: fresh.branch ?? saved.branch };
  }
  if (saved) {
    const carry = await askCarry(
      saved.submitted ? `You finished round ${saved.round} of this review, and the code has changed since.` : saved.headSha === fresh.headSha ? 'You started this review against a different base.' : 'The code has changed since you started this review.',
      'Chunks you cleared that have not changed',
    );
    return carry === undefined ? undefined : nextRound(saved, fresh, carry);
  }
  if (!fresh.pr || !github || !remote) return freshState(fresh);

  // No local state, but GitHub may know about a review done elsewhere.
  const last = await github.myLastReview(fresh.pr.number);
  if (!last || !(await git.ensureCommit(last.commit, remote))) return freshState(fresh);
  const tip = await git.remoteTip(remote, fresh.pr.baseRef);
  const oldBase = await git.mergeBase(tip ?? fresh.pr.baseSha, last.commit);
  if (!oldBase) return freshState(fresh);
  const old = last.commit === fresh.headSha ? fresh.chunks : toChunks(parseDiff(await git.diff(oldBase, last.commit)));
  const when = last.submittedAt ? ` on ${new Date(last.submittedAt).toLocaleDateString()}` : '';
  const kind = last.state.toLowerCase().replace(/_/g, ' ');
  // Even a single reply counts as a "commented" review on GitHub, so it does not show that everything was read.
  const sawAll = last.state !== 'COMMENTED';
  const carry = await askCarry(`You already reviewed this PR on GitHub${when} (${kind}, at ${last.commit.slice(0, 7)}).`, 'Everything that has not changed since that review', sawAll);
  if (carry === undefined) return undefined;
  const prev = freshState({ ...fresh, chunks: old, headSha: last.commit, mergeBase: oldBase });
  // Files with open threads need another look even where the code is the same.
  const open = new Set(fresh.threads.filter((t) => !t.resolved).map((t) => t.path));
  prev.carried = old.filter((c) => !open.has(c.path)).map((c) => c.id);
  prev.submitted = {
    round: 1,
    headSha: last.commit,
    submittedAt: last.submittedAt,
    event: last.state === 'APPROVED' ? 'APPROVE' : last.state === 'CHANGES_REQUESTED' ? 'REQUEST_CHANGES' : 'COMMENT',
  };
  return nextRound(prev, fresh, carry);
}

async function askCarry(message: string, skipped: string, sawAll = true): Promise<boolean | undefined> {
  const fresh = { label: 'Only what is new', detail: `${skipped} will be skipped.`, carry: true };
  const all = { label: 'Everything again', detail: 'Go through the whole diff from the start.', carry: false };
  const pick = await vscode.window.showQuickPick(sawAll ? [fresh, all] : [all, fresh], { title: 'Next review round', placeHolder: message, ignoreFocusOut: true });
  return pick?.carry;
}

/** Choose an open PR and check it out on a local branch. Returns false when cancelled. */
export async function checkoutPull(git: Git): Promise<boolean> {
  const conn = await connect(git);
  if (!conn.repo) throw new UserError('This repository has no GitHub remote to list pull requests from.');
  if (!conn.github) {
    if (conn.unreachable) return false; // already explained
    const gh = !!findProgram('gh');
    throw new NeedsTool(`Sign in to GitHub to list pull requests. If the editor cannot do that ${place()}, ${gh ? 'log in' : 'install and log in'} with the GitHub CLI, then try again.`, 'gh', gh ? 'login' : 'install');
  }
  const { github } = conn;
  const remote = conn.remotes.find((r) => r.repo === github.repo)!.name;
  type Item = vscode.QuickPickItem & { pull: PullSummary };
  const pick = await vscode.window.showQuickPick<Item>(
    github.openPulls().then((ps) =>
      ps.map(
        (p): Item => ({
          label: `#${p.number} ${p.title}`,
          description: [p.author, p.draft ? 'draft' : '', p.requested ? 'your review is requested' : ''].filter(Boolean).join(' · '),
          detail: p.headRef,
          pull: p,
        }),
      ),
    ),
    { title: `Pull requests in ${github.repo.owner}/${github.repo.name}`, placeHolder: 'Choose a pull request to check out and review', matchOnDescription: true, matchOnDetail: true },
  );
  if (!pick) return false;
  const n = pick.pull.number;
  const branch = `reviewquest/pr-${n}`;
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Checking out #${n}` }, async () => {
    await git.run(['fetch', '--no-tags', remote, `refs/pull/${n}/head`]);
    const target = (await git.run(['rev-parse', 'FETCH_HEAD'])).trim();
    if (!(await git.has(`refs/heads/${branch}`))) return void (await git.run(['checkout', '-b', branch, target]));
    await git.run(['checkout', branch]);
    // After a force-push this fails instead of discarding commits the user may have made on the branch.
    try {
      await git.run(['merge', '--ff-only', target]);
    } catch {
      const reset = 'Reset branch';
      const answer = await vscode.window.showWarningMessage(
        `#${n} was force-pushed, so your local branch ${branch} no longer matches it. Reset the branch to the PR? Commits that exist only on it will be dropped.`,
        { modal: true },
        reset,
      );
      if (answer !== reset) throw new UserError('Checkout cancelled.');
      if (await git.isDirty()) throw new UserError('Commit or stash your changes first.');
      await git.run(['reset', '--keep', target]);
    }
  });
  return true;
}

export const absolute = (git: Git, file: string) => vscode.Uri.file(path.join(git.root, file));
