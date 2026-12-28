import { range, stats } from './diff';
import type { Chunk, ChunkDetail, FocusSeverity, Plan, Quest, QuestDetail } from './types';

const MAX_LINES = 400;
const MAX_CHUNKS = 12;
const s = (v: unknown, max = 4000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** Turn whatever the agent returned into a plan where every chunk appears exactly once. */
export function normalisePlan(raw: any, chunks: Chunk[]): Plan {
  const byId = new Map(chunks.filter((c) => !c.noise).map((c) => [c.id, c]));
  const left = new Set(byId.keys());
  const drafts: Omit<Quest, 'id' | 'critical'>[] = [];
  for (const q of arr(raw?.quests)) {
    const ids = arr(q?.chunkIds).filter((id) => typeof id === 'string' && left.delete(id));
    if (!ids.length) continue;
    drafts.push({
      title: s(q.title, 120) || 'Untitled changes',
      goal: s(q.goal, 600),
      why: s(q.why, 600),
      risk: clamp(Math.round(Number(q.risk)) || 2, 1, 5),
      noise: false,
      chunkIds: ids,
    });
  }
  if (left.size) drafts.push(...group([...left].map((id) => byId.get(id)!), drafts.length ? 'Not placed by the agent' : ''));
  return finish(raw, drafts, chunks);
}

/** A usable plan without any agent: one quest per directory, in diff order. */
export function fallbackPlan(chunks: Chunk[], reason: string): Plan {
  return { ...finish({}, group(chunks.filter((c) => !c.noise), ''), chunks), fallbackReason: reason };
}

function group(chunks: Chunk[], why: string): Omit<Quest, 'id' | 'critical'>[] {
  const dirs = new Map<string, Chunk[]>();
  for (const c of chunks) {
    const dir = c.path.includes('/') ? c.path.slice(0, c.path.lastIndexOf('/')) : '(root)';
    dirs.set(dir, [...(dirs.get(dir) ?? []), c]);
  }
  return [...dirs].map(([dir, cs]) => ({
    title: `Changes in ${dir}`,
    goal: 'Understand what changed here and whether it is right.',
    why,
    risk: 0, // nobody has judged it
    noise: false,
    chunkIds: cs.map((c) => c.id),
  }));
}

function finish(raw: any, drafts: Omit<Quest, 'id' | 'critical'>[], chunks: Chunk[]): Plan {
  const byId = new Map(chunks.map((c) => [c.id, c]));
  const quests: Omit<Quest, 'id' | 'critical'>[] = [];
  for (const d of drafts) {
    const parts: string[][] = [[]];
    let lines = 0;
    for (const id of d.chunkIds) {
      const n = stats([byId.get(id)!]).changed;
      const cur = parts[parts.length - 1];
      if (cur.length && (lines + n > MAX_LINES || cur.length >= MAX_CHUNKS)) {
        parts.push([id]);
        lines = n;
      } else {
        cur.push(id);
        lines += n;
      }
    }
    parts.forEach((ids, i) => quests.push({ ...d, title: parts.length > 1 ? `${d.title} (${i + 1}/${parts.length})` : d.title, chunkIds: ids }));
  }
  const top = Math.max(0, ...quests.map((q) => q.risk));
  const critical = top >= 3 ? quests.findIndex((q) => q.risk === top) : -1;
  const noise = chunks.filter((c) => c.noise);
  if (noise.length)
    quests.push({
      title: 'Lockfiles and generated files',
      goal: 'Check that nothing here is a surprise, then clear it in one go.',
      why: 'These files are machine-written, so they are kept apart from the real changes.',
      risk: 1,
      noise: true,
      chunkIds: noise.map((c) => c.id),
    });
  return {
    intent: s(raw?.intent),
    summary: s(raw?.summary, 12_000),
    watchOuts: arr(raw?.watchOuts).map((w) => s(w, 600)).filter(Boolean).slice(0, 5),
    quests: quests.map((q, i) => ({ ...q, id: `q${i + 1}`, critical: i === critical || q.risk === 5 })),
  };
}

/** Mechanical, or small and unlikely to go wrong. Explaining these costs more than it helps. */
export function isSimple(q: Quest, chunks: Chunk[]): boolean {
  return !q.critical && (q.risk === 1 || (q.risk === 2 && stats(chunks).changed <= 40));
}

/** Keep only focus spots and links that point at something real. */
export function normaliseDetail(raw: any, chunks: Chunk[], fileExists: (path: string) => boolean): QuestDetail {
  const out: Record<string, ChunkDetail> = {};
  for (const c of chunks) {
    const r = arr(raw?.chunks).find((x) => x?.id === c.id);
    out[c.id] = {
      explanation: s(r?.explanation, 6000),
      focus: arr(r?.focus)
        .map((f) => {
          const side = f?.side === 'LEFT' ? ('LEFT' as const) : ('RIGHT' as const);
          const span = range(c, side);
          const line = Number(f?.line);
          if (!span || !Number.isInteger(line) || line < span[0] || line > span[1]) return undefined;
          return {
            line,
            endLine: clamp(Number(f.endLine) || line, line, span[1]),
            side,
            severity: (['look', 'warn', 'bug'].includes(f.severity) ? f.severity : 'look') as FocusSeverity,
            note: s(f.note, 1500),
          };
        })
        .filter((f): f is NonNullable<typeof f> => !!f?.note)
        .slice(0, 6),
      links: arr(r?.links)
        .map((l) => ({ path: s(l?.path, 500).replace(/^\.\//, ''), line: Math.max(1, Math.round(Number(l?.line)) || 1), label: s(l?.label, 200) }))
        .filter((l) => l.path && !l.path.startsWith('/') && !l.path.split(/[\\/]/).includes('..') && fileExists(l.path))
        .slice(0, 6),
    };
  }
  const options = arr(raw?.quiz?.options).map((o) => s(o, 300)).filter(Boolean);
  const answer = Number(raw?.quiz?.answer);
  const valid = s(raw?.quiz?.question) && options.length >= 2 && Number.isInteger(answer) && answer >= 0 && answer < options.length;
  return {
    briefing: s(raw?.briefing),
    chunks: out,
    questions: arr(raw?.questions).map((q) => s(q, 200)).filter(Boolean).slice(0, 4),
    quiz: valid ? { question: s(raw.quiz.question, 1000), options, answer, explanation: s(raw.quiz.explanation, 1000) } : undefined,
  };
}
