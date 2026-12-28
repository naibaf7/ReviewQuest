import { render } from 'preact';
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { AGENT_LABEL, fixLabel } from '../core/agents/backends';
import type { Reward } from '../core/game';
import type { BackendId, Chunk, Draft, FocusSeverity, RemoteComment, RemoteThread, ReviewEvent, Side } from '../core/types';
import type { AppView, ChunkRef, FromWebview, Load, PlayerView, QuestView, ReviewView, ToWebview, UsageView } from '../core/view';
import { PR_ITSELF } from '../core/view';
import { ago, tokens, usd } from './format';
import { render as markdown } from './markdown';
import './style.css';

declare function acquireVsCodeApi(): { postMessage(m: FromWebview): void };
const host = acquireVsCodeApi();
const send = (m: FromWebview) => host.postMessage(m);

type Compose = Extract<ToWebview, { type: 'compose' }>;

function useHost() {
  const [view, setView] = useState<AppView>();
  const [stream, setStream] = useState<{ questId: string; text: string }>();
  const [rewards, setRewards] = useState<(Reward & { key: number })[]>([]);
  const [compose, setCompose] = useState<Compose & { key: number }>();
  useEffect(() => {
    let n = 0;
    const on = (e: MessageEvent<ToWebview>) => {
      const m = e.data;
      if (m.type === 'view') {
        setView(m.view);
        if (!m.view.review?.quest?.chatBusy) setStream(undefined);
      } else if (m.type === 'delta') setStream((s) => ({ questId: m.questId, text: (s?.questId === m.questId ? s.text : '') + m.text }));
      else if (m.type === 'compose') setCompose({ ...m, key: ++n });
      else if (m.type === 'focusChat') document.getElementById('ask')?.focus();
      else if (m.type === 'reward') {
        const key = ++n;
        setRewards((r) => [...r.slice(-2), { ...m.reward, key }]);
        setTimeout(() => setRewards((r) => r.filter((x) => x.key !== key)), m.reward.levelUp || m.reward.achievements.length ? 6000 : 2600);
      }
    };
    window.addEventListener('message', on);
    send({ type: 'ready' });
    return () => window.removeEventListener('message', on);
  }, []);
  return { view, stream, rewards, compose, clearCompose: () => setCompose(undefined) };
}

function App() {
  const { view, stream, rewards, compose, clearCompose } = useHost();
  if (!view) return null;
  const r = view.review;
  const paused = r?.paused && !r.submitted;
  return (
    <div class="app">
      {r && <Header r={r} player={view.player} />}
      <Rewards items={rewards} />
      {view.busy && <main><Spinner label={view.busy} /></main>}
      {!view.busy && paused && <Paused r={r} />}
      {/* Only hidden, so half-written comments and questions are still there afterwards. Another review starts clean. */}
      <div key={r?.id ?? ''} class="screen" hidden={!!view.busy || !!paused}>
      {!r ? (
        <Welcome view={view} />
      ) : r.screen === 'finish' ? (
        <Finish r={r} player={view.player} />
      ) : r.screen === 'quest' && r.quest && r.chunk ? (
        <Quest r={r} view={view} stream={stream?.questId === r.quest.id ? stream.text : ''} compose={compose} clearCompose={clearCompose} />
      ) : (
        <Overview r={r} view={view} />
      )}
      </div>
    </div>
  );
}

// ---- shared pieces ----

/** Inline code only, for text that sits inside a button and so cannot hold links. */
const Inline = ({ text = '' }: { text?: string }) => <>{text.split(/`([^`]+)`/).map((t, i) => (i % 2 ? <code key={i}>{t}</code> : t))}</>;

function Markdown({ text, class: cls = '' }: { text: string; class?: string }) {
  const onClick = (e: MouseEvent) => {
    const a = (e.target as HTMLElement).closest('a');
    if (!a) return;
    e.preventDefault();
    if (a.dataset.path) send({ type: 'jump', path: a.dataset.path, line: Number(a.dataset.line) });
    else if (a.dataset.url) send({ type: 'openUrl', url: a.dataset.url });
  };
  return <div class={`md ${cls}`} onClick={onClick} dangerouslySetInnerHTML={{ __html: markdown(text) }} />;
}

const Spinner = ({ label }: { label: string }) => (
  <p class="spinner" role="status">
    <span class="dot" aria-hidden="true" />
    {label}
  </p>
);

const Section = ({ title, aside, children }: { title: string; aside?: ComponentChildren; children: ComponentChildren }) => (
  <section>
    <h3>
      {title}
      {aside !== undefined && aside !== false && <span class="aside">{aside}</span>}
    </h3>
    {children}
  </section>
);

function LoadState({ load, what, agent }: { load: Load; what: string; agent: BackendId }) {
  if (load.state === 'loading') return <Spinner label={load.activity ? `${what}: ${load.activity}` : what} />;
  if (load.state === 'error')
    return (
      <div class="notice error" role="alert">
        <p>{load.message}</p>
        <div class="row">
          {load.fix && <button onClick={() => send({ type: load.fix! })}>{fixLabel(load.fix, agent)}</button>}
          <button class="secondary" onClick={() => send({ type: 'retry' })}>Try again</button>
        </div>
      </div>
    );
  return null;
}

function AgentLine({ view }: { view: AppView }) {
  const a = view.agent;
  return (
    <p class="agent muted">
      {a.available ? `Assisted by ${a.label}, ${a.model} model${a.effort ? `, ${a.effort} effort` : ''}` : a.id === 'openai' ? 'No endpoint is set up' : `The ${a.label} CLI was not found`}
      {!a.available && <button class="link" onClick={() => send({ type: 'install' })}>{fixLabel('install', a.id)}</button>}
      <button class="link" onClick={() => send({ type: 'pickModel' })}>Change</button>
    </p>
  );
}

const span = (q: { from: number; total: number }) => (q.total === 1 ? `chunk ${q.from}` : `chunks ${q.from}–${q.from + q.total - 1}`);

function Header({ r, player }: { r: ReviewView; player?: PlayerView }) {
  const { done, total, minutesLeft } = r.progress;
  const pct = total ? Math.round((100 * done) / total) : 100;
  return (
    <header>
      <div class="title">
        <button class="link plain" title={r.prUrl ? 'Open on GitHub' : undefined} disabled={!r.prUrl} onClick={() => send({ type: 'openPr' })}>
          {r.prNumber && <span class="muted">#{r.prNumber} </span>}
          {r.title}
        </button>
        {r.round > 1 && <span class="tag">Round {r.round}</span>}
      </div>
      {r.quests.length > 0 && (
        <div class={`bar${r.quests.length > 20 ? ' dense' : ''}`} role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Review progress">
          {r.quests.map((q) => (
            <button
              key={q.id}
              class={`segment${r.screen === 'quest' && r.quest?.id === q.id ? ' current' : ''}${q.done === q.total ? ' complete' : ''}`}
              style={{ flexGrow: Math.sqrt(q.lines) }}
              title={`${q.title}: ${span(q)}, ${q.done} of ${q.total} reviewed`}
              aria-label={`${q.title}: ${span(q)}, ${q.done} of ${q.total} reviewed`}
              onClick={() => send({ type: 'openQuest', id: q.id })}
            >
              <span style={{ width: `${(100 * q.linesDone) / q.lines}%` }} />
            </button>
          ))}
        </div>
      )}
      <div class="status">
        <span>
          <b>{pct}%</b> <span class="muted">{done} of {total} done{minutesLeft > 0 ? ` · ~${minutesLeft < 90 ? `${minutesLeft} min` : `${Math.round(minutesLeft / 60)} h`}` : ''}</span>
        </span>
        {player && (
          <span class="muted" title={`${player.points} points in total, ${player.span - player.into} to level ${player.level + 1}`}>
            {r.pointsEarned} pts · Lv {player.level}
            {player.streak > 1 && ` · ${player.streak}-day streak`}
          </span>
        )}
      </div>
      {r.screen === 'quest' && r.chunk && (
        <p class="here">
          <b>Chunk {r.chunk.ref.number} of {total}</b> <span title={r.chunk.ref.path}>{place(r.chunk.ref, r.quest?.chunks)}</span>
        </p>
      )}
      <Usage u={r.usage} />
      {r.outdated && !r.submitted && !r.paused && (
        <p class="outdated">
          This branch has changed since the review started.{' '}
          <button class="link" onClick={() => send({ type: 'newRound' })}>Update the review</button>
        </p>
      )}
    </header>
  );
}

/** Always visible in short, with the breakdown one click away. */
function Usage({ u }: { u: UsageView }) {
  const all = u.total.input + u.total.cacheWrite + u.total.cacheRead + u.total.output;
  if (!all && !u.unreported) return null;
  const c = u.context;
  const fill = c ? c.used / c.window : 0;
  const free = [...new Set(u.models.filter((m) => m.costUsd === undefined).map((m) => AGENT_LABEL[m.backend]))];
  return (
    <details class="usage">
      <summary>
        {tokens(all)} tokens
        {u.costUsd !== undefined && ` · ${u.costUsd < 0.01 ? '' : '≈ '}${usd(u.costUsd)}`}
        {c && <span class={fill >= 0.8 ? 'full' : ''}> · context {Math.max(1, Math.round(fill * 100))}%</span>}
      </summary>
      <table>
        <thead><tr><th>Model</th><th>New</th><th>Cached</th><th>Output</th></tr></thead>
        <tbody>
          {u.models.map((m) => (
            <tr key={m.backend + m.name}>
              <td>{m.name.replace(/^claude-/, '')}<small class="muted">{m.runs} run{m.runs === 1 ? '' : 's'}{m.costUsd !== undefined && `, ${usd(m.costUsd)}`}</small></td>
              <td>{tokens(m.input + m.cacheWrite)}</td>
              <td>{tokens(m.cacheRead)}</td>
              <td>{tokens(m.output)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {c && <p>This conversation fills {tokens(c.used)} of the model's {tokens(c.window)} token context.{fill >= 0.8 && ' It is nearly full, so older details may get summarised.'}</p>}
      {u.limits.map((l) => <p key={l.name}>{l.name}: {Math.round(l.used * 100)}% used{l.resetsAt ? `, resets ${when(l.resetsAt)}` : ''}</p>)}
      {u.costUsd !== undefined && <p class="muted">Cost is an estimate at API prices. On a subscription, usage counts towards your limits instead.</p>}
      {free.length > 0 && <p class="muted">Not reported, so not included in a cost: {free.join(', ')}.</p>}
      {u.unreported > 0 && <p class="muted">{u.unreported} run{u.unreported === 1 ? '' : 's'} did not report usage and {u.unreported === 1 ? 'is' : 'are'} not included.</p>}
    </details>
  );
}
function when(seconds: number) {
  const d = new Date(seconds * 1000);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? `at ${time}` : `${d.toLocaleDateString([], { weekday: 'short' })} at ${time}`;
}

const Rewards = ({ items }: { items: (Reward & { key: number })[] }) => (
  <div class="rewards" aria-live="polite">
    {items.map((r) => (
      <div key={r.key} class="reward">
        <b>+{r.points}</b> {r.reason}
        {r.levelUp && <div>Level {r.levelUp} reached</div>}
        {r.achievements.map((a) => (
          <div key={a}>Milestone: {a}</div>
        ))}
      </div>
    ))}
  </div>
);

// ---- screens ----

function Paused({ r }: { r: ReviewView }) {
  const p = r.paused!;
  return (
    <main class="paused">
      <h2>Paused: you're on another branch</h2>
      <p>You have <b>{p.on}</b> checked out. This review is of <b>{p.branch ?? p.commit}</b>. Your progress, drafts and chats are saved.</p>
      <button class="wide" onClick={() => send({ type: 'comeBack' })}>Switch back and resume</button>
      <button class="wide secondary" onClick={() => send({ type: 'start' })}>Review this branch instead</button>
      <p class="muted">Uncommitted changes are never stashed or discarded. If they are in the way, nothing is switched and you are told which files.</p>
    </main>
  );
}

function Welcome({ view }: { view: AppView }) {
  return (
    <main class="welcome">
      <h1>Review a pull request, one piece at a time</h1>
      <p>ReviewQuest reads the whole change, groups it into short quests, and walks you through them with an agent you can question along the way.</p>
      <button class="wide" onClick={() => send({ type: 'start' })}>Review the current branch</button>
      <button class="wide secondary" onClick={() => send({ type: 'checkout' })}>Check out a pull request…</button>
      <AgentLine view={view} />
      {view.player && view.player.points > 0 && <Milestones player={view.player} />}
    </main>
  );
}

const Milestones = ({ player }: { player: PlayerView }) => (
  <Section title="Milestones" aside={`Level ${player.level}, ${player.points} points`}>
    <ul class="milestones">
      {player.achievements.map((a) => (
        <li key={a.id} class={a.unlocked ? '' : 'locked'}>
          <span class="mark" role="img" aria-label={a.unlocked ? 'Reached' : 'Not reached yet'}>{a.unlocked ? '✓' : ''}</span>
          <span>
            {a.name}
            <small class="muted">{a.how}</small>
          </span>
        </li>
      ))}
    </ul>
  </Section>
);

const RISK = ['', 'Mechanical', 'Low risk', 'Medium risk', 'High risk', 'Critical'];
const Risk = ({ q }: { q: QuestView }) => (q.noise || !q.risk ? null : <span class={`risk r${q.risk}`}>{RISK[q.risk]}</span>);

function CloseForNow() {
  return (
    <p class="muted">
      <button class="link" onClick={() => send({ type: 'close' })}>Close for now</button> and continue later from the ReviewQuest icon. Everything is kept.
    </p>
  );
}

function Overview({ r, view }: { r: ReviewView; view: AppView }) {
  const next = r.quests.find((q) => q.done < q.total);
  const started = r.progress.done > 0;
  return (
    <main>
      <p class="muted facts">
        {r.author && `${r.author} · `}
        {r.files} files · <span class="plus">+{r.additions}</span> <span class="minus">−{r.deletions}</span>
        {r.carried > 0 && ` · ${r.carried} chunks unchanged since last round`}
        {r.base && <small>Compared with {r.base}</small>}
      </p>
      {r.planLoad.state !== 'ready' && !r.fallbackReason && <LoadState agent={view.agent.id} load={r.planLoad} what="Reading the whole change" />}
      {r.fallbackReason && (
        <>
          <div class="notice">The agent could not plan this review, so the changes are grouped by folder. You can carry on without it, or try again.</div>
          <LoadState agent={view.agent.id} load={r.planLoad.state === 'loading' ? r.planLoad : { state: 'error', message: r.fallbackReason, fix: r.planLoad.state === 'error' ? r.planLoad.fix : undefined }} what="Reading the whole change" />
        </>
      )}
      {r.intent && <p class="intent">{r.intent}</p>}
      {next && (
        <button class="wide" onClick={() => send({ type: 'openQuest', id: next.id })}>
          {started ? 'Continue' : 'Start'}: {next.title}
        </button>
      )}
      {!next && r.quests.length > 0 && <button class="wide" onClick={() => send({ type: 'finish' })}>Finish the review</button>}
      {r.summary && (
        <Section title="How it fits together">
          <Markdown text={r.summary} />
        </Section>
      )}
      {r.watchOuts.length > 0 && (
        <Section title="Watch out for">
          <ul>{r.watchOuts.map((w) => <li key={w}><Markdown text={w} /></li>)}</ul>
        </Section>
      )}
      {r.quests.length > 0 && (
        <Section title="Quests" aside={`${r.quests.filter((q) => q.done === q.total).length} of ${r.quests.length} done`}>
          <ol class="quests">
            {r.quests.map((q) => (
              <li key={q.id}>
                <button class={`quest${q.done === q.total ? ' complete' : ''}`} onClick={() => send({ type: 'openQuest', id: q.id })}>
                  <span class="mark" aria-hidden="true">{q.done === q.total ? '✓' : ''}</span>
                  <span class="name">
                    {q.title}
                    <small class="muted">
                      {q.files.length === 1 ? q.files[0].split('/').pop() : `${q.files.length} files`} · {span(q)}{q.done > 0 && q.done < q.total && ` · ${q.done} of ${q.total} reviewed`}
                      {q.flagged > 0 && ` · ${q.flagged} flagged`}
                    </small>
                  </span>
                  <Risk q={q} />
                </button>
              </li>
            ))}
          </ol>
        </Section>
      )}
      <Discussion r={r} />
      <AgentLine view={view} />
      <CloseForNow />
    </main>
  );
}

const Location = ({ path, line, label }: { path: string; line?: number; label?: string }) => (
  <button class="link loc" title={path} onClick={() => send({ type: 'jump', path, line: line ?? 1 })}>
    {label ?? `${path.split('/').pop()}${line ? `:${line}` : ''}`}
  </button>
);

const Comment = ({ c }: { c: RemoteComment }) => (
  <div class="said">
    <b>{c.author}</b> {c.verdict && <span class="tag">{c.verdict}</span>}
    {c.at && <button class="link when" title="Open on GitHub" onClick={() => send({ type: 'openUrl', url: c.url })}>{ago(c.at)}</button>}
    <Markdown text={c.body} />
  </div>
);

/** Text leaves the box only once GitHub has it. `count` is how many comments there are so far. */
function Reply({ id, count, busy, label, hint }: { id: string; count: number; busy: boolean; label: string; hint: string }) {
  const [text, setText] = useState('');
  const waiting = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (busy || waiting.current === undefined) return;
    if (count > waiting.current) setText('');
    waiting.current = undefined;
  }, [busy, count]);
  const post = () => {
    if (!text.trim() || busy) return;
    waiting.current = count;
    send({ type: 'reply', id, body: text });
  };
  return (
    <div class="reply">
      <textarea aria-label={hint} placeholder={hint} value={text} onInput={(e) => setText(e.currentTarget.value)} onKeyDown={(e) => (e.ctrlKey || e.metaKey) && e.key === 'Enter' && post()} />
      {text.trim() && <button disabled={busy} title="Posts right away, under your account" onClick={post}>{busy ? 'Posting…' : label}</button>}
    </div>
  );
}

function Thread({ t, d }: { t: RemoteThread; d: ReviewView['discussion'] }) {
  const busy = d.sending.includes(t.id);
  return (
    <article class="comment">
      <div class="meta">
        <span>
          <button class="link loc" title={t.path} onClick={() => send({ type: 'showThread', id: t.id })}>{t.path.split('/').pop()}{t.line ? `:${t.line}` : ''}</button>
          {t.outdated && <span class="tag">Outdated</span>}
        </span>
        {d.available && t.canResolve && <button class="link" disabled={busy} onClick={() => send({ type: 'resolve', id: t.id, resolved: !t.resolved })}>{t.resolved ? 'Reopen' : 'Resolve'}</button>}
      </div>
      {t.comments.map((c, i) => <Comment key={i} c={c} />)}
      {d.available && t.canReply && <Reply id={t.id} count={t.comments.length} busy={busy} label="Reply on GitHub" hint="Reply" />}
    </article>
  );
}

/** Everything said on the pull request, to read and answer without leaving the editor. */
function Discussion({ r }: { r: ReviewView }) {
  const d = r.discussion;
  if (!r.prNumber) return null;
  const open = r.threads.filter((t) => !t.resolved);
  const resolved = r.threads.filter((t) => t.resolved);
  const recent = d.conversation.slice(-3);
  const earlier = d.conversation.slice(0, -3);
  return (
    <Section title="Discussion on GitHub" aside={d.available && <button class="link" disabled={d.refreshing} onClick={() => send({ type: 'refreshDiscussion' })}>{d.refreshing ? 'Refreshing…' : 'Refresh'}</button>}>
      {!d.available && <p class="muted">GitHub is not connected, so you can read but not reply.</p>}
      {d.error && <div class="notice error">Could not refresh: {d.error}</div>}
      <h4>{open.length ? `${open.length} open thread${open.length === 1 ? '' : 's'} on the code` : 'No open threads on the code'}</h4>
      {open.map((t) => <Thread key={t.id} t={t} d={d} />)}
      {resolved.length > 0 && (
        <details class="more-said">
          <summary>{resolved.length} resolved</summary>
          {resolved.map((t) => <Thread key={t.id} t={t} d={d} />)}
        </details>
      )}
      <h4>Conversation</h4>
      {earlier.length > 0 && (
        <details class="more-said">
          <summary>{earlier.length} earlier</summary>
          {earlier.map((c) => <article key={c.url} class="comment"><Comment c={c} /></article>)}
        </details>
      )}
      {recent.map((c) => <article key={c.url} class="comment"><Comment c={c} /></article>)}
      {d.available && <Reply id={PR_ITSELF} count={d.conversation.length} busy={d.sending.includes(PR_ITSELF)} label="Comment on GitHub" hint="Comment on the pull request" />}
    </Section>
  );
}

const SEVERITY: Record<FocusSeverity, string> = { look: 'Judge this', warn: 'Risky', bug: 'Likely bug' };

/** File and lines, with the folder when another file nearby has the same name. */
const place = (c: ChunkRef, near: ChunkRef[] = []) => `${c.path.split('/').slice(near.some((o) => o.path !== c.path && o.path.split('/').pop() === c.path.split('/').pop()) ? -2 : -1).join('/')}${c.lines ? `:${c.lines[0]}–${c.lines[1]}` : ''}`;

/** The quest's chunks by number and place, so it is clear what a click leads to. */
function Steps({ chunks, current }: { chunks: ChunkRef[]; current: string }) {
  const list = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    const box = list.current;
    const row = box?.querySelector<HTMLElement>('.current');
    if (box && row) box.scrollTop = row.offsetTop - box.clientHeight / 2 + row.clientHeight / 2;
  }, [current]);
  return (
    <ol class="steps" ref={list} aria-label="Chunks in this quest">
      {chunks.map((c) => (
        <li key={c.id}>
          <button class={`step ${c.status ?? ''}${c.id === current ? ' current' : ''}`} aria-current={c.id === current ? 'step' : undefined} title={c.path} onClick={() => send({ type: 'goto', id: c.id })}>
            <span class="number">{c.number}</span>
            <span class="place"><span>{place(c, chunks)}</span>{c.name && <span class="muted">{c.name}</span>}</span>
            <span class="state">{c.status === 'cleared' ? <span role="img" aria-label="Looks good">✓</span> : c.status === 'flagged' ? 'Flagged' : ''}</span>
          </button>
        </li>
      ))}
    </ol>
  );
}

function Quest({ r, view, stream, compose, clearCompose }: { r: ReviewView; view: AppView; stream: string; compose?: Compose & { key: number }; clearCompose: () => void }) {
  const q = r.quest!;
  const { chunk, detail, progress, drafts, threads, drafting } = r.chunk!;
  const info = r.quests.find((x) => x.id === q.id)!;
  const { ref } = r.chunk!;
  const at = q.chunks.findIndex((c) => c.id === chunk.id);
  const top = useRef<HTMLElement>(null);
  useLayoutEffect(() => top.current?.scrollTo(0, 0), [chunk.id]);
  const shown = chunk.lines.filter((l) => l.newLine !== undefined);
  const first = shown[0]?.newLine ?? chunk.lines[0]?.oldLine;
  const last = shown[shown.length - 1]?.newLine ?? chunk.lines[chunk.lines.length - 1]?.oldLine;
  // New code first: removed lines are not in the file that is open.
  const target = chunk.lines.find((l) => l.kind === '+') ?? chunk.lines.find((l) => l.kind === '-');

  return (
    <>
      <main ref={top}>
        <nav class="crumbs">
          <button class="link" onClick={() => send({ type: 'map' })}>← All quests</button>
          <Risk q={info} />
        </nav>
        <h2>{info.title}</h2>
        {q.goal && <p class="goal"><Inline text={q.goal} /></p>}
        {at === 0 && q.briefing && <Markdown class="muted" text={q.briefing} />}
        <Steps key={q.id} chunks={q.chunks} current={chunk.id} />

        <div class="file">
          {chunk.status === 'deleted' ? <b>{chunk.path.split('/').pop()}</b> : <Location path={chunk.path} line={first} label={chunk.path.split('/').pop()} />}
          <span class="muted">
            {first ? `lines ${first}–${last}` : (chunk.note ?? '')}
            {chunk.status !== 'modified' && first ? ` · ${chunk.status}` : ''}
          </span>
          <button class="link right" onClick={() => send({ type: 'showDiff' })}>{view.asDiff ? 'Show in editor' : 'Show as diff'}</button>
        </div>
        {chunk.path.includes('/') && <p class="muted path">{chunk.path}</p>}

        <LoadState agent={view.agent.id} load={q.load} what="Looking into these changes" />
        {q.waits && (
          <div class="notice">
            <p>{q.waits === 'simple' ? 'This quest looks simple, so the agent has not looked into it. That saves tokens.' : 'The agent has not looked into this quest yet.'}</p>
            <button disabled={q.chatBusy || drafting} onClick={() => send({ type: 'retry' })}>Explain this quest</button>
          </div>
        )}
        {info.noise && (
          <div class="notice">
            <p>These files are machine-written. Skim them for surprises, then clear them together.</p>
            <button onClick={() => send({ type: 'clearNoise' })}>Clear all {info.total}</button>
          </div>
        )}
        {detail?.explanation && <Markdown text={detail.explanation} />}

        {detail && detail.focus.length > 0 && (
          <Section title="Look closer" aside={`${progress.inspected.length} of ${detail.focus.length} opened`}>
            <ul class="spots">
              {detail.focus.map((f, i) => (
                <li key={i}>
                  <button class={`spot ${f.severity}${progress.inspected.includes(i) ? ' seen' : ''}`} onClick={() => send({ type: 'inspect', index: i })}>
                    <span class="meta">
                      <b>{SEVERITY[f.severity]}</b>
                      <span class="muted">line {f.line}{f.side === 'LEFT' ? ' (removed)' : ''}{progress.inspected.includes(i) ? ' · opened' : ''}</span>
                    </span>
                    <Inline text={f.note} />
                  </button>
                </li>
              ))}
            </ul>
          </Section>
        )}
        {detail && detail.links.length > 0 && (
          <Section title="Related code">
            <ul class="links">
              {detail.links.map((l, i) => (
                <li key={i}>
                  <Location path={l.path} line={l.line} /> <span class="muted">{l.label}</span>
                </li>
              ))}
            </ul>
          </Section>
        )}

        <Section title="Comments" aside={view.gamified ? '+10 pts' : undefined}>
          {threads.map((t) => <Thread key={t.id} t={t} d={r.discussion} />)}
          {drafts.map((d) => <DraftCard key={d.id} d={d} />)}
          <Composer
            key={chunk.id}
            chunk={chunk}
            asDiff={view.asDiff}
            initial={compose?.chunkId === chunk.id ? compose : undefined}
            fallback={target && { path: chunk.path, side: target.kind === '-' ? 'LEFT' : 'RIGHT', line: (target.newLine ?? target.oldLine)! }}
            drafting={drafting}
            onDone={clearCompose}
          />
        </Section>

        {q.quiz && <Quiz key={q.id} quiz={q.quiz} points={view.gamified} />}
        <Chat q={q} stream={stream} chunkLabel={`chunk ${ref.number}`} agent={view.agent.label} />
      </main>
      <footer>
        <button class="secondary icon" title="Previous chunk" aria-label="Previous chunk" onClick={() => send({ type: 'prev' })}>←</button>
        <button
          class={progress.status === 'flagged' ? 'on-flag' : 'secondary'}
          aria-pressed={progress.status === 'flagged'}
          onClick={() => send({ type: 'mark', status: progress.status === 'flagged' ? null : 'flagged' })}
        >
          {progress.status === 'flagged' ? 'Flagged' : 'Flag'}
        </button>
        <button aria-pressed={progress.status === 'cleared'} class="grow" onClick={() => send({ type: 'mark', status: progress.status === 'cleared' ? null : 'cleared' })}>
          {progress.status === 'cleared' ? '✓ Looks good' : 'Looks good'}
        </button>
        <button class="secondary icon" title="Next chunk" aria-label="Next chunk" onClick={() => send({ type: 'next' })}>→</button>
      </footer>
    </>
  );
}

function DraftCard({ d, showFile }: { d: Draft; showFile?: boolean }) {
  const [editing, setEditing] = useState<string>();
  return (
    <article class="comment draft">
      <div class="meta">
        <span>
          {d.stale ? <Location path={d.path} line={d.line} /> : <LineLink place={d} file={showFile} />}
          {d.finding && <span class="tag" title="Made from what the agent marked. Check it before posting.">From the agent</span>}
          {d.stale && <span class="tag" title="This line is no longer in the diff, so the comment goes into the review summary">Line gone</span>}
        </span>
        <span>
          <button class="link" onClick={() => setEditing(d.body)}>Edit</button>
          <button class="link" onClick={() => send({ type: 'deleteDraft', id: d.id })}>Delete</button>
        </span>
      </div>
      {editing === undefined ? (
        <Markdown text={d.body} />
      ) : (
        <>
          <textarea aria-label="Edit comment" value={editing} onInput={(e) => setEditing(e.currentTarget.value)} />
          <div class="row">
            <button
              disabled={!editing.trim()}
              onClick={() => {
                send({ type: 'editDraft', id: d.id, body: editing });
                setEditing(undefined);
              }}
            >
              Save
            </button>
            <button class="secondary" onClick={() => setEditing(undefined)}>Cancel</button>
          </div>
        </>
      )}
    </article>
  );
}

type Place = { path: string; side: Side; line: number; startLine?: number };
const LineLink = ({ place: p, file }: { place: Place; file?: boolean }) => (
  <button class="link loc" title="Show in the editor" onClick={() => send({ type: 'showLine', path: p.path, side: p.side, line: p.line })}>
    {file ? `${p.path.split('/').pop()}:` : p.startLine ? 'Lines ' : 'Line '}{p.startLine ? `${p.startLine}–` : ''}{p.line}{p.side === 'LEFT' ? ' (removed)' : ''}
  </button>
);

function Composer({ chunk, asDiff, initial, fallback, drafting, onDone }: { chunk: Chunk; asDiff: boolean; initial?: Compose & { key: number }; fallback?: Place; drafting: boolean; onDone: () => void }) {
  const [text, setText] = useState('');
  const [place, setPlace] = useState<Place | undefined>(fallback);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!initial) return;
    setPlace(initial);
    if (initial.quiet) return;
    if (initial.body) setText(initial.body);
    box.current?.focus();
    box.current?.scrollIntoView({ block: 'center' });
  }, [initial?.key]);
  if (!place) return <p class="muted">GitHub does not take line comments on this change. Mention it in the summary instead.</p>;
  const add = () => {
    if (!text.trim()) return;
    send({ type: 'addDraft', path: place.path, side: place.side, line: place.line, startLine: place.startLine, body: text });
    setText('');
    onDone();
  };
  const code = chunk.lines.find((l) => (place.side === 'RIGHT' ? l.newLine : l.oldLine) === (place.startLine ?? place.line))?.text.trim();
  return (
    <div class="composer">
      <p class="target"><span>Comment on <LineLink place={place} /></span> {code && <code title={code}>{code}</code>}</p>
      <textarea
        ref={box}
        aria-label={`Comment on line ${place.line}`}
        placeholder={`Click or select lines of this chunk in the editor to move the comment.${chunk.status === 'deleted' || !chunk.lines.some((l) => l.kind === '-') ? '' : asDiff ? ' Removed lines can be selected on the left when the diff has two columns.' : ' For removed lines, use Show as diff.'}`}
        value={text}
        onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => (e.ctrlKey || e.metaKey) && e.key === 'Enter' && add()}
      />
      <div class="row">
        <button disabled={!text.trim()} onClick={add}>Add draft</button>
        <button class="secondary" disabled={drafting} onClick={() => send({ type: 'aiDraft', hint: text })} title="The agent words a comment from your notes and the discussion. You edit it before adding.">
          {drafting ? 'Writing…' : 'Write it for me'}
        </button>
      </div>
    </div>
  );
}

function Quiz({ quiz, points }: { quiz: NonNullable<NonNullable<ReviewView['quest']>['quiz']>; points: boolean }) {
  const done = quiz.chosen !== undefined;
  return (
    <details class="quiz" open={done || undefined}>
      <summary>Check your understanding <span class="muted">optional{points && !done ? ', +15 pts' : ''}</span></summary>
      <Markdown text={quiz.question} />
      {quiz.options.map((o, i) => (
        <button key={i} disabled={done} class={`option${done && i === quiz.answer ? ' right-answer' : ''}${done && i === quiz.chosen && i !== quiz.answer ? ' wrong-answer' : ''}`} onClick={() => send({ type: 'quiz', choice: i })}>
          <Inline text={o} />
        </button>
      ))}
      {done && (
        <p>
          <b>{quiz.chosen === quiz.answer ? 'Correct.' : 'Not quite.'}</b> <Inline text={quiz.explanation} />
        </p>
      )}
    </details>
  );
}

function Chat({ q, stream, chunkLabel, agent }: { q: NonNullable<ReviewView['quest']>; stream: string; chunkLabel: string; agent: string }) {
  const [text, setText] = useState('');
  const end = useRef<HTMLDivElement>(null);
  const messages = q.chat.length;
  const before = useRef(messages);
  useEffect(() => {
    if (messages > before.current) end.current?.scrollIntoView({ block: 'nearest' });
    before.current = messages;
  }, [messages]);
  const ask = (t: string) => {
    if (!t.trim() || q.chatBusy) return;
    send({ type: 'ask', text: t });
    setText('');
  };
  return (
    <Section title="Discuss" aside={`about ${chunkLabel}`}>
      <div class="chat" role="log">
        {q.chat.map((m, i) => (
          <div key={i} class={`message ${m.role}`}>{m.role === 'user' ? m.text : <Markdown text={m.text} />}</div>
        ))}
        {q.chatBusy && (stream ? <div class="message agent"><Markdown text={stream} /></div> : <Spinner label={q.chatActivity ?? 'Thinking'} />)}
        <div ref={end} />
      </div>
      {messages === 0 && q.questions.length > 0 && (
        <div class="suggestions">
          {q.questions.map((s) => <button key={s} class="secondary" onClick={() => ask(s)}>{s}</button>)}
        </div>
      )}
      <div class="composer">
        <textarea
          id="ask"
          aria-label="Ask about this chunk"
          placeholder={`Ask ${agent} about this change. Code you select in the editor is included.`}
          value={text}
          onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
            e.preventDefault();
            ask(text);
          }}
        />
        <div class="row">
          {q.chatBusy ? <button class="secondary" onClick={() => send({ type: 'cancelChat' })}>Stop</button> : <button disabled={!text.trim()} onClick={() => ask(text)}>Ask</button>}
        </div>
      </div>
    </Section>
  );
}

const VERDICTS: { id: ReviewEvent; name: string; what: string }[] = [
  { id: 'APPROVE', name: 'Approve', what: 'Good to merge' },
  { id: 'COMMENT', name: 'Comment', what: 'Feedback without a verdict' },
  { id: 'REQUEST_CHANGES', name: 'Request changes', what: 'Must be addressed before merging' },
];

function Finish({ r, player }: { r: ReviewView; player?: PlayerView }) {
  const f = r.finish;
  const [body, setBody] = useState(f.body);
  const [event, setEvent] = useState<ReviewEvent>(f.suggested);
  // Typing goes to the host and comes back late, so only take over what the agent wrote.
  useEffect(() => setBody(f.body), [f.written]);
  if (r.submitted)
    return (
      <main class="done">
        <h2>Review finished</h2>
        <p>
          {r.submitted.url ? 'Posted to GitHub' : 'Kept locally'} with {r.drafts.length} comment{r.drafts.length === 1 ? '' : 's'}
          {player ? `, for ${r.pointsEarned} points` : ''}.
        </p>
        {r.submitted.url && <button class="wide" onClick={() => send({ type: 'openUrl', url: r.submitted!.url! })}>See it on GitHub</button>}
        <button class="wide secondary" onClick={() => send({ type: r.paused ? 'comeBack' : 'newRound' })}>{r.paused ? `Switch back to ${r.paused.branch ?? r.paused.commit} and check for changes` : 'Check for new changes'}</button>
        {!r.submitted.url && <button class="wide secondary" onClick={() => send({ type: 'copyMarkdown' })}>Copy as Markdown</button>}
        <button class="wide secondary" onClick={() => send({ type: 'close' })}>Close review</button>
        <p class="muted">When there are new commits, the next round shows only what changed.</p>
        <Discussion r={r} />
        {player && <Milestones player={player} />}
      </main>
    );
  const flagged = r.quests.filter((q) => q.flagged);
  return (
    <main>
      <nav class="crumbs">
        <button class="link" onClick={() => send({ type: 'map' })}>← All quests</button>
      </nav>
      <h2>Finish the review</h2>
      {f.unreviewed > 0 && <div class="notice">{f.unreviewed} chunk{f.unreviewed > 1 ? 's have' : ' has'} not been reviewed yet.</div>}
      {flagged.length > 0 && (
        <Section title="Flagged">
          <ul>{flagged.map((q) => <li key={q.id}><button class="link" onClick={() => send({ type: 'openQuest', id: q.id })}>{q.title}</button> <span class="muted">{q.flagged}</span></li>)}</ul>
        </Section>
      )}
      <Section title="Comments" aside={r.drafts.length}>
        {r.drafts.length ? r.drafts.map((d) => <DraftCard key={d.id} d={d} showFile />) : <p class="muted">No comments drafted.</p>}
        {f.findings > 0 && (
          <>
            <button class="secondary" onClick={() => send({ type: 'draftFindings' })}>Draft comments from {f.findings} finding{f.findings === 1 ? '' : 's'}</button>
            <p class="muted">Bugs and risks the agent marked in the quests you opened, except in chunks you said look good. Edit or delete them before posting.</p>
          </>
        )}
      </Section>
      <Section title="Summary">
        <div class="composer">
          <textarea class="tall" aria-label="Review summary" placeholder="What should the author take away?" value={body} onInput={(e) => {
              setBody(e.currentTarget.value);
              send({ type: 'body', text: e.currentTarget.value });
            }}
          />
          <button
            class="secondary"
            disabled={!!f.busy}
            onClick={() => send({ type: 'writeSummary' })}
          >
            {f.busy === 'summary' ? 'Writing…' : 'Write it for me'}
          </button>
        </div>
      </Section>
      {f.canPost && (
        <Section title="Verdict">
          <div role="radiogroup" aria-label="Verdict">
            {VERDICTS.map((v) => (
              <label key={v.id} class="verdict">
                <input type="radio" name="verdict" checked={event === v.id} disabled={f.ownPr && v.id !== 'COMMENT'} onChange={() => setEvent(v.id)} />
                <span>{v.name}<small class="muted">{v.what}</small></span>
              </label>
            ))}
          </div>
          {f.ownPr && <p class="muted">This is your own pull request, so GitHub only allows comments.</p>}
          <button class="wide" disabled={!!f.busy} onClick={() => send({ type: 'submit', event, body })}>{f.busy === 'posting' ? 'Posting…' : 'Post to GitHub'}</button>
        </Section>
      )}
      {!r.prNumber && <button class="wide" onClick={() => send({ type: 'conclude' })}>Finish review</button>}
      <button class={`wide ${f.canPost || !r.prNumber ? 'secondary' : ''}`} onClick={() => send({ type: 'copyMarkdown' })}>Copy as Markdown</button>
      <CloseForNow />
    </main>
  );
}

render(<App />, document.getElementById('root')!);
