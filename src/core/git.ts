import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { findProgram } from './find';
import type { RepoRef } from './types';

export class GitError extends Error {
  /** Files with uncommitted changes that made git refuse to switch. */
  get inTheWay(): string[] {
    return /would be overwritten/.test(this.message) ? [...this.message.matchAll(/^\t(.+)$/gm)].map((m) => m[1]) : [];
  }
}

export class GitMissing extends GitError {}

/** A range that can be reviewed without a pull request. `from` is a commit, or the empty tree for "all". */
export interface LocalScope {
  kind: 'branch' | 'commit' | 'all';
  from: string;
  /** Name of the base for "branch", otherwise the commit's subject. */
  name: string;
  /** For "branch": commits since the split on this side and on the base's. */
  ahead?: number;
  behind?: number;
}

export class Git {
  private constructor(
    readonly root: string,
    readonly commonDir: string,
    /** Differs from `commonDir` in a linked worktree, which has a HEAD of its own. */
    readonly gitDir: string,
  ) {}

  static async open(dir: string): Promise<Git> {
    const root = (await run(dir, ['rev-parse', '--show-toplevel'])).trim();
    const common = (await run(root, ['rev-parse', '--git-common-dir'])).trim();
    const own = (await run(root, ['rev-parse', '--absolute-git-dir'])).trim();
    return new Git(root, path.resolve(root, common), own);
  }

  run(args: string[]) {
    return run(this.root, args);
  }
  private async tryRun(args: string[], timeout?: number): Promise<string | undefined> {
    try {
      return (await run(this.root, args, timeout)).trim();
    } catch {
      return undefined;
    }
  }

  async head() {
    return (await this.run(['rev-parse', 'HEAD'])).trim();
  }
  /** Undefined when HEAD is detached. */
  branch() {
    return this.tryRun(['symbolic-ref', '--short', '-q', 'HEAD']);
  }
  /**
   * Check out a branch, or a commit when there is no branch. Unlike "checkout", "switch" also refuses in the middle
   * of a merge or rebase, and never touches uncommitted changes: they come along, or git stops before doing anything.
   */
  async switchTo(to: { branch: string } | { commit: string }) {
    await this.run('branch' in to ? ['switch', '--no-guess', to.branch] : ['switch', '--detach', to.commit]);
  }
  config(key: string) {
    return this.tryRun(['config', '--get', key]);
  }
  async isDirty() {
    return (await this.run(['status', '--porcelain', '--untracked-files=no'])).trim() !== '';
  }
  async isModified(file: string) {
    return (await this.run(['status', '--porcelain', '--', `:(literal)${file}`])).trim() !== '';
  }
  mergeBase(a: string, b: string) {
    return this.tryRun(['merge-base', a, b]);
  }
  async has(sha: string) {
    return (await this.tryRun(['cat-file', '-e', `${sha}^{commit}`])) !== undefined;
  }
  async ensureCommit(sha: string, remote: string): Promise<boolean> {
    if (await this.has(sha)) return true;
    await this.tryRun(['fetch', '--no-tags', remote, sha]);
    return this.has(sha);
  }
  show(sha: string, file: string) {
    return this.run(['show', `${sha}:${file}`]);
  }

  diff(from: string, to: string) {
    // Every option a user's git config could change is pinned, so the result matches GitHub's.
    return this.run([
      '-c', 'core.quotePath=false',
      'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--diff-algorithm=myers', '--submodule=short',
      '-M', '-U3', '--inter-hunk-context=0', '--src-prefix=a/', '--dst-prefix=b/', from, to, '--',
    ]);
  }

  async remotes(): Promise<{ name: string; repo: RepoRef }[]> {
    const out = (await this.tryRun(['remote', '-v'])) ?? '';
    const seen = new Map<string, RepoRef>();
    for (const line of out.split('\n')) {
      const m = /^(\S+)\s+(\S+)\s+\(fetch\)/.exec(line);
      const repo = m && parseRemote(m[2]);
      if (m && repo) seen.set(m[1], repo);
    }
    // Fork workflows keep the PR's target in "upstream".
    const rank = (n: string) => (n === 'upstream' ? 0 : n === 'origin' ? 1 : 2);
    return [...seen].map(([name, repo]) => ({ name, repo })).sort((a, b) => rank(a.name) - rank(b.name));
  }

  /**
   * Bring a remote-tracking branch such as "origin/main" up to date. With a stale one, commits the branch has
   * since taken from main would look like its own. Best effort: offline, the last known state has to do.
   */
  async refresh(ref: string): Promise<void> {
    const remotes = ((await this.tryRun(['remote'])) ?? '').split('\n').filter(Boolean);
    const remote = remotes.find((r) => ref.startsWith(`${r}/`));
    if (remote) await this.tryRun(['fetch', '--no-tags', remote, ref.slice(remote.length + 1)], 20_000);
  }

  /** The current tip of a branch on a remote, without relying on any local ref. */
  async remoteTip(remote: string, branch: string): Promise<string | undefined> {
    if ((await this.tryRun(['fetch', '--no-tags', remote, `refs/heads/${branch}`], 60_000)) === undefined) return undefined;
    return this.tryRun(['rev-parse', '--verify', '-q', 'FETCH_HEAD^{commit}']);
  }

  /** Where `head` split off from `ref`: the commit GitHub also compares a pull request with. */
  async forkPoint(ref: string, head: string): Promise<{ sha: string; ahead: number; behind: number } | undefined> {
    const sha = await this.mergeBase(ref, head);
    if (!sha) return undefined;
    const [behind, ahead] = (await this.run(['rev-list', '--left-right', '--count', `${ref}...${head}`])).trim().split(/\s+/).map(Number);
    return { sha, ahead, behind };
  }

  /** What there is to review at `head`. A first commit has nothing before it, so only "all" is left. */
  async localScopes(head: string): Promise<LocalScope[]> {
    const [base, parent, emptyTree, subject] = await Promise.all([
      this.mainBase(head),
      this.tryRun(['rev-parse', '--verify', '-q', `${head}^1`]),
      this.run(['hash-object', '-t', 'tree', '/dev/null']),
      this.run(['log', '-1', '--format=%s', head]),
    ]);
    const scopes: LocalScope[] = [];
    if (base) scopes.push({ kind: 'branch', from: base.sha, name: base.ref, ahead: base.ahead, behind: base.behind });
    if (parent) scopes.push({ kind: 'commit', from: parent, name: subject.trim() });
    scopes.push({ kind: 'all', from: emptyTree.trim(), name: subject.trim() });
    return scopes;
  }

  /**
   * The main branch this work split off from. Local and remote main can disagree, so take the one that leaves
   * the fewest commits to review; the others would add commits that are already on main.
   */
  private async mainBase(head: string) {
    const remoteHead = await this.tryRun(['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD']);
    const refs = [...new Set([remoteHead, 'origin/main', 'origin/master', 'main', 'master'])];
    const real: string[] = [];
    for (const r of refs) if (r && (await this.has(r))) real.push(r);
    if (real[0]) await this.refresh(real[0]);
    const forks = await Promise.all(real.map(async (ref) => ({ ref, ...(await this.forkPoint(ref, head)) })));
    return forks
      .filter((f): f is { ref: string; sha: string; ahead: number; behind: number } => !!f.ahead)
      .reduce<{ ref: string; sha: string; ahead: number; behind: number } | undefined>((best, f) => (best && best.ahead <= f.ahead ? best : f), undefined);
  }

  /** Branches to compare with, most recently used first. */
  async branches(): Promise<{ name: string; updated: string }[]> {
    const [out, current] = await Promise.all([
      this.run(['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)%09%(symref)%09%(committerdate:relative)', 'refs/heads', 'refs/remotes']),
      this.branch(),
    ]);
    return out
      .split('\n')
      .map((l) => l.split('\t'))
      .filter(([name, symref]) => name && !symref && name !== current)
      .map(([name, , updated]) => ({ name, updated }));
  }
}

export function parseRemote(url: string): RepoRef | undefined {
  const m =
    /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url) ??
    /^(?:[^@/]+@)?([^/:]+):([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
  return m ? { host: m[1].toLowerCase(), owner: m[2], name: m[3] } : undefined;
}

function run(cwd: string, args: string[], timeout = 0): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(
      findProgram('git') ?? 'git',
      args,
      { cwd, timeout, maxBuffer: 512 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        // macOS has a stand-in for git that only asks for the developer tools.
        const missing = (err.code as unknown) === 'ENOENT' ? !findProgram('git') : /xcode-select|xcrun: error/.test(stderr);
        reject(missing ? new GitMissing('Git was not found') : new GitError(stderr.trim() || err.message));
      },
    ),
  );
}
