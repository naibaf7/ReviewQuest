import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { unescaped } from './agents/json';
import { AgentError, fixFor, type Agent, type RunRequest, type RunResult } from './agents/types';
import { carryOver, chunkName, findLine, range, stats } from './diff';
import { award, type GameEvent, type Profile, type Reward } from './game';
import type { GitHub } from './github';
import { fallbackPlan, isSimple, normaliseDetail, normalisePlan } from './plan';
import { chatPrompt, commentPrompt, COMMENT_SCHEMA, detailPrompt, DETAIL_SCHEMA, planPrompt, PLAN_SCHEMA, recap, summaryPrompt } from './prompts';
import type { ProfileStore, ReviewStore } from './store';
import type { Chunk, ChunkProgress, Draft, Explain, PullRequest, Quest, RemoteThread, RepoRef, ReviewEvent, ReviewState, Side } from './types';
import { addUsage, newUsage, type PlanLimit } from './usage';
import { PR_ITSELF, type ChunkRef, type Load, type ReviewView, type UsageView } from './view';

export interface SessionDeps {
  root: string;
  store: ReviewStore;
  profiles: ProfileStore;
  agent: () => Agent;
  github?: GitHub;
  budget: number;
  gamified: () => boolean;
  /** Everything, unless set. */
  explain?: () => Explain;
  onChange: () => void;
  onDelta: (questId: string, text: string) => void;
  onReward: (r: Reward) => void;
  onContextWindow?: (tokens: number) => void;
  /** Looks at what is checked out right now and reports it through `checkout()`. */
  look?: () => Promise<void>;
}

export interface NewReview {
  key: string;
  repo?: RepoRef;
  pr?: PullRequest;
  title: string;
  mergeBase: string;
  base?: string;
  headSha: string;
  branch?: string;
  chunks: Chunk[];
  threads: RemoteThread[];
  conversation?: ReviewState['conversation'];
  backend: ReviewState['backend'];
}

export function freshState(n: NewReview): ReviewState {
  return {
    version: 1, ...n, round: 1, questSessions: {}, carried: [], details: {}, progress: {}, drafts: [], chats: {},
    quizAnswers: {}, awarded: [], pointsEarned: 0, history: [], usage: newUsage(),
  };
}

/** Start another round on top of an earlier one, keeping what was cleared and has not changed since. */
export function nextRound(prev: ReviewState, n: NewReview, carry: boolean): ReviewState {
  const done = new Set(prev.carried);
  for (const [id, p] of Object.entries(prev.progress)) if (p.status === 'cleared') done.add(id);
  const s = freshState(n);
  s.round = prev.submitted ? prev.round + 1 : prev.round;
  s.usage = prev.usage ?? newUsage();
  s.history = prev.submitted ? [...prev.history, prev.submitted] : prev.history;
  s.carried = carry ? carryOver(prev.chunks.filter((c) => done.has(c.id)), n.chunks) : [];
  // Without a submission this is the same round on a newer commit, so its points and drafts still stand.
  if (!prev.submitted) {
    s.pointsEarned = prev.pointsEarned;
    s.body = prev.body;
    s.drafts = prev.drafts.map((d) => remapDraft(d, n.chunks));
  }
  return s;
}

/** Follow a commented line to wherever the same text now sits, or mark the draft as homeless. */
export function remapDraft(d: Draft, chunks: Chunk[]): Draft {
  const num = (l: { oldLine?: number; newLine?: number }) => (d.side === 'RIGHT' ? l.newLine : l.oldLine);
  const hits = chunks
    .filter((c) => c.path === d.path)
    .flatMap((c) => c.lines)
    .filter((l) => num(l) !== undefined && l.text === d.lineText)
    .map((l) => num(l)!);
  if (!hits.length || !d.lineText.trim()) return { ...d, stale: true, startLine: undefined };
  const line = hits.reduce((a, b) => (Math.abs(b - d.line) < Math.abs(a - d.line) ? b : a));
  const startLine = d.startLine === undefined ? undefined : line - (d.line - d.startLine);
  const anchored = startLine !== undefined && sameHunk(chunks, d.path, d.side, startLine, line);
  return { ...d, line, startLine: anchored ? startLine : undefined, stale: undefined };
}

function sameHunk(chunks: Chunk[], file: string, side: Side, a: number, b: number) {
  const x = findLine(chunks, file, side, a);
  const y = findLine(chunks, file, side, b);
  return !!x && !!y && x.chunk.hunk === y.chunk.hunk;
}

export class ReviewSession {
  private readonly loads = new Map<string, Load>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private abort = new AbortController();
  private readonly byId: Map<string, Chunk>;
  private readonly active: Chunk[];
  private chatAbort?: AbortController;
  private chatQuest?: string;
  private chatActivity?: string;
  private drafting = false;
  private finishing?: 'summary' | 'posting';
  /** Counts summaries written by the agent, so the page knows when to replace what was typed. */
  private written = 0;
  private elsewhere?: string;
  private moved = false;
  private since = Date.now();
  private disposed = false;
  private limits: PlanLimit[] = [];
  private readonly sending = new Set<string>();
  private refreshing?: Promise<void>;
  private refreshError?: string;
  /** Counts what was sent to GitHub, to recognise answers that are older than that. */
  private sent = 0;
  screen: ReviewView['screen'] = 'map';
  me?: string;

  constructor(
    readonly state: ReviewState,
    private readonly d: SessionDeps,
  ) {
    state.usage ??= newUsage(); // saved before usage was tracked
    if (state.submitted) this.screen = 'finish';
    this.byId = new Map(state.chunks.map((c) => [c.id, c]));
    const carried = new Set(state.carried);
    this.active = state.chunks.filter((c) => !carried.has(c.id));
  }

  dispose() {
    this.tick();
    this.d.store.save(this.state);
    this.disposed = true;
    this.abort.abort();
    this.chatAbort?.abort();
    return this.d.store.flush();
  }

  /** Set to what is checked out instead, when that is not the code under review. */
  get pausedOn() {
    return this.elsewhere;
  }
  /** The right branch is checked out, but it has other commits than the ones under review. */
  get outdated() {
    return this.moved;
  }

  /**
   * Tell the session what is checked out. The agent reads the working files, so on another branch everything stops
   * until the reviewer is back. New commits on the same branch do not pause: they usually fix something just found.
   */
  checkout(head: string, branch: string | undefined) {
    const { headSha, branch: own } = this.state;
    const here = head === headSha || (!!own && branch === own);
    const elsewhere = here ? undefined : (branch ?? head.slice(0, 7));
    const moved = here && head !== headSha;
    if (elsewhere === this.elsewhere && moved === this.moved) return;
    const was = this.elsewhere;
    if (elsewhere && !was) this.tick();
    this.elsewhere = elsewhere;
    this.moved = moved;
    if (elsewhere && !was) {
      this.d.store.save(this.state);
      this.abort.abort();
      this.chatAbort?.abort();
    } else if (was && !elsewhere) {
      this.since = Date.now();
      this.abort = new AbortController();
      void this.pickUp();
    }
    this.d.onChange();
  }
  /** Start again whatever pausing interrupted, once the interrupted work is out of the way. */
  private async pickUp() {
    await Promise.all(this.running.values());
    if (this.elsewhere || this.disposed || this.state.submitted) return;
    if (!this.state.plan) await this.plan();
    else if (this.screen === 'quest' && this.quest) this.prepare(this.quest);
  }

  get posting() {
    return this.finishing === 'posting';
  }

  // ---- lookups ----

  get chunk(): Chunk | undefined {
    return this.state.currentChunk ? this.byId.get(this.state.currentChunk) : undefined;
  }
  get quest(): Quest | undefined {
    return this.state.plan?.quests.find((q) => q.chunkIds.includes(this.state.currentChunk ?? ''));
  }
  chunkById(id: string) {
    return this.byId.get(id);
  }
  private order?: { plan: unknown; numbers: Map<string, number> };
  /** A chunk's place in the whole review, from 1, in the order the quests walk through it. */
  numberOf(id: string): number {
    const { plan } = this.state;
    if (this.order?.plan !== plan) this.order = { plan, numbers: new Map((plan?.quests ?? []).flatMap((q) => q.chunkIds).map((c, i) => [c, i + 1])) };
    return this.order!.numbers.get(id) ?? 0;
  }
  get total() {
    return this.active.length;
  }
  private ref(id: string): ChunkRef {
    const c = this.byId.get(id)!;
    return { id, number: this.numberOf(id), path: c.path, lines: range(c, 'RIGHT') ?? range(c, 'LEFT'), name: chunkName(c), status: this.state.progress[id]?.status };
  }
  /** Agents sometimes write their own chunk ids. Outside of code, show the number the reviewer knows instead. */
  private readable(text: string): string {
    return text
      .split(/(`+[^`]*`+)/)
      .map((t, i) => (i % 2 ? t : t.replace(/(\bchunk\s+)?\b(c\d+)\b/gi, (all, _, id) => (this.numberOf(id) ? `${/^C/.test(all) ? 'Chunk' : 'chunk'} ${this.numberOf(id)}` : all))))
      .join('');
  }
  progress(id: string): ChunkProgress {
    return (this.state.progress[id] ??= { seenMs: 0, inspected: [] });
  }
  detail(id: string) {
    const q = this.state.plan?.quests.find((x) => x.chunkIds.includes(id));
    return q && this.state.details[q.id]?.chunks[id];
  }
  private chunksOf(q: Quest) {
    return q.chunkIds.map((id) => this.byId.get(id)!);
  }
  private changed() {
    // Work that ends after closing must not overwrite the review that replaced this one.
    if (this.disposed) return;
    this.d.store.save(this.state);
    this.d.onChange();
  }

  // ---- agent work ----

  /** Calls that append to the same agent session must not overlap; forks are free to. */
  private exclusive<T>(key: string | undefined, fn: () => Promise<T>): Promise<T> {
    if (!key) return fn();
    const next = (this.locks.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
    this.locks.set(key, next);
    return next;
  }

  private async run(resume: string | undefined, fork: boolean, prompt: (fresh: boolean) => string, extra: Partial<RunRequest>): Promise<RunResult> {
    await this.mustBeHere();
    const agent = this.d.agent();
    if (agent.id !== this.state.backend) {
      // Sessions belong to one backend, so switching starts new ones from a recap.
      this.state.backend = agent.id;
      this.state.overviewSession = undefined;
      this.state.questSessions = {};
      resume = undefined;
    }
    const track = (from?: string): Pick<RunRequest, 'onUsage'> => ({
      onUsage: (u) => {
        addUsage(this.state.usage, agent.id, u, from);
        if (u.limits) this.limits = u.limits;
        if (u.contextWindow) this.d.onContextWindow?.(u.contextWindow);
        this.changed();
      },
    });
    const base = { cwd: this.d.root, signal: this.abort.signal, ...extra };
    const forks = fork && agent.canFork;
    if (resume) {
      try {
        const res = await this.exclusive(forks ? undefined : resume, () => agent.run({ ...base, ...track(resume), prompt: prompt(false), resume, fork: forks }));
        await this.mustBeHere();
        return { ...res, json: unescaped(res.json) };
      } catch (e) {
        if (!(e instanceof AgentError) || e.code !== 'session-missing') throw e;
      }
    }
    const res = await agent.run({ ...base, ...track(), prompt: prompt(true) });
    await this.mustBeHere();
    return { ...res, json: unescaped(res.json) };
  }
  /** Checked on both sides of a run, so an answer about another branch's files is never kept. */
  private async mustBeHere() {
    await this.d.look?.();
    if (this.elsewhere) throw new AgentError('Paused', 'cancelled');
  }

  private once(key: string, work: (activity: (a: string) => void) => Promise<void>): Promise<void> {
    const existing = this.running.get(key);
    if (existing) return existing;
    this.loads.set(key, { state: 'loading' });
    this.d.onChange();
    const p = work((activity) => {
      this.loads.set(key, { state: 'loading', activity });
      this.d.onChange();
    })
      .then(
        () => void this.loads.set(key, { state: 'ready' }),
        (e: unknown) => {
          if (e instanceof AgentError && e.code === 'cancelled') return void this.loads.delete(key);
          this.loads.set(key, { state: 'error', message: messageOf(e), fix: fixFor(e) });
        },
      )
      .finally(() => {
        this.running.delete(key);
        if (!this.abort.signal.aborted) this.changed();
      });
    this.running.set(key, p);
    return p;
  }

  /** Read the whole PR and lay out the quests. */
  async plan(): Promise<void> {
    if (this.state.plan && !this.state.plan.fallbackReason) return;
    const readable = this.active.filter((c) => !c.noise);
    if (!readable.length) {
      this.state.plan = { ...fallbackPlan(this.active, ''), fallbackReason: undefined };
      return this.changed();
    }
    await this.once('plan', async (activity) => {
      const res = await this.run(
        undefined,
        false,
        () =>
          planPrompt({
            pr: this.state.pr,
            title: this.state.title,
            chunks: readable,
            round: this.state.round,
            carried: this.state.carried.length,
            threads: this.state.threads,
            budget: this.d.budget,
          }),
        { schema: PLAN_SCHEMA, onActivity: activity },
      );
      if (!Array.isArray((res.json as any)?.quests)) throw new AgentError('The agent returned no quests.', 'bad-output');
      this.state.plan = normalisePlan(res.json, this.active);
      this.state.overviewSession = res.sessionId;
      this.state.questSessions = {};
      this.state.details = {};
      this.state.chats = {};
      this.state.quizAnswers = {};
      this.state.currentChunk = undefined;
      this.screen = 'map';
    });
    const load = this.loads.get('plan');
    if (load?.state === 'error' && !this.state.plan) {
      // The review must still be possible when the agent is not.
      this.state.plan = fallbackPlan(this.active, load.message);
      this.changed();
    }
  }

  private ensureDetail(q: Quest): Promise<void> {
    if (q.noise || this.state.details[q.id] || this.state.plan?.fallbackReason) return Promise.resolve();
    const plan = this.state.plan!;
    return this.once(q.id, async (activity) => {
      const chunks = this.chunksOf(q);
      const own = this.state.questSessions[q.id]; // there may have been a chat before
      const res = await this.run(
        own ?? this.state.overviewSession,
        !own,
        (fresh) => detailPrompt({ pr: this.state.pr, title: this.state.title, plan, quest: q, chunks, threads: this.state.threads, budget: this.d.budget, fresh }),
        { schema: DETAIL_SCHEMA, onActivity: activity },
      );
      if (this.state.plan !== plan) return; // re-planned meanwhile
      this.state.details[q.id] = normaliseDetail(res.json, chunks, (p) => fs.existsSync(path.join(this.d.root, p)));
      if (res.sessionId) this.state.questSessions[q.id] = res.sessionId;
    });
  }

  retry(): Promise<void> {
    const q = this.quest;
    if (this.screen === 'quest' && q && !this.state.plan?.fallbackReason) {
      // A first chat or draft is about to give this quest its own agent session, which must not be replaced.
      return this.chatQuest === q.id || this.drafting ? Promise.resolve() : this.ensureDetail(q);
    }
    return this.plan();
  }

  /** Why the agent leaves a quest alone until the reviewer asks, or undefined if it does not. */
  private waits(q: Quest): 'simple' | 'onRequest' | undefined {
    const explain = this.d.explain?.() ?? 'always';
    if (explain === 'onRequest') return 'onRequest';
    return explain === 'notSimple' && isSimple(q, this.chunksOf(q)) ? 'simple' : undefined;
  }
  /** Follow a change of that setting right away. */
  explainChanged() {
    if (this.screen === 'quest' && this.quest && !this.elsewhere && !this.state.submitted) this.prepare(this.quest);
  }

  // ---- walking ----

  private tick() {
    const c = this.state.currentChunk;
    const now = Date.now();
    // Cap one stay, so a lunch break does not count as reading.
    if (c && this.screen === 'quest' && !this.elsewhere) this.progress(c).seenMs += Math.min(now - this.since, 5 * 60_000);
    this.since = now;
  }

  show(screen: ReviewView['screen']) {
    this.tick();
    this.screen = screen;
    this.changed();
  }

  openQuest(id: string) {
    const q = this.state.plan?.quests.find((x) => x.id === id);
    if (q) this.goto(q.chunkIds.find((c) => !this.state.progress[c]?.status) ?? q.chunkIds[0]);
  }

  goto(id: string) {
    const quests = this.state.plan?.quests ?? [];
    const i = quests.findIndex((q) => q.chunkIds.includes(id));
    if (i < 0) return;
    this.tick();
    this.state.currentChunk = id;
    this.progress(id);
    this.screen = 'quest';
    this.changed();
    // Have the following quest ready by the time the reviewer gets there.
    this.prepare(quests[i]);
  }
  private prepare(q: Quest) {
    const quests = this.state.plan!.quests;
    void (this.waits(q) ? Promise.resolve() : this.ensureDetail(q)).then(() => {
      const next = quests[quests.indexOf(q) + 1];
      if (next && !this.waits(next) && !this.abort.signal.aborted && this.loads.get(q.id)?.state !== 'error') void this.ensureDetail(next);
    });
  }

  step(delta: 1 | -1) {
    const order = (this.state.plan?.quests ?? []).flatMap((q) => q.chunkIds);
    const next = order[order.indexOf(this.state.currentChunk ?? '') + delta];
    if (next) this.goto(next);
    else if (delta === 1) this.show('finish');
  }

  async mark(status: 'cleared' | 'flagged' | null) {
    const c = this.chunk;
    const q = this.quest;
    if (!c || !q) return;
    this.tick();
    const p = this.progress(c.id);
    p.status = status ?? undefined;
    if (!status) return this.changed();
    const spots = this.detail(c.id)?.focus.length ?? 0;
    const rewards = [
      this.reward(`chunk:${c.id}`, { type: 'chunk', changed: stats([c]).changed, risk: q.risk, critical: q.critical, seenMs: p.seenMs, spots, inspected: p.inspected.length }),
    ];
    const done = q.chunkIds.every((id) => this.state.progress[id]?.status);
    if (done) rewards.push(this.reward(`quest:${q.id}`, { type: 'quest', critical: q.critical }));
    if (done) {
      const open = this.state.plan!.quests.find((x) => x.chunkIds.some((id) => !this.state.progress[id]?.status));
      this.show(open ? 'map' : 'finish');
    } else {
      const i = q.chunkIds.indexOf(c.id);
      this.goto([...q.chunkIds.slice(i + 1), ...q.chunkIds.slice(0, i)].find((id) => !this.state.progress[id]?.status)!);
    }
    await Promise.all(rewards);
  }

  async clearNoise() {
    const q = this.quest;
    if (!q?.noise) return;
    for (const id of q.chunkIds) this.progress(id).status ??= 'cleared';
    const open = this.state.plan!.quests.some((x) => x.chunkIds.some((id) => !this.state.progress[id]?.status));
    this.show(open ? 'map' : 'finish');
    await this.reward(`quest:${q.id}`, { type: 'bulk', chunks: q.chunkIds.length });
  }

  async inspect(index: number) {
    const c = this.chunk;
    if (!c || !this.detail(c.id)?.focus[index]) return;
    const p = this.progress(c.id);
    if (p.inspected.includes(index)) return;
    p.inspected.push(index);
    this.changed();
    await this.reward(`spot:${c.id}:${index}`, { type: 'spot' });
  }

  async answerQuiz(choice: number) {
    const q = this.quest;
    const r = q && this.state.details[q.id]?.quiz;
    if (!r || this.state.quizAnswers[q.id] !== undefined || !r.options[choice]) return;
    this.state.quizAnswers[q.id] = choice;
    this.changed();
    await this.reward(`quiz:${q.id}`, { type: 'quiz', correct: choice === r.answer });
  }

  // ---- talking ----

  async ask(text: string, selection?: Parameters<typeof chatPrompt>[2]) {
    const q = this.quest;
    const c = this.chunk;
    if (!q || !c || !text.trim() || this.chatQuest) return;
    const log = (this.state.chats[q.id] ??= []);
    log.push({ role: 'user', text: text.trim(), chunkId: c.id });
    this.chatQuest = q.id;
    this.chatActivity = undefined;
    const abort = (this.chatAbort = new AbortController());
    const life = this.abort.signal;
    this.changed();
    const asked = log.filter((m) => m.role === 'user').length;
    if (asked <= 3) void this.reward(`ask:${q.id}:${asked}`, { type: 'question' });
    let partial = '';
    try {
      // Joining the quest's own session needs its analysis to be finished first.
      await this.running.get(q.id);
      if (abort.signal.aborted) throw new AgentError('Cancelled', 'cancelled');
      const res = await this.converse(q, (context) => context + chatPrompt(c, text.trim(), selection, this.numberOf(c.id)), {
        signal: AbortSignal.any([life, abort.signal]),
        onText: (t) => {
          partial += t;
          this.d.onDelta(q.id, t);
        },
        onActivity: (a) => {
          this.chatActivity = a;
          this.d.onChange();
        },
      });
      log.push({ role: 'agent', text: res.text || partial, chunkId: c.id });
    } catch (e) {
      const cancelled = e instanceof AgentError && e.code === 'cancelled';
      if (partial) log.push({ role: 'agent', text: partial, chunkId: c.id });
      if (!cancelled) log.push({ role: 'error', text: messageOf(e) });
      else if ((life.aborted || this.elsewhere) && !this.disposed) log.push({ role: 'error', text: 'Stopped, because another branch was checked out. Ask again to get an answer.' });
    } finally {
      this.chatQuest = undefined;
      this.changed();
    }
  }
  cancelChat() {
    this.chatAbort?.abort();
  }

  /** One turn in the quest's session, which already knows both the whole PR and this quest's analysis. */
  private async converse(q: Quest, prompt: (context: string) => string, extra: Partial<RunRequest>): Promise<RunResult> {
    const own = this.state.questSessions[q.id];
    const res = await this.run(
      own ?? this.state.overviewSession,
      !own,
      (fresh) =>
        prompt(
          fresh
            ? `${recap({ pr: this.state.pr, title: this.state.title, plan: this.state.plan, quest: q, detail: this.state.details[q.id], chunks: this.chunksOf(q), budget: this.d.budget })}\n\n`
            : '',
        ),
      extra,
    );
    if (res.sessionId) this.state.questSessions[q.id] = res.sessionId;
    return res;
  }

  // ---- comments ----

  /** Returns why a comment cannot go there, or undefined once it has been added. */
  async addDraft(d: Pick<Draft, 'path' | 'side' | 'line' | 'startLine' | 'body'>): Promise<string | undefined> {
    const hit = findLine(this.state.chunks, d.path, d.side, d.line);
    if (!d.body.trim()) return 'The comment is empty.';
    if (!hit) return 'GitHub only accepts comments on lines that are part of the diff.';
    const startLine = d.startLine !== undefined && d.startLine < d.line && sameHunk(this.state.chunks, d.path, d.side, d.startLine, d.line) ? d.startLine : undefined;
    this.state.drafts.push({ path: d.path, side: d.side, line: d.line, startLine, body: d.body.trim(), id: randomUUID(), lineText: hit.line.text });
    this.changed();
    await this.reward(`comment:${hit.chunk.id}`, { type: 'comment' });
    return undefined;
  }
  editDraft(id: string, body: string) {
    const d = this.state.drafts.find((x) => x.id === id);
    if (d && body.trim()) d.body = body.trim();
    this.changed();
  }
  deleteDraft(id: string) {
    this.state.drafts = this.state.drafts.filter((d) => d.id !== id);
    this.changed();
  }
  restoreDraft(d: Draft) {
    if (!this.state.drafts.some((x) => x.id === d.id)) this.state.drafts.push(d);
    this.changed();
  }

  async aiDraft(hint: string): Promise<{ path: string; side: Side; line: number; body: string } | undefined> {
    const q = this.quest;
    const c = this.chunk;
    if (!q || !c || this.drafting) return undefined;
    this.drafting = true;
    this.d.onChange();
    try {
      await this.running.get(q.id);
      const res = await this.converse(q, (context) => context + commentPrompt(c, hint.trim()), { schema: COMMENT_SCHEMA });
      const r = res.json as any;
      const side: Side = r?.side === 'LEFT' ? 'LEFT' : 'RIGHT';
      if (typeof r?.body !== 'string' || !r.body.trim()) throw new AgentError('The agent returned no comment.', 'bad-output');
      const has = (l: Chunk['lines'][number]) => (side === 'RIGHT' ? l.newLine : l.oldLine);
      const onLine = c.lines.find((l) => has(l) === r.line) ?? c.lines.find((l) => l.kind !== ' ' && has(l) !== undefined);
      if (!onLine) throw new AgentError('The agent chose a line outside this chunk.', 'bad-output');
      return { path: c.path, side, line: has(onLine)!, body: r.body.trim() };
    } finally {
      this.drafting = false;
      this.changed();
    }
  }

  /** The agent's likely bugs and risks that are not drafts yet. Leaves out chunks the reviewer called good. */
  private findings() {
    const done = new Set(this.state.drafted);
    return this.active.flatMap((c) =>
      this.state.progress[c.id]?.status === 'cleared'
        ? []
        : (this.detail(c.id)?.focus ?? []).map((f, i) => ({ f, c, key: `${c.id}:${i}` })).filter(({ f, key }) => f.severity !== 'look' && !done.has(key) && findLine([c], c.path, f.side, f.endLine)),
    );
  }
  /** Turn findings into drafts to edit or delete. Earns nothing, since the reviewer has not done anything yet. */
  draftFindings() {
    for (const { f, c, key } of this.findings()) {
      const hit = findLine([c], c.path, f.side, f.endLine)!;
      const startLine = f.line < f.endLine && sameHunk([c], c.path, f.side, f.line, f.endLine) ? f.line : undefined;
      this.state.drafts.push({ id: randomUUID(), path: c.path, side: f.side, line: f.endLine, startLine, lineText: hit.line.text, body: this.readable(f.note), finding: true });
      (this.state.drafted ??= []).push(key);
    }
    this.changed();
  }

  // ---- talking on GitHub ----

  /** Fetch what others wrote meanwhile. Failing is not worth interrupting for, so it is only noted. */
  refreshDiscussion(): Promise<void> {
    const { pr } = this.state;
    const github = this.d.github;
    if (!pr || !github || this.disposed) return Promise.resolve();
    return (this.refreshing ??= (async () => {
      this.d.onChange();
      try {
        const before = this.sent;
        const { threads, conversation } = await github.discussion(pr.number, this.state.headSha);
        // An answer from before the last thing sent would make that disappear again. The next refresh has it.
        if (before !== this.sent || this.sending.size) return;
        const lines = new Map(this.state.threads.map((t) => [t.id, t.line]));
        this.state.threads = threads.map((t) => ({ ...t, line: t.line ?? lines.get(t.id) }));
        this.state.conversation = conversation;
        this.refreshError = undefined;
      } catch (e) {
        this.refreshError = messageOf(e);
      } finally {
        this.refreshing = undefined;
        this.changed();
      }
    })());
  }

  private async sendTo<T>(id: string, work: (github: GitHub, pr: PullRequest) => Promise<T>): Promise<T | undefined> {
    const { pr } = this.state;
    if (!pr || !this.d.github) throw new Error('GitHub is not connected, so nothing was sent.');
    if (this.sending.has(id)) return undefined; // a second click
    this.sending.add(id);
    this.d.onChange();
    try {
      return await work(this.d.github, pr);
    } finally {
      this.sent++;
      this.sending.delete(id);
      this.changed();
    }
  }
  /** Answer a thread, or with `PR_ITSELF` comment on the PR. Goes out right away under the reviewer's account. */
  async reply(id: string, body: string): Promise<void> {
    if (!body.trim()) return;
    const find = () => this.state.threads.find((x) => x.id === id);
    const to = find()?.replyTo;
    if (id !== PR_ITSELF && !to) throw new Error('This thread does not take replies.');
    const added = await this.sendTo(id, async (github, pr) => {
      const c = to ? await github.reply(pr.number, to, body.trim()) : await github.comment(pr.number, body.trim());
      if (id === PR_ITSELF) (this.state.conversation ??= []).push(c);
      else find()?.comments.push(c);
      return c;
    });
    if (added && id !== PR_ITSELF) await this.reward(`reply:${id}`, { type: 'comment', reply: true });
  }
  async resolve(id: string, resolved: boolean): Promise<void> {
    await this.sendTo(id, async (github) => {
      await github.setResolved(id, resolved);
      const t = this.state.threads.find((x) => x.id === id);
      if (t) t.resolved = resolved;
    });
  }

  // ---- finishing ----

  setBody(text: string) {
    // No redraw: it would race with the typing this came from.
    this.state.body = text;
    if (!this.disposed) this.d.store.save(this.state);
  }

  private verdicts() {
    return (this.state.plan?.quests ?? [])
      .map((q) => {
        const n = (st?: string) => q.chunkIds.filter((id) => this.state.progress[id]?.status === st).length;
        return `- ${q.title}: ${n('cleared')} fine, ${n('flagged')} flagged, ${n(undefined)} not reviewed`;
      })
      .join('\n');
  }

  async writeSummary(): Promise<void> {
    if (this.finishing) return;
    this.finishing = 'summary';
    this.d.onChange();
    try {
      const res = await this.run(
        this.state.overviewSession,
        true,
        (fresh) =>
          (fresh ? `${recap({ pr: this.state.pr, title: this.state.title, plan: this.state.plan, chunks: this.active.filter((c) => !c.noise), budget: this.d.budget })}\n\n` : '') +
          summaryPrompt(this.state.drafts, this.verdicts()),
        {},
      );
      this.state.body = res.text.trim();
      this.written++;
    } finally {
      this.finishing = undefined;
      this.changed();
    }
  }

  async submit(event: ReviewEvent, body: string): Promise<void> {
    const { pr } = this.state;
    if (!pr || !this.d.github || this.finishing || this.state.submitted) return;
    this.finishing = 'posting';
    this.state.body = body;
    this.d.onChange();
    try {
      const { url } = await this.d.github.submitReview(pr.number, this.state.headSha, event, body, this.state.drafts);
      await this.complete(event, url);
    } finally {
      this.finishing = undefined;
      this.changed();
    }
  }

  /** Record the round as done. Also used for reviews with no PR to post to. */
  async complete(event: ReviewEvent, url?: string) {
    this.state.submitted = { round: this.state.round, headSha: this.state.headSha, submittedAt: new Date().toISOString(), event, url };
    this.changed();
    await this.d.store.flush();
    // Only a round that was actually read earns the finishing bonus.
    if (this.unreviewed() <= this.active.length / 2) await this.reward('review', { type: 'review', changed: stats(this.state.chunks).changed, round: this.state.round });
  }

  private unreviewed() {
    return this.active.filter((c) => !this.state.progress[c.id]?.status).length;
  }

  private async reward(key: string, e: GameEvent): Promise<void> {
    // Chunk ids are stable for a given commit, so marking again or re-planning cannot pay twice.
    if (!this.d.gamified() || this.state.awarded.includes(key)) return;
    this.state.awarded.push(key);
    const { result } = await this.d.profiles.update((p: Profile) => award(p, e));
    this.state.pointsEarned += result.points;
    this.d.onReward(result);
    this.changed();
  }

  private usageView(): UsageView {
    const { usage, questSessions, overviewSession } = this.state;
    const models = Object.entries(usage.models).map(([key, m]) => ({ ...m, name: key.slice(m.backend.length + 1) }));
    const sum = (k: 'input' | 'cacheWrite' | 'cacheRead' | 'output') => models.reduce((n, m) => n + m[k], 0);
    const costs = models.flatMap((m) => (m.costUsd === undefined ? [] : [m.costUsd]));
    const own = this.screen === 'quest' && this.quest ? questSessions[this.quest.id] : undefined;
    return {
      total: { input: sum('input'), cacheWrite: sum('cacheWrite'), cacheRead: sum('cacheRead'), output: sum('output') },
      costUsd: costs.length ? costs.reduce((a, b) => a + b) : undefined,
      models,
      unreported: usage.unreported,
      context: usage.sessions[own ?? overviewSession ?? '']?.context,
      limits: this.limits,
    };
  }

  // ---- view ----

  view(): ReviewView {
    const s = this.state;
    const all = stats(this.active);
    const q = this.quest;
    const c = this.chunk;
    const detail = q && s.details[q.id];
    const waits = q && !detail && !q.noise && !s.plan?.fallbackReason && !this.loads.has(q.id) ? this.waits(q) : undefined;
    const chosen = q ? s.quizAnswers[q.id] : undefined;
    const threads = s.threads.filter((t) => !t.resolved);
    const flagged = Object.values(s.progress).some((p) => p.status === 'flagged');
    const ownPr = !!s.pr && !!this.me && s.pr.author === this.me;
    const left = this.active.filter((x) => !s.progress[x.id]?.status);
    // Every chunk counts for something, so pure renames still show up in the bar.
    const linesOf = (ids: string[]) => ids.reduce((n, id) => n + (x => (x.noise ? 1 : Math.max(1, stats([x]).changed)))(this.byId.get(id)!), 0);
    const planLoad: Load = this.loads.get('plan') ?? (s.plan ? { state: 'ready' } : { state: 'loading' });
    return {
      id: `${s.key} ${s.round} ${s.headSha}`,
      screen: s.plan ? this.screen : 'map',
      title: s.title,
      prNumber: s.pr?.number,
      prUrl: s.pr?.url,
      author: s.pr?.author,
      base: s.base,
      round: s.round,
      paused: this.elsewhere === undefined ? undefined : { on: this.elsewhere, branch: s.branch, commit: s.headSha.slice(0, 7) },
      outdated: this.moved,
      carried: s.carried.length,
      progress: {
        done: this.active.length - left.length,
        total: this.active.length,
        // Half a minute to get into a chunk, then three seconds per changed line.
        minutesLeft: Math.ceil(left.filter((x) => !x.noise).reduce((n, x) => n + 30 + stats([x]).changed * 3, 0) / 60),
      },
      additions: all.additions,
      deletions: all.deletions,
      files: all.files,
      intent: s.plan?.intent ?? '',
      summary: this.readable(s.plan?.summary ?? ''),
      watchOuts: (s.plan?.watchOuts ?? []).map((w) => this.readable(w)),
      fallbackReason: s.plan?.fallbackReason,
      planLoad,
      quests: (s.plan?.quests ?? []).map((x) => ({
        id: x.id,
        title: x.title,
        risk: x.risk,
        critical: x.critical,
        noise: x.noise,
        total: x.chunkIds.length,
        done: x.chunkIds.filter((id) => s.progress[id]?.status).length,
        flagged: x.chunkIds.filter((id) => s.progress[id]?.status === 'flagged').length,
        lines: linesOf(x.chunkIds),
        linesDone: linesOf(x.chunkIds.filter((id) => s.progress[id]?.status)),
        files: [...new Set(x.chunkIds.map((id) => this.byId.get(id)!.path))],
        from: this.numberOf(x.chunkIds[0]),
      })),
      threads: s.threads,
      discussion: { available: !!s.pr && !!this.d.github, conversation: s.conversation ?? [], sending: [...this.sending], refreshing: !!this.refreshing, error: this.refreshError },
      quest: q && {
        id: q.id,
        goal: q.goal,
        why: q.why,
        briefing: this.readable(detail?.briefing ?? ''),
        questions: detail?.questions ?? [],
        waits,
        load: detail || waits || q.noise || s.plan?.fallbackReason ? { state: 'ready' } : (this.loads.get(q.id) ?? { state: 'loading' }),
        // The answer stays on this side until the reviewer has committed to one.
        quiz: detail?.quiz && {
          question: detail.quiz.question,
          options: detail.quiz.options,
          ...(chosen === undefined ? {} : { chosen, answer: detail.quiz.answer, explanation: detail.quiz.explanation }),
        },
        chunks: q.chunkIds.map((id) => this.ref(id)),
        chat: (s.chats[q.id] ?? []).map((m) => (m.role === 'agent' ? { ...m, text: this.readable(m.text) } : m)),
        chatBusy: this.chatQuest === q.id,
        chatActivity: this.chatActivity,
      },
      chunk: c && {
        chunk: c,
        ref: this.ref(c.id),
        detail: detail?.chunks[c.id] && { ...detail.chunks[c.id], explanation: this.readable(detail.chunks[c.id].explanation), focus: detail.chunks[c.id].focus.map((f) => ({ ...f, note: this.readable(f.note) })) },
        progress: this.progress(c.id),
        drafts: s.drafts.filter((d) => !d.stale && findLine([c], d.path, d.side, d.line)),
        threads: threads.filter((t) => t.path === c.path && t.line !== undefined && findLine([c], t.path, t.side, t.line)),
        drafting: this.drafting,
      },
      drafts: s.drafts,
      finish: {
        canPost: !!s.pr && !!this.d.github,
        ownPr,
        suggested: ownPr ? 'COMMENT' : flagged ? 'REQUEST_CHANGES' : s.drafts.length || left.length ? 'COMMENT' : 'APPROVE',
        body: s.body ?? '',
        written: this.written,
        busy: this.finishing,
        unreviewed: left.length,
        findings: this.findings().length,
      },
      usage: this.usageView(),
      submitted: s.submitted,
      pointsEarned: s.pointsEarned,
    };
  }
}

export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
