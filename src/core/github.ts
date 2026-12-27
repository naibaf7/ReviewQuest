import type { Draft, PullRequest, RemoteComment, RemoteThread, RepoRef, ReviewEvent } from './types';

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface PastReview {
  commit: string;
  state: string;
  submittedAt: string;
}
export interface PullSummary {
  number: number;
  title: string;
  author: string;
  headRef: string;
  draft: boolean;
  requested: boolean;
}

interface ApiPull {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  state: string;
  draft?: boolean;
  user: { login: string } | null;
  base: { ref: string; sha: string; repo: { full_name: string } };
  head: { ref: string; sha: string };
  requested_reviewers?: { login: string }[];
}

const toPull = (p: ApiPull): PullRequest => ({
  number: p.number,
  title: p.title,
  body: p.body ?? '',
  author: p.user?.login ?? 'ghost',
  url: p.html_url,
  baseRef: p.base.ref,
  baseSha: p.base.sha,
  headRef: p.head.ref,
  headSha: p.head.sha,
});

interface ApiComment {
  user: { login: string } | null;
  body: string;
  html_url: string;
  created_at: string;
}
const toComment = (c: ApiComment): RemoteComment => ({ author: c.user?.login ?? 'ghost', body: c.body, url: c.html_url, at: c.created_at });
const VERDICT: Record<string, string> = { APPROVED: 'Approved', CHANGES_REQUESTED: 'Requested changes', DISMISSED: 'Dismissed review' };

export class GitHub {
  private readonly rest: string;
  private readonly graphql: string;
  private me?: Promise<string>;

  constructor(
    readonly repo: RepoRef,
    private readonly token: string,
    private readonly apiBase?: string,
  ) {
    const dotcom = repo.host === 'github.com';
    this.rest = apiBase ?? (dotcom ? 'https://api.github.com' : `https://${repo.host}/api/v3`);
    this.graphql = apiBase ? `${apiBase}/graphql` : dotcom ? 'https://api.github.com/graphql' : `https://${repo.host}/api/graphql`;
  }

  /** The same account, looking at another repository on the same host. */
  at(repo: RepoRef): GitHub {
    const other = new GitHub(repo, this.token, this.apiBase);
    other.me = this.me;
    return other;
  }

  private async request<T>(method: string, url: string, body?: unknown): Promise<T> {
    const res = await fetch(url.startsWith('http') ? url : this.rest + url, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${this.token}`,
        'user-agent': 'ReviewQuest',
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      /* non-JSON error page */
    }
    if (!res.ok) {
      const details = (json?.errors ?? []).map((e: any) => (typeof e === 'string' ? e : (e.message ?? `${e.field ?? ''} ${e.code ?? ''}`.trim())));
      throw new GitHubError([json?.message ?? `HTTP ${res.status}`, ...details].join(': '), res.status);
    }
    return json as T;
  }
  private get base() {
    return `/repos/${this.repo.owner}/${this.repo.name}`;
  }
  private async pages<T>(url: string): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page <= 30; page++) {
      const batch = await this.request<T[]>('GET', `${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all;
  }

  login(): Promise<string> {
    return (this.me ??= this.request<{ login: string }>('GET', '/user').then((u) => u.login));
  }

  async pull(n: number): Promise<PullRequest> {
    return toPull(await this.request<ApiPull>('GET', `${this.base}/pulls/${n}`));
  }

  async openPulls(): Promise<PullSummary[]> {
    const [me, pulls] = await Promise.all([
      this.login(),
      this.request<ApiPull[]>('GET', `${this.base}/pulls?state=open&sort=updated&direction=desc&per_page=100`),
    ]);
    return pulls
      .map((p) => ({
        number: p.number,
        title: p.title,
        author: p.user?.login ?? 'ghost',
        headRef: p.head.ref,
        draft: !!p.draft,
        requested: !!p.requested_reviewers?.some((r) => r.login === me),
      }))
      .sort((a, b) => +b.requested - +a.requested);
  }

  /** The open PR for a checkout: by explicit number, then by commit, then by branch name. */
  async findPull(hint: { number?: number; sha: string; branch?: string; headOwner?: string }): Promise<PullRequest | undefined> {
    if (hint.number) return this.pull(hint.number);
    const full = `${this.repo.owner}/${this.repo.name}`.toLowerCase();
    const usable = (p: ApiPull) => p.state === 'open' && p.base.repo.full_name.toLowerCase() === full;
    try {
      const hit = (await this.request<ApiPull[]>('GET', `${this.base}/commits/${hint.sha}/pulls`)).filter(usable);
      const best = hit.find((p) => p.head.sha === hint.sha) ?? hit.find((p) => p.head.ref === hint.branch);
      if (best) return toPull(best);
    } catch (e) {
      // 404/422: the commit has not been pushed.
      if (!(e instanceof GitHubError) || ![404, 422].includes(e.status)) throw e;
    }
    if (!hint.branch) return undefined;
    const q = encodeURIComponent(`${hint.headOwner ?? this.repo.owner}:${hint.branch}`);
    const found = (await this.request<ApiPull[]>('GET', `${this.base}/pulls?state=open&head=${q}`)).find(usable);
    return found && toPull(found);
  }

  async myLastReview(n: number): Promise<PastReview | undefined> {
    const [me, reviews] = await Promise.all([
      this.login(),
      this.pages<{ user: { login: string } | null; state: string; commit_id: string | null; submitted_at?: string }>(`${this.base}/pulls/${n}/reviews`),
    ]);
    const mine = reviews.filter((r) => r.user?.login === me && r.commit_id && r.state !== 'PENDING');
    const last = mine[mine.length - 1];
    return last && { commit: last.commit_id!, state: last.state, submittedAt: last.submitted_at ?? '' };
  }

  /** Everything people wrote on a PR. Line numbers are those of `head`, or missing when a comment is not on it. */
  async discussion(n: number, head: string): Promise<{ threads: RemoteThread[]; conversation: RemoteComment[] }> {
    const threads: RemoteThread[] = [];
    let conversation: RemoteComment[] = [];
    let cursor: string | null = null;
    do {
      const pr: any = (
        await this.query(
          `query($owner:String!,$name:String!,$n:Int!,$cursor:String,$first:Boolean!){repository(owner:$owner,name:$name){pullRequest(number:$n){
          headRefOid
          comments(last:100)@include(if:$first){nodes{author{login} body url createdAt}}
          reviews(last:100)@include(if:$first){nodes{author{login} body url state submittedAt}}
          reviewThreads(first:100,after:$cursor){pageInfo{hasNextPage endCursor}nodes{id isResolved isOutdated path line originalLine diffSide viewerCanReply viewerCanResolve viewerCanUnresolve
          comments(first:100){nodes{databaseId author{login} body url createdAt originalCommit{oid}}}}}}}}`,
          { owner: this.repo.owner, name: this.repo.name, n, cursor, first: !cursor },
        )
      ).repository.pullRequest;
      if (!cursor) {
        const said = (c: any): RemoteComment => ({ author: c.author?.login ?? 'ghost', body: c.body, url: c.url, at: c.createdAt ?? c.submittedAt ?? undefined });
        conversation = [...(pr.comments?.nodes ?? []).map(said), ...(pr.reviews?.nodes ?? []).filter((r: any) => r.state !== 'PENDING' && (r.body || r.state !== 'COMMENTED')).map((r: any) => ({ ...said(r), verdict: VERDICT[r.state] }))].sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''));
      }
      for (const t of pr.reviewThreads.nodes) {
        const first = t.comments.nodes[0];
        // GitHub gives the line in the PR's newest commit, which may not be the one being reviewed.
        const line = !pr.headRefOid || pr.headRefOid === head ? t.line : first?.originalCommit?.oid === head ? t.originalLine : undefined;
        threads.push({
          id: t.id,
          path: t.path,
          line: line ?? undefined,
          side: t.diffSide,
          resolved: t.isResolved,
          outdated: t.isOutdated,
          comments: t.comments.nodes.map((c: any) => ({ author: c.author?.login ?? 'ghost', body: c.body, url: c.url, at: c.createdAt })),
          replyTo: first?.databaseId,
          canReply: !!t.viewerCanReply && !!first?.databaseId,
          canResolve: !!(t.isResolved ? t.viewerCanUnresolve : t.viewerCanResolve),
        });
      }
      const page: any = pr.reviewThreads.pageInfo;
      cursor = page.hasNextPage ? page.endCursor : null;
    } while (cursor);
    return { threads, conversation };
  }
  private async query(query: string, variables: object): Promise<any> {
    const res = await this.request<any>('POST', this.graphql, { query, variables });
    if (res.errors?.length) throw new GitHubError(res.errors[0].message, 200);
    return res.data;
  }

  /** Published right away, unlike the comments of a review. */
  async reply(n: number, commentId: number, body: string): Promise<RemoteComment> {
    return toComment(await this.request<ApiComment>('POST', `${this.base}/pulls/${n}/comments/${commentId}/replies`, { body }));
  }
  async comment(n: number, body: string): Promise<RemoteComment> {
    return toComment(await this.request<ApiComment>('POST', `${this.base}/issues/${n}/comments`, { body }));
  }
  async setResolved(threadId: string, resolved: boolean): Promise<void> {
    await this.query(`mutation($id:ID!){${resolved ? 'resolveReviewThread' : 'unresolveReviewThread'}(input:{threadId:$id}){thread{id}}}`, { id: threadId });
  }

  async submitReview(n: number, commit: string, event: ReviewEvent, body: string, drafts: Draft[]): Promise<{ url: string }> {
    const res = await this.request<{ html_url: string }>('POST', `${this.base}/pulls/${n}/reviews`, reviewPayload(commit, event, body, drafts));
    return { url: res.html_url };
  }
}

/** Comments whose line left the diff would make GitHub reject the whole review, so they move into the body. */
export function reviewPayload(commit: string, event: ReviewEvent, body: string, drafts: Draft[]) {
  const stale = drafts.filter((d) => d.stale);
  const extra = stale.map((d) => `**${d.path}** (previously line ${d.line})\n\n${d.body}`);
  return {
    commit_id: commit,
    event,
    body: [body.trim(), ...extra].filter(Boolean).join('\n\n---\n\n'),
    comments: drafts
      .filter((d) => !d.stale)
      .map((d) => ({
        path: d.path,
        body: d.body,
        side: d.side,
        line: d.line,
        ...(d.startLine && d.startLine < d.line ? { start_line: d.startLine, start_side: d.side } : {}),
      })),
  };
}

export function reviewMarkdown(title: string, body: string, drafts: Draft[]): string {
  return [
    `# Review: ${title}`,
    body.trim(),
    ...drafts.map((d) => `### \`${d.path}:${d.startLine && d.startLine < d.line ? `${d.startLine}-` : ''}${d.line}\`${d.side === 'LEFT' ? ' (removed)' : ''}\n\n${d.body}`),
  ]
    .filter(Boolean)
    .join('\n\n');
}
