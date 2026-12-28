import { render } from 'preact';
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { fixLabel } from '../core/agents/backends';
import { cheapModel } from '../core/agents/effort';
import type { FromLauncher, LauncherView } from '../core/view';
import { ago, tokens } from './format';
import './style.css';

declare function acquireVsCodeApi(): { postMessage(m: FromLauncher): void };
const host = acquireVsCodeApi();
const run = (command: Extract<FromLauncher, { type: 'run' }>['command']) => () => host.postMessage({ type: 'run', command });
const set = (key: Extract<FromLauncher, { type: 'set' }>['key'], value: string | boolean) => host.postMessage({ type: 'set', key, value });

function Select({ id, label, value, options, disabled, onChange }: { id: string; label: string; value: string; options: [string, string][]; disabled?: boolean; onChange: (v: string) => void }) {
  return (
    <div class="field">
      <label for={id}>{label}</label>
      <select id={id} value={value} disabled={disabled} onChange={(e) => onChange(e.currentTarget.value)}>
        {options.map(([v, text]) => <option key={v} value={v} selected={v === value}>{text}</option>)}
      </select>
    </div>
  );
}

const OTHER = '\u0000other';

/** Who does the review. Comes before the start buttons, so it is settled before anything runs. */
function AgentFields({ v }: { v: LauncherView }) {
  const load = v.modelsLoad;
  const name = v.agents.find((a) => a.id === v.agent)!;
  const models: [string, string][] = v.models.map((m) => [m.id, m.label]);
  const endpoint = v.agent === 'openai';
  const cheap = cheapModel(v.models);
  if (!models.some(([id]) => id === '')) models.unshift(['', endpoint ? 'Choose a model…' : 'Default']);
  if (!models.some(([id]) => id === v.model)) models.push([v.model, v.model]);
  return (
    <>
      <Select id="agent" label="Agent" value={v.agent} options={v.agents.map((a) => [a.id, a.found ? a.label : `${a.label} (${a.id === 'openai' ? 'not set up' : 'not found'})`])} onChange={(x) => set('agent', x)} />
      <Select id="model" label="Model" value={v.model} options={[...models, [OTHER, 'Other…']]} onChange={(x) => (x === OTHER ? run('typeModel')() : set('model', x))} />
      {v.contextWindow && <p class="muted hint">{tokens(v.contextWindow)} token context</p>}
      <Select id="effort" label="Effort" value={v.effort} options={[['', 'Default'], ...v.efforts.map((e): [string, string] => [e.id, e.label])]} onChange={(x) => set('effort', x)} />
      <p class="muted tip">Reviews can use many tokens. A small, cheap model{cheap && ` such as ${cheap}`} with low effort is usually enough.</p>
      {endpoint && name.found && load.state !== 'error' && <button class="link" onClick={run('install')}>Change address or key</button>}
      {load.state === 'loading' && <p class="muted" role="status">Loading {name.label} models…</p>}
      {load.state === 'error' && (
        <div class="notice" role="alert">
          <p>{load.fix === 'login' && !endpoint ? `Log in to ${name.label} to see its models and use it for reviews.` : load.message}</p>
          <div class="row">
            {load.fix && <button onClick={run(load.fix)}>{fixLabel(load.fix, v.agent)}</button>}
            <button class="secondary" onClick={run('reloadModels')}>Try again</button>
          </div>
        </div>
      )}
    </>
  );
}

const Section = ({ title, children }: { title: string; children: ComponentChildren }) => (
  <section>
    <h3>{title}</h3>
    {children}
  </section>
);

type Saved = LauncherView['saved'][number];
function SavedReview({ s, busy }: { s: Saved; busy: boolean }) {
  const pct = s.total ? Math.round((100 * s.done) / s.total) : 100;
  const title = `${s.prNumber ? `#${s.prNumber} ` : ''}${s.title}`;
  const send = (type: 'resume' | 'forget') => () => host.postMessage({ type, root: s.root, key: s.key });
  return (
    <li>
      <button class="saved" disabled={busy} title={s.branch ? `Switch to ${s.branch} and continue` : 'Continue'} onClick={send('resume')}>
        <b>{title}</b>
        <span class="meter" aria-hidden="true"><span style={{ width: `${pct}%` }} /></span>
        <small class="muted">{pct}%{s.branch && s.branch !== s.title && ` · ${s.branch}`} · {ago(s.updated)}</small>
      </button>
      <button class="link remove" title="Delete this review" aria-label={`Delete the review ${title}`} disabled={busy} onClick={send('forget')}>×</button>
    </li>
  );
}

function App() {
  const [v, setView] = useState<LauncherView>();
  useEffect(() => {
    const on = (e: MessageEvent<LauncherView>) => setView(e.data);
    window.addEventListener('message', on);
    host.postMessage({ type: 'ready' });
    return () => window.removeEventListener('message', on);
  }, []);
  if (!v) return null;
  const r = v.review;
  const pct = r ? (r.total ? Math.round((100 * r.done) / r.total) : 100) : 0;
  return (
    <main class="launcher">
      {r && (
        <section>
          <h3>{r.title}</h3>
          <div class="meter" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Review progress">
            <span style={{ width: `${pct}%` }} />
          </div>
          <p class="muted">{r.finished ? 'Finished' : `${pct}% · ${r.done} of ${r.total} chunks reviewed`}</p>
          {r.pausedOn && !r.finished ? (
            <>
              <p class="muted">Paused, because {r.pausedOn} is checked out.</p>
              <button class="wide" disabled={v.busy} title={`Switch to ${r.branch}`} onClick={run('comeBack')}>Switch back and resume</button>
            </>
          ) : (
            <button class="wide" onClick={run('open')}>Open review</button>
          )}
          {!r.finished && !r.pausedOn && <button class="wide secondary" onClick={run('finish')}>Finish review…</button>}
          <button class="wide secondary" disabled={v.busy} onClick={run('close')}>{r.finished ? 'Close review' : 'Close for now'}</button>
        </section>
      )}
      <Section title={r ? 'Start another review' : 'Start a review'}>
        {v.gitMissing && (
          <div class="notice" role="alert">
            <p>Git was not found. ReviewQuest needs it to read your changes.</p>
            <button onClick={run('installGit')}>Install</button>
          </div>
        )}
        <AgentFields v={v} />
        <button class={`wide ${r ? 'secondary' : ''}`} disabled={v.busy} onClick={run('start')}>Review the current branch</button>
        <button class="wide secondary" disabled={v.busy} onClick={run('checkout')}>Check out a pull request…</button>
      </Section>
      {v.saved.length > 0 && (
        <Section title="Paused reviews">
          <ul class="saved-list">{v.saved.map((s) => <SavedReview key={s.root + s.key} s={s} busy={v.busy} />)}</ul>
        </Section>
      )}
      <Section title="Settings">
        <Select id="explain" label="Explain" value={v.explain} options={[['always', 'Every quest'], ['notSimple', 'All but simple quests'], ['onRequest', 'Only when I ask']]} onChange={(x) => set('explain', x)} />
        <Select id="openAs" label="Open in" value={v.openAs} options={[['editor', 'Regular editor'], ['diff', 'Side-by-side diff']]} onChange={(x) => set('openAs', x)} />
        <label class="check" title="Diffs normally switch to one column in a narrow editor. While you review in the diff view, this changes your VS Code setting for that, and puts it back afterwards.">
          <input type="checkbox" checked={v.twoColumns} onChange={(e) => set('alwaysTwoColumns', e.currentTarget.checked)} />
          Always two columns in diffs
        </label>
        <label class="check">
          <input type="checkbox" checked={v.points} onChange={(e) => set('points.enabled', e.currentTarget.checked)} />
          Show points and milestones
        </label>
        <div class="more">
          <button class="link" onClick={run('setup')}>Install or log in to tools</button>
          <button class="link" onClick={run('settings')}>All settings</button>
          <button class="link" onClick={run('shortcuts')}>Keyboard shortcuts</button>
        </div>
      </Section>
    </main>
  );
}

render(<App />, document.getElementById('root')!);
