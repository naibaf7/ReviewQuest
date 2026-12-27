import assert from 'node:assert/strict';
import { test } from 'node:test';
import { besideOld, chunkName, carryOver, labelSpot, within, parseDiff, renderChunks, stats, toChunks } from '../src/core/diff';
import { Git, parseRemote } from '../src/core/git';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { numbered, Repo, tmp } from './helpers';

const chunksOf = async (r: Repo, a: string, b: string) => toChunks(parseDiff(await (await Git.open(r.dir)).diff(a, b)));

test('line numbers match the real files for every kind of change', async () => {
  const r = new Repo();
  r.write('src/a.ts', numbered(200));
  r.write('gone.txt', 'bye\n');
  r.write('old name.txt', numbered(20));
  r.write('bin.dat', Buffer.from([0, 1, 2]));
  const base = r.commit();
  r.write('src/a.ts', numbered(200).replace('line 10\n', 'line ten\nextra\n').replace('line 150\n', ''));
  r.git('rm', '-q', 'gone.txt');
  r.git('mv', 'old name.txt', 'new näme.txt');
  r.write('bin.dat', Buffer.from([0, 9, 9]));
  r.write('tricky.sql', '-- comment\n++ plus\ndiff --git a/x b/x\n@@ -1 +1 @@\n');
  r.write('no-eol.txt', 'one\ntwo');
  const head = r.commit();
  // Settings that would change the diff format must not matter.
  r.git('config', 'diff.noprefix', 'true');
  r.git('config', 'diff.mnemonicPrefix', 'true');
  r.git('config', 'diff.context', '10');
  const chunks = await chunksOf(r, base, head);
  const by = (p: string) => chunks.filter((c) => c.path === p);

  for (const c of chunks)
    for (const l of c.lines) {
      if (l.newLine) assert.equal(r.git('show', `${head}:${c.path}`).split('\n')[l.newLine - 1], l.text);
      if (l.oldLine) assert.equal(r.git('show', `${base}:${c.oldPath ?? c.path}`).split('\n')[l.oldLine - 1], l.text);
    }
  assert.equal(by('src/a.ts').length, 2);
  assert.equal(by('gone.txt')[0].status, 'deleted');
  assert.equal(by('new näme.txt')[0].oldPath, 'old name.txt');
  assert.match(by('bin.dat')[0].note!, /Binary/);
  assert.equal(by('tricky.sql')[0].lines.length, 4);
  assert.equal(by('no-eol.txt')[0].lines.length, 2);
  assert.equal(chunks.length, 7);
});

test('long hunks split into readable parts without losing lines', async () => {
  const r = new Repo();
  const base = r.commit();
  const fn = (i: number) => `function f${i}() {\n  const x = ${i};\n\n  return x;\n}\n\n`;
  r.write('big.ts', Array.from({ length: 80 }, (_, i) => fn(i)).join(''));
  const chunks = await chunksOf(r, base, r.commit());
  assert.ok(chunks.length > 5);
  assert.equal(stats(chunks).additions, 480);
  assert.deepEqual(chunks.flatMap((c) => c.lines.map((l) => l.newLine)), Array.from({ length: 480 }, (_, i) => i + 1));
  for (const c of chunks) assert.ok(c.lines.length <= 90);
  for (const c of chunks.slice(1)) assert.match(c.lines[0].text, /^function/); // never mid-function
});

test('carry-over keeps untouched chunks and drops edited ones, even after a rebase', async () => {
  const r = new Repo();
  r.write('a.ts', numbered(300));
  r.write('b.ts', numbered(50));
  const base = r.commit();
  const edit = (s: string) => s.replace('line 100\n', 'CHANGED 100\n').replace('line 200\n', 'CHANGED 200\n');
  r.git('checkout', '-qb', 'feature');
  r.write('a.ts', edit(numbered(300)));
  r.write('new.ts', numbered(200, (i) => (i % 10 ? `  x${i}` : '')));
  const first = await chunksOf(r, base, r.commit());

  // main moves on and shifts every line; the author rebases, edits one hunk and part of the new file
  r.git('checkout', '-q', 'main');
  r.write('a.ts', 'header\nheader\n' + numbered(300));
  const base2 = r.commit();
  r.git('checkout', '-qb', 'feature2');
  r.write('a.ts', 'header\nheader\n' + edit(numbered(300)).replace('CHANGED 200\n', 'CHANGED AGAIN\n'));
  r.write('new.ts', numbered(200, (i) => (i === 190 ? '  EDIT' : i % 10 ? `  x${i}` : '')));
  const second = await chunksOf(r, base2, r.commit());

  const kept = new Set(carryOver(first, second));
  const dropped = second.filter((c) => !kept.has(c.id));
  assert.equal(second.filter((c) => c.path === 'a.ts').length, 2);
  assert.ok(kept.size >= 2);
  assert.ok(dropped.some((c) => c.lines.some((l) => l.text === 'CHANGED AGAIN')));
  assert.ok(dropped.some((c) => c.lines.some((l) => l.text === '  EDIT')));
  assert.equal(dropped.length, 2);
  assert.deepEqual(carryOver([], second), []);
});

test('the prompt budget is respected', async () => {
  const r = new Repo();
  const base = r.commit();
  for (let i = 0; i < 30; i++) r.write(`f${i}.ts`, numbered(100, (n) => `const value_${n} = ${n};`));
  const chunks = await chunksOf(r, base, r.commit());
  assert.equal(renderChunks(chunks, 1e9).trimmed, false);
  const small = renderChunks(chunks, 20_000);
  assert.ok(small.trimmed && small.text.length <= 20_000);
  for (const c of chunks) assert.ok(small.text.includes(c.id));
});

test('a first commit can be reviewed, and later ones offer more choices', async () => {
  const r = new Repo();
  r.write('a.ts', numbered(5));
  r.write('dir/b.ts', numbered(3));
  const first = r.commit('Initial commit');
  const git = await Git.open(r.dir);
  const only = await git.localScopes(first);
  assert.deepEqual(only.map((s) => [s.kind, s.name]), [['all', 'Initial commit']]);
  const all = await chunksOf(r, only[0].from, first);
  assert.deepEqual(all.map((c) => [c.path, c.status, c.lines.length]), [['a.ts', 'added', 5], ['dir/b.ts', 'added', 3]]);

  r.write('a.ts', numbered(6));
  const second = r.commit('More');
  assert.deepEqual((await git.localScopes(second)).map((s) => s.kind), ['commit', 'all']); // on main itself
  assert.equal((await git.localScopes(second))[0].from, first);
  const next = await chunksOf(r, only[0].from, second);
  assert.deepEqual(carryOver(all, next).map((id) => next.find((c) => c.id === id)!.path), ['dir/b.ts']);

  r.git('checkout', '-qb', 'feature');
  r.write('c.ts', 'x\n');
  const scopes = await git.localScopes(r.commit('Feature'));
  assert.deepEqual(scopes.map((s) => [s.kind, s.from === second]), [['branch', true], ['commit', true], ['all', false]]);
});

test('a branch is compared with where it split off, however main has moved', async () => {
  const r = new Repo();
  const remote = tmp();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  r.git('remote', 'add', 'origin', remote);
  r.write('main.ts', 'one\n');
  const split = r.commit();
  r.git('push', '-q', '-u', 'origin', 'main');
  r.git('checkout', '-qb', 'feature');
  r.write('mine.ts', 'mine\n');
  const mine = r.commit();

  // Others push to main. This clone has not fetched, so its origin/main is stale.
  const other = tmp();
  execFileSync('git', ['clone', '-q', remote, other], { stdio: 'ignore' });
  const there = (...a: string[]) => execFileSync('git', ['-c', 'user.name=o', '-c', 'user.email=o@example.com', ...a], { cwd: other, encoding: 'utf8' }).trim();
  there('commit', '-q', '--allow-empty', '-m', 'x');
  execFileSync('sh', ['-c', 'echo theirs > theirs.ts'], { cwd: other });
  there('add', '-A');
  there('commit', '-qm', 'theirs');
  there('push', '-q');
  const tip = there('rev-parse', 'HEAD');

  const git = await Git.open(r.dir);
  const [branch] = await git.localScopes(mine);
  assert.deepEqual([branch.kind, branch.from, branch.ahead, branch.behind], ['branch', split, 1, 2]);
  assert.deepEqual((await chunksOf(r, branch.from, mine)).map((c) => c.path), ['mine.ts']);
  assert.equal(await git.remoteTip('origin', 'main'), tip);

  // The branch takes in newer main while origin/main is stale again: their work is still not ours.
  r.git('update-ref', 'refs/remotes/origin/main', split);
  r.git('merge', '-q', '--no-edit', tip);
  const merged = r.git('rev-parse', 'HEAD');
  const [after] = await git.localScopes(merged);
  assert.equal(after.from, tip);
  assert.deepEqual((await chunksOf(r, after.from, merged)).map((c) => c.path), ['mine.ts']);

  // Offline, a fresher local main still beats the stale remote one.
  r.git('update-ref', 'refs/remotes/origin/main', split);
  r.git('update-ref', 'refs/heads/main', tip);
  r.git('remote', 'set-url', 'origin', '/nowhere');
  const [offline] = await git.localScopes(merged);
  assert.deepEqual([offline.from, offline.name], [tip, 'main']);
  assert.deepEqual((await git.branches()).map((b) => b.name).sort(), ['main', 'origin/main']);
});

test('remote URLs', () => {
  const want = { host: 'github.com', owner: 'o', name: 'r.js' };
  for (const u of ['https://github.com/o/r.js.git', 'https://tok@github.com/o/r.js', 'git@github.com:o/r.js.git', 'ssh://git@github.com:22/o/r.js.git']) assert.deepEqual(parseRemote(u), want);
  assert.equal(parseRemote('/local/path'), undefined);
});

test('chunks are named after what they declare, or what they sit in', () => {
  const name = (header: string, ...lines: string[]) => chunkName({ header, lines: lines.map((text) => ({ kind: '+', text })) } as any);
  assert.equal(name('', 'import x', 'export async function load() {', 'const y = 1;'), 'load');
  assert.equal(name('class Store:', '    return 1'), 'Store');
  assert.equal(name('[section]', 'a = 1'), '[section]');
  assert.equal(name('', '  indented()'), undefined);
});

test('a chunk label goes where a long line cannot push it out of view', async () => {
  const r = new Repo();
  r.write('a.ts', 'x\n');
  const base = r.commit();
  const long = 'const value = '.padEnd(150, 'y');
  r.write('mixed.ts', `${long}\n}\n${long}\n`);
  r.write('long.ts', `${long}\n`.repeat(6) + '}\n');
  const chunks = await chunksOf(r, base, r.commit());
  const by = (p: string) => chunks.find((c) => c.path === p)!;
  assert.deepEqual(labelSpot(by('mixed.ts'), 'RIGHT', 16), { line: 2, before: false });
  assert.deepEqual(labelSpot(by('mixed.ts'), 'RIGHT', 16, new Set([2])), { line: 1, before: true });
  assert.deepEqual(labelSpot(by('long.ts'), 'RIGHT', 16), { line: 1, before: true });
  assert.equal(labelSpot(by('long.ts'), 'LEFT', 16), undefined);
});

test('comments find their place next to removed lines, and selections stay inside the chunk', async () => {
  const r = new Repo();
  r.write('a.ts', numbered(30));
  r.write('gone.ts', 'one\ntwo\n');
  const base = r.commit();
  r.write('a.ts', numbered(30).replace('line 10\nline 11\n', 'new\n').replace('line 30\n', ''));
  fs.rmSync(path.join(r.dir, 'gone.ts'));
  const chunks = await chunksOf(r, base, r.commit());
  const c = chunks.find((x) => x.path === 'a.ts')!;
  assert.equal(besideOld(chunks, 'a.ts', 10), 10); // where the replacement starts
  assert.equal(besideOld(chunks, 'a.ts', 12), 11); // still there, one line higher
  assert.equal(besideOld(chunks, 'a.ts', 30), 28); // nothing follows, so the last line before it
  assert.equal(besideOld(chunks, 'a.ts', 20), undefined);
  assert.deepEqual(within(c, 'RIGHT', 1, 10), [7, 10]);
  assert.deepEqual(within(c, 'LEFT', 10, 11), [10, 11]);
  assert.equal(within(c, 'RIGHT', 20, 22), undefined);
});
