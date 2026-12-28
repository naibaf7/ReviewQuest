import assert from 'node:assert/strict';
import { test } from 'node:test';
import { award, currentStreak, levelOf, newProfile, readingTime } from '../src/core/game';
import { extractJson, unescaped } from '../src/core/agents/json';
import { normaliseDetail, normalisePlan, isSimple } from '../src/core/plan';
import type { Chunk } from '../src/core/types';

const chunk = (id: string, lines = 10, over: Partial<Chunk> = {}): Chunk => ({
  id, path: `src/${id}.ts`, status: 'modified', hunk: 0, part: 1, parts: 1, header: '', noise: false,
  lines: Array.from({ length: lines }, (_, i) => ({ kind: '+' as const, text: `x${i}`, newLine: i + 1 })), ...over,
});

test('every chunk lands in exactly one quest whatever the agent says', () => {
  const chunks = [chunk('c1'), chunk('c2'), chunk('c3'), chunk('c4', 5, { noise: true })];
  const check = (raw: unknown) => {
    const p = normalisePlan(raw, chunks);
    assert.deepEqual(p.quests.flatMap((q) => q.chunkIds).sort(), ['c1', 'c2', 'c3', 'c4']);
    return p;
  };
  const p = check({ intent: 'i', quests: [{ title: 'A', risk: 9, chunkIds: ['c2', 'c2', 'nope', 4] }, { title: 'dup', risk: 1, chunkIds: ['c2'] }] });
  assert.equal(p.quests[0].risk, 5);
  assert.ok(p.quests[0].critical);
  assert.ok(p.quests.at(-1)!.noise);
  check(null);
  check({ quests: 'garbage' });
  check({ quests: [null, { chunkIds: null }] });
});

test('oversized quests are split', () => {
  const chunks = Array.from({ length: 10 }, (_, i) => chunk(`c${i}`, 90));
  const p = normalisePlan({ quests: [{ title: 'Huge', risk: 2, chunkIds: chunks.map((c) => c.id) }] }, chunks);
  assert.ok(p.quests.length >= 3);
  assert.match(p.quests[0].title, /\(1\/\d\)/);
});

test('focus spots and links that point nowhere are dropped', () => {
  const d = normaliseDetail(
    {
      chunks: [{ id: 'c1', explanation: 'e',
        focus: [{ line: 3, endLine: 99, side: 'RIGHT', severity: 'bug', note: 'n' }, { line: 500, side: 'RIGHT', severity: 'bug', note: 'n' }, { line: 1, side: 'LEFT', severity: 'look', note: 'n' }],
        links: [{ path: './ok.ts', line: 2, label: 'l' }, { path: '../../etc/passwd', line: 1, label: '' }, { path: '/etc/passwd', line: 1, label: '' }, { path: 'missing.ts', line: 1, label: '' }] }],
      quiz: { question: 'q', options: ['a', 'b'], answer: 7, explanation: '' },
    },
    [chunk('c1')],
    (p) => p !== 'missing.ts',
  );
  assert.deepEqual(d.chunks.c1.focus.map((f) => [f.line, f.endLine]), [[3, 10]]);
  assert.deepEqual(d.chunks.c1.links.map((l) => l.path), ['ok.ts']);
  assert.equal(d.quiz, undefined);
});

test('careful reading pays more than skimming', () => {
  const base = { type: 'chunk' as const, changed: 20, risk: 3, critical: false, spots: 2 };
  const careful = award(newProfile(), { ...base, seenMs: readingTime(20), inspected: 2 });
  const skipped = award(newProfile(), { ...base, seenMs: readingTime(20), inspected: 0 });
  const rushed = award(newProfile(), { ...base, seenMs: 200, inspected: 0 });
  assert.ok(careful.points > skipped.points && skipped.points > rushed.points);
  assert.ok(rushed.rushed);
});

test('levels never go backwards and streaks survive weekends', () => {
  for (let x = 0, last = 1; x < 20_000; x += 37) {
    const l = levelOf(x);
    assert.ok(l.level >= last && l.into >= 0 && l.into < l.span);
    last = l.level;
  }
  const p = newProfile();
  const day = (d: string) => new Date(`${d}T12:00:00`);
  award(p, { type: 'spot' }, day('2026-12-24')); // Thursday
  award(p, { type: 'spot' }, day('2026-12-25'));
  assert.equal(p.streak, 2);
  award(p, { type: 'spot' }, day('2026-12-28')); // Monday
  assert.equal(p.streak, 3);
  award(p, { type: 'spot' }, day('2026-12-28'));
  assert.equal(p.streak, 3);
  assert.equal(currentStreak(p, day('2026-12-29')), 3);
  assert.equal(currentStreak(p, day('2026-12-30')), 0);
  award(p, { type: 'spot' }, day('2026-12-30'));
  assert.equal(p.streak, 1);
  assert.equal(p.bestStreak, 3);
});

test('JSON is found inside prose and fences', () => {
  assert.deepEqual(extractJson('Sure {not json}\n```json\n{"a":"}{","b":{"c":1}}\n``` done'), { a: '}{', b: { c: 1 } });
  assert.throws(() => extractJson('nothing {"a":'));
});

test('characters the agent escaped twice are put right, but code and deliberate escapes are left alone', () => {
  const reply = extractJson(String.raw`{"note":"Slow \\u2014 O(n\\u00b2)","list":["a \\u2192 b","\\ud83d\\ude80"],"n":1,"none":null}`);
  assert.deepEqual(unescaped(reply), { note: 'Slow — O(n²)', list: ['a → b', '🚀'], n: 1, none: null });
  for (const kept of [String.raw`matches ${'`'}\u2014${'`'} only`, String.raw`strips \u200b, \u0000 and \u003c`, String.raw`written as \\u2014`, String.raw`C:\users, \u12`, String.raw`half a pair \ud83d`]) assert.equal(unescaped(kept), kept);
});

test('only mechanical or small low-risk quests count as simple', () => {
  const lines = (n: number) => [{ lines: Array.from({ length: n }, () => ({ kind: '+', text: '' })) }] as any;
  const q = (risk: number, critical = false) => ({ risk, critical }) as any;
  assert.deepEqual([isSimple(q(1), lines(300)), isSimple(q(2), lines(40)), isSimple(q(2), lines(41)), isSimple(q(3), lines(2)), isSimple(q(0), lines(2)), isSimple(q(1, true), lines(2))], [true, true, false, false, false, false]);
});
