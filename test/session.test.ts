import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { AgentError, type Agent, type RunRequest } from '../src/core/agents/types';
import { parseDiff, toChunks } from '../src/core/diff';
import { Git } from '../src/core/git';
import { GitHub, GitHubError } from '../src/core/github';
import { freshState, nextRound, ReviewSession, type NewReview } from '../src/core/session';
import { branchesOf, ProfileStore, ReviewStore } from '../src/core/store';
import type { Explain, PullRequest } from '../src/core/types';
import { numbered, Repo, tmp } from './helpers';

class FakeAgent implements Agent {
  id: 'claude' | 'grok' = 'claude';
  canFork = true;
  calls: RunRequest[] = [];
  fail?: AgentError;
  missing = new Set<string>();
  active = 0;
  overlap = 0;
  async run(req: RunRequest) {
    this.calls.push(req);
    this.overlap = Math.max(this.overlap, ++this.active);
    await new Promise((r) => setTimeout(r, 5));
    this.active--;
    if (this.fail) throw this.fail;
    req.onUsage?.({ tokens: { input: 10, cacheWrite: 0, cacheRead: 0, output: 1 }, model: 'm' });
    if (req.resume && this.missing.has(req.resume)) throw new AgentError('gone', 'session-missing');
    const sessionId = req.resume && !(req.fork && this.canFork) ? req.resume : `s${this.calls.length}`;
    const ids = [...new Set([...req.prompt.matchAll(/^### (c\d+) /gm)].map((m) => m[1]))];
    const props = (req.schema as any)?.properties;
    if (props?.quests) return { text: '', sessionId, json: { intent: 'Do it', summary: 'S', watchOuts: [], quests: [{ title: 'One', goal: 'g', why: 'w', risk: 4, chunkIds: ids.slice(0, 2) }, { title: 'Two', goal: 'g', why: 'w', risk: 1, chunkIds: ids.slice(2) }] } };
    if (props?.quiz) return { text: '', sessionId, json: { briefing: 'b', questions: [], quiz: { question: 'q', options: ['a', 'b'], answer: 1, explanation: 'x' }, chunks: ids.map((id) => ({ id, explanation: id, focus: [{ line: this.lineOf(req.prompt, id), endLine: 0, side: 'RIGHT', severity: 'warn', note: 'n' }], links: [] })) } };
    req.onText?.('Because.');
    return { text: 'Because.', sessionId };
  }
  private lineOf = (prompt: string, id: string) => Number(/\n\s+(\d+) \+/.exec(prompt.slice(prompt.indexOf(`### ${id} `)))![1]);
  async models() {
    return [];
  }
}

const pr: PullRequest = { number: 7, title: 'T', body: '', author: 'ann', url: 'https://x', baseRef: 'main', baseSha: '', headRef: 'f', headSha: '' };

const servers: http.Server[] = [];
after(() => servers.forEach((s) => s.close()));
async function api(handler: (method: string, url: string, body: any) => [number, unknown]) {
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d)).on('end', () => {
      const [status, json] = handler(req.method!, req.url!, b ? JSON.parse(b) : undefined);
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return new GitHub({ host: 'github.com', owner: 'o', name: 'r' }, 'tok', `http://127.0.0.1:${(server.address() as any).port}`);
}

async function setup(github?: GitHub) {
  const r = new Repo();
  for (const f of ['a', 'b', 'c']) r.write(`${f}.ts`, numbered(60));
  const base = r.commit();
  for (const f of ['a', 'b', 'c']) r.write(`${f}.ts`, numbered(60).replace('line 30\n', `new ${f}\n`));
  const head = r.commit();
  const git = await Git.open(r.dir);
  const input: NewReview = { key: 'k', repo: { host: 'github.com', owner: 'o', name: 'r' }, pr, title: 'T', mergeBase: base, headSha: head, chunks: toChunks(parseDiff(await git.diff(base, head))), threads: [], backend: 'claude' };
  const agent = new FakeAgent();
  const store = new ReviewStore(git.commonDir);
  const profiles = new ProfileStore(path.join(tmp(), 'profile.json'));
  const make = (state = freshState(input), look?: () => Promise<void>, explain?: () => Explain) =>
    new ReviewSession(state, { look, explain, root: r.dir, store, profiles, agent: () => agent, github, budget: 1e6, gamified: () => true, onChange() {}, onDelta() {}, onReward() {} });
  return { r, git, input, agent, store, profiles, make };
}
const until = async (f: () => unknown) => {
  for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(f(), 'timed out');
};

test('a whole review: plan, walk, discuss, comment, post, then a second round', async () => {
  const posts: any[] = [];
  const github = await api((m, url, body) => (m === 'POST' && url === '/repos/o/r/pulls/7/reviews' ? (posts.push(body), [200, { html_url: 'https://posted' }]) : [404, { message: 'Not Found' }]));
  const { r, git, input, agent, store, profiles, make } = await setup(github);
  const s = make();
  await s.plan();
  assert.deepEqual(s.view().quests.map((q) => q.total), [2, 1]);

  s.openQuest('q1');
  await until(() => s.state.details.q1 && s.state.details.q2); // the next quest is prepared ahead of time
  assert.ok(agent.calls.slice(1).every((c) => c.resume === 's1' && c.fork));
  assert.equal(s.view().chunk!.chunk.path, 'a.ts');
  assert.equal(JSON.stringify(s.view().quest!.quiz).includes('answer'), false);

  await s.inspect(0);
  await s.inspect(0);
  await s.ask('why?');
  assert.equal(agent.calls.at(-1)!.resume, s.state.questSessions.q1); // same session that analysed this quest
  assert.deepEqual(s.view().quest!.chat.map((m) => m.text), ['why?', 'Because.']);

  assert.match((await s.addDraft({ path: 'a.ts', side: 'RIGHT', line: 1, body: 'x' }))!, /part of the diff/);
  assert.equal(await s.addDraft({ path: 'a.ts', side: 'RIGHT', line: 30, startLine: 29, body: 'Rename this' }), undefined);
  await s.mark('flagged');
  assert.equal(s.view().chunk!.chunk.path, 'b.ts');
  await s.mark('cleared');
  assert.equal(s.screen, 'map');
  s.openQuest('q2');
  await s.mark('cleared');
  assert.equal(s.screen, 'finish');
  const v = s.view();
  assert.deepEqual([v.progress.done, v.progress.total, v.finish.suggested], [3, 3, 'REQUEST_CHANGES']);

  await s.submit('REQUEST_CHANGES', 'Please fix');
  assert.deepEqual(posts, [{ commit_id: input.headSha, event: 'REQUEST_CHANGES', body: 'Please fix', comments: [{ path: 'a.ts', body: 'Rename this', side: 'RIGHT', line: 30, start_line: 29, start_side: 'RIGHT' }] }]);
  await s.submit('REQUEST_CHANGES', 'again'); // a second click must not post twice
  assert.equal(posts.length, 1);
  const p = await profiles.load();
  assert.deepEqual([p.counts.spots, p.counts.questions, p.counts.comments, p.counts.reviews], [1, 1, 1, 1]);
  assert.equal(p.points, s.state.pointsEarned);
  await s.dispose();

  // The author pushes a fix to the flagged file only.
  const saved = (await store.load('k'))!;
  r.write('a.ts', numbered(60).replace('line 30\n', 'better a\n'));
  const head = r.commit();
  const next = nextRound(saved, { ...input, headSha: head, chunks: toChunks(parseDiff(await git.diff(input.mergeBase, head))) }, true);
  assert.equal(next.round, 2);
  assert.equal(next.usage.models['claude:m'].runs, 4); // plan, two quests, one question, kept across rounds
  const s2 = make(next);
  await s2.plan();
  assert.deepEqual([s2.view().carried, s2.view().progress.total], [2, 1]);
  assert.match(agent.calls.at(-1)!.prompt, /round 2/);
  assert.equal(agent.calls.at(-1)!.prompt.includes('new b'), false);
});

test('an unfinished review resumes, and drafts follow their line', async () => {
  const { r, git, input, store, make } = await setup();
  const s = make();
  await s.plan();
  s.openQuest('q1');
  await s.addDraft({ path: 'b.ts', side: 'RIGHT', line: 30, body: 'keep me' });
  await s.addDraft({ path: 'a.ts', side: 'RIGHT', line: 30, body: 'homeless' });
  await s.dispose();
  const saved = (await store.load('k'))!;
  assert.equal(saved.currentChunk, 'c1');

  r.write('b.ts', 'top\n' + numbered(60).replace('line 30\n', 'new b\n'));
  r.write('a.ts', numbered(60).replace('line 30\n', 'rewritten\n'));
  const head = r.commit();
  const next = nextRound(saved, { ...input, headSha: head, chunks: toChunks(parseDiff(await git.diff(input.mergeBase, head))) }, true);
  assert.equal(next.round, 1);
  assert.deepEqual(next.drafts.map((d) => [d.line, !!d.stale]), [[31, false], [30, true]]);
});

test('the review still works when the agent does not', async () => {
  const { agent, make } = await setup();
  agent.fail = new AgentError('Not logged in', 'auth');
  const s = make();
  await s.plan();
  const v = s.view();
  assert.equal(v.fallbackReason, 'Not logged in');
  assert.equal(v.progress.total, 3);
  assert.ok(v.planLoad.state === 'error' && v.planLoad.fix === 'login');
  s.openQuest('q1');
  await s.mark('cleared');
  assert.equal(s.view().progress.done, 1);
  agent.fail = undefined;
  await s.plan();
  assert.equal(s.view().fallbackReason, undefined);
});

test('lost sessions and switched backends start over from a recap', async () => {
  const { agent, make } = await setup();
  const s = make();
  await s.plan();
  s.openQuest('q1');
  await until(() => s.state.details.q1 && s.state.details.q2);
  agent.missing.add(s.state.questSessions.q1);
  await s.ask('still there?');
  assert.match(agent.calls.at(-1)!.prompt, /Current quest: One/);
  assert.equal(agent.calls.at(-1)!.resume, undefined);
  assert.equal(s.view().quest!.chat.at(-1)!.role, 'agent');
  agent.id = 'grok';
  await s.ask('and now?');
  assert.equal(agent.calls.at(-1)!.resume, undefined);
  assert.equal(s.state.backend, 'grok');
});

test('a backend that cannot fork never gets two calls into one session at once', async () => {
  const { agent, make } = await setup();
  agent.canFork = false;
  const s = make();
  await s.plan();
  agent.overlap = 0;
  s.openQuest('q1');
  s.openQuest('q2');
  await until(() => s.state.details.q1 && s.state.details.q2);
  assert.equal(agent.overlap, 1);
});

test('a failed post keeps everything for another try', async () => {
  const github = await api(() => [422, { message: 'Unprocessable Entity', errors: ['Line could not be resolved'] }]);
  const { make } = await setup(github);
  const s = make();
  await s.plan();
  await s.addDraft({ path: 'a.ts', side: 'RIGHT', line: 30, body: 'x' });
  await assert.rejects(s.submit('COMMENT', 'b'), (e: unknown) => e instanceof GitHubError && /Line could not be resolved/.test(e.message));
  assert.equal(s.state.submitted, undefined);
  assert.equal(s.state.drafts.length, 1);
  assert.equal(s.view().finish.busy, undefined);
});

test('finding the PR for a checkout, and my last review', async () => {
  const pull = (over: object) => ({ number: 7, title: 'T', body: null, html_url: 'u', state: 'open', user: { login: 'ann' }, base: { ref: 'main', sha: 'b', repo: { full_name: 'o/r' } }, head: { ref: 'f', sha: 'h' }, ...over });
  const gh = await api((_m, url) => {
    if (url === '/user') return [200, { login: 'me' }];
    if (url.startsWith('/repos/o/r/commits/h/pulls')) return [200, [pull({ number: 1, state: 'closed' }), pull({})]];
    if (url.startsWith('/repos/o/r/commits/')) return [422, { message: 'No commit found' }];
    if (url.includes('/pulls?') && url.includes('me%3Afeat')) return [200, [pull({ number: 9 })]];
    if (url.includes('/reviews')) return [200, [{ user: { login: 'me' }, state: 'COMMENTED', commit_id: 'x1' }, { user: { login: 'me' }, state: 'APPROVED', commit_id: 'x2' }, { user: { login: 'ann' }, state: 'COMMENTED', commit_id: 'x3' }, { user: { login: 'me' }, state: 'PENDING', commit_id: 'x4' }]];
    return [200, []];
  });
  assert.equal((await gh.findPull({ sha: 'h' }))!.number, 7);
  assert.equal((await gh.findPull({ sha: 'unpushed', branch: 'feat', headOwner: 'me' }))!.number, 9);
  assert.equal(await gh.findPull({ sha: 'unpushed', branch: 'other' }), undefined);
  assert.equal((await gh.myLastReview(7))!.commit, 'x2');
});

test('work that ends after a review was closed does not overwrite its successor', async () => {
  const { input, store, make } = await setup();
  const old = make();
  await old.plan();
  old.openQuest('q1');
  await until(() => old.state.details.q1 && old.state.details.q2);
  const asking = old.ask('slow question');
  await old.dispose();
  const next = { ...freshState(input), round: 2 };
  store.save(next);
  await store.flush();
  await asking;
  await store.flush();
  assert.equal((await store.load('k'))!.round, 2);
});

test('switching branches pauses the review, and coming back picks up what was interrupted', async () => {
  const { r, git, input, agent, store, make } = await setup();
  r.git('switch', '-qc', 'feature');
  const s = make({ ...freshState(input), branch: 'feature' }, async () => s.checkout(await git.head(), await git.branch()));
  const planning = s.plan();
  await until(() => agent.calls.length === 1);
  r.git('switch', '-q', '--detach', input.mergeBase);
  await planning; // its answer is about the wrong files
  assert.equal(s.state.plan, undefined);
  assert.equal(s.view().paused?.on, input.mergeBase.slice(0, 7));
  await s.plan();
  assert.equal(agent.calls.length, 1); // nothing runs while away

  await git.switchTo({ branch: 'feature' });
  s.checkout(await git.head(), await git.branch());
  assert.equal(s.view().paused, undefined);
  await until(() => s.state.plan);

  s.openQuest('q1');
  await until(() => s.state.details.q1 && s.state.details.q2);
  const asking = s.ask('why?');
  s.checkout(input.mergeBase, 'other');
  await asking;
  assert.deepEqual(s.view().quest!.chat.map((m) => m.role), ['user', 'error']);
  const seen = s.progress('c1').seenMs;
  await new Promise((x) => setTimeout(x, 20));
  s.setBody('Nearly done');
  await s.dispose();
  const saved = (await store.load('k'))!;
  assert.equal(saved.progress.c1.seenMs, seen); // time away is not reading time
  assert.equal(saved.body, 'Nearly done');
  assert.equal(nextRound(saved, input, true).body, 'Nearly done');

  // New commits on the same branch do not pause, but are pointed out.
  const again = make(saved);
  again.checkout('f'.repeat(40), 'feature');
  assert.deepEqual([again.view().paused, again.view().outdated], [undefined, true]);
});

test('unfinished reviews are listed with their progress', async () => {
  const { input, store } = await setup();
  const save = async (key: string, more: object) => {
    store.save({ ...freshState({ ...input, key }), ...more });
    await store.flush();
    await new Promise((x) => setTimeout(x, 15));
  };
  await save('branch-old', { pr: undefined, title: 'old', progress: { c1: { status: 'cleared', seenMs: 0, inspected: [] } }, carried: ['c2'] });
  await save('done', { submitted: { round: 1, headSha: 'x', submittedAt: '', event: 'COMMENT' } });
  await save('pr', { branch: 'feature' });
  assert.deepEqual((await store.list()).map((x) => [x.key, x.branch, x.done, x.total, x.prNumber]), [['pr', 'feature', 0, 3, 7], ['branch-old', 'old', 1, 2, undefined]]);
  await store.remove('pr');
  assert.deepEqual((await store.list()).map((x) => x.key), ['branch-old']);
  assert.deepEqual(branchesOf({ ...freshState(input), key: 'x' }), ['reviewquest/pr-7', 'f']);
});

test('switching back never costs uncommitted work', async () => {
  const { r, git } = await setup();
  r.git('switch', '-qc', 'other', 'HEAD~1');
  r.write('a.ts', 'precious');
  await assert.rejects(git.switchTo({ branch: 'main' }), (e: any) => {
    assert.deepEqual(e.inTheWay, ['a.ts']);
    return true;
  });
  assert.equal(await git.branch(), 'other');
  assert.equal(fs.readFileSync(path.join(r.dir, 'a.ts'), 'utf8'), 'precious');
  r.git('checkout', '-q', 'a.ts');
  r.write('new.ts', 'mine');
  await git.switchTo({ branch: 'main' });
  assert.equal(await git.branch(), 'main');
  assert.equal(fs.readFileSync(path.join(r.dir, 'new.ts'), 'utf8'), 'mine');
});

test('a chunk has one number everywhere, whatever the agent calls it', async () => {
  const { input, agent, make } = await setup();
  const state = freshState(input);
  const quest = (id: string, chunkIds: string[]) => ({ id, title: id, goal: 'g', why: 'w', risk: 1, critical: false, noise: false, chunkIds });
  state.plan = { intent: '', summary: 'Start with c3, then chunk c1. `c2` is code, c99 is nothing.', watchOuts: [], quests: [quest('q1', ['c3']), quest('q2', ['c1', 'c2'])] };
  const s = make(state);
  s.goto('c2');
  await until(() => s.state.details.q2);
  const v = s.view();
  assert.deepEqual([v.chunk!.ref.number, v.quest!.chunks.map((c) => c.number), v.quests.map((q) => q.from)], [3, [2, 3], [1, 2]]);
  assert.deepEqual([v.chunk!.ref.path, v.chunk!.ref.lines], ['b.ts', [27, 33]]);
  assert.equal(v.summary, 'Start with chunk 1, then chunk 2. `c2` is code, c99 is nothing.');
  await s.ask('?');
  assert.match(agent.calls.at(-1)!.prompt, /shown to them as chunk 3/);
});

test('discussing on GitHub: read, reply, resolve, and keep what was just sent', async () => {
  const sent: any[] = [];
  let hold: Promise<void> | undefined;
  let head = '';
  const node = (over: object) => ({ id: 't1', isResolved: false, isOutdated: false, path: 'a.ts', line: 30, originalLine: 28, diffSide: 'RIGHT', viewerCanReply: true, viewerCanResolve: true, viewerCanUnresolve: false, comments: { nodes: [{ databaseId: 11, author: { login: 'kim' }, body: 'Why?', url: 'u1', createdAt: '2026-01-01T00:00:00Z', originalCommit: { oid: 'old' } }] }, ...over });
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d)).on('end', async () => {
      const body = JSON.parse(b);
      const done = (status: number, json: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
      if (req.url === '/graphql' && body.query.startsWith('query')) {
        await hold;
        return done(200, { data: { repository: { pullRequest: { headRefOid: head, comments: { nodes: [{ author: null, body: 'Second', url: 'c2', createdAt: '2026-01-03T00:00:00Z' }] }, reviews: { nodes: [{ author: { login: 'bo' }, body: '', url: 'r1', state: 'APPROVED', submittedAt: '2026-01-02T00:00:00Z' }, { author: { login: 'bo' }, body: '', url: 'r2', state: 'COMMENTED', submittedAt: '2026-01-02T00:00:00Z' }] }, reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [node({})] } } } } });
      }
      sent.push([req.url, body.body ?? body.variables]);
      if (body.body === 'fail') return done(422, { message: 'Nope' });
      done(200, req.url === '/graphql' ? { data: {} } : { user: { login: 'me' }, body: body.body, html_url: 'new', created_at: '2026-01-04T00:00:00Z' });
    });
  });
  servers.push(server);
  await new Promise<void>((x) => server.listen(0, '127.0.0.1', x));
  const { input, make } = await setup(new GitHub({ host: 'github.com', owner: 'o', name: 'r' }, 'tok', `http://127.0.0.1:${(server.address() as any).port}`));
  head = input.headSha;
  const s = make();
  await s.refreshDiscussion();
  assert.deepEqual([s.state.threads[0].line, s.state.threads[0].canReply], [30, true]);
  assert.deepEqual(s.view().discussion.conversation.map((c) => [c.author, c.verdict]), [['bo', 'Approved'], ['ghost', undefined]]);

  // A refresh that started before the reply must not make it vanish.
  let release = () => {};
  hold = new Promise((x) => (release = x));
  const slow = s.refreshDiscussion();
  await s.reply('t1', ' Because ');
  release();
  await slow;
  assert.deepEqual(s.state.threads[0].comments.map((c) => c.author), ['kim', 'me']);
  await s.reply('', 'Hello all');
  await s.resolve('t1', true);
  assert.equal(s.view().threads[0].resolved, true);
  assert.deepEqual(sent, [['/repos/o/r/pulls/7/comments/11/replies', 'Because'], ['/repos/o/r/issues/7/comments', 'Hello all'], ['/graphql', { id: 't1' }]]);
  await assert.rejects(s.reply('t1', 'fail'), /Nope/);
  assert.deepEqual([s.view().discussion.sending, s.state.threads[0].comments.length], [[], 2]);

  // The PR has moved on: its line numbers are not the ones under review, so the known one stays.
  head = 'newer';
  hold = undefined;
  await s.refreshDiscussion();
  assert.equal(s.state.threads[0].line, 30);
  const other = make({ ...freshState(input), threads: [] });
  await other.refreshDiscussion();
  assert.equal(other.state.threads[0].line, undefined);
});

test('findings become drafts once, and not where the reviewer is happy', async () => {
  const { make } = await setup();
  const s = make();
  await s.plan();
  s.openQuest('q1');
  await until(() => s.state.details.q1 && s.state.details.q2);
  await s.mark('cleared'); // c1
  assert.equal(s.view().finish.findings, 2);
  s.draftFindings();
  assert.deepEqual(s.state.drafts.map((d) => [d.path, d.finding, d.body]), [['b.ts', true, 'n'], ['c.ts', true, 'n']]);
  s.deleteDraft(s.state.drafts[0].id);
  s.draftFindings();
  assert.equal(s.state.drafts.length, 1);
  assert.equal(s.view().finish.findings, 0);
});

test('characters the agent escaped twice are put right in new answers and in saved reviews', async () => {
  const { agent, store, make } = await setup();
  const run = agent.run.bind(agent);
  agent.run = async (req) => {
    const res = await run(req);
    return { ...res, json: res.json && JSON.parse(JSON.stringify(res.json).replace('"briefing":"b"', String.raw`"briefing":"a \\u2014 b"`)) };
  };
  const s = make();
  await s.plan();
  s.openQuest('q1');
  await until(() => s.state.details.q1);
  assert.equal(s.state.details.q1.briefing, 'a — b');

  s.state.details.q1.briefing = String.raw`old \u2014 one`;
  await s.addDraft({ path: 'a.ts', side: 'RIGHT', line: 30, body: String.raw`x \u2192 y` });
  await store.flush();
  const again = (await store.load('k'))!;
  assert.equal(again.details.q1.briefing, 'old — one');
  assert.equal(again.drafts[0].body, 'x → y');
  assert.deepEqual(again.chunks, JSON.parse(JSON.stringify(s.state.chunks)));
});

const detailRuns = (agent: FakeAgent) => agent.calls.filter((c) => (c.schema as any)?.properties?.quiz).length;

test('simple quests are only explained on request', async () => {
  const { agent, make } = await setup();
  const s = make(undefined, undefined, () => 'notSimple');
  await s.plan(); // q1 has risk 4, q2 risk 1
  s.openQuest('q1');
  await until(() => s.state.details.q1);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(detailRuns(agent), 1); // q2 was not prepared ahead

  s.openQuest('q2');
  assert.equal(s.view().quest!.waits, 'simple');
  assert.equal(s.view().quest!.load.state, 'ready');
  await s.ask('why?');
  const chat = s.state.questSessions.q2;
  assert.equal(detailRuns(agent), 1);
  await s.retry();
  assert.equal(detailRuns(agent), 2);
  assert.equal(agent.calls.at(-1)!.resume, chat); // the chat carries on in the same session
  assert.equal(s.state.questSessions.q2, chat);
  assert.equal(s.view().quest!.waits, undefined);
  assert.ok(s.state.details.q2);
});

test('nothing is explained unasked when set so, and a change of the setting applies right away', async () => {
  const { agent, make } = await setup();
  let explain: Explain = 'onRequest';
  const s = make(undefined, undefined, () => explain);
  await s.plan();
  s.openQuest('q1');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(detailRuns(agent), 0);
  assert.equal(s.view().quest!.waits, 'onRequest');
  await s.retry();
  assert.deepEqual(Object.keys(s.state.details), ['q1']);
  explain = 'always';
  s.explainChanged();
  await until(() => s.state.details.q2);
});
