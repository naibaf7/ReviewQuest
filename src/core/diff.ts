import type { Chunk, DiffLine, FileStatus } from './types';

interface RawHunk {
  header: string;
  lines: DiffLine[];
}
export interface FileDiff {
  path: string;
  oldPath?: string;
  status: FileStatus;
  hunks: RawHunk[];
  note?: string;
}

const NOISE = [
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum|flake\.lock)$/,
  /(^|\/)(dist|vendor|node_modules|third_party|__snapshots__)\//,
  /\.(min\.(js|css)|map|snap|pb\.go|g\.dart)$/,
  /_pb2(_grpc)?\.pyi?$/,
];
export const isNoise = (path: string) => NOISE.some((r) => r.test(path));

/** Undo git's C-style quoting of unusual paths. */
function unquote(p: string): string {
  if (!p.startsWith('"')) return p;
  const bytes: number[] = [];
  const s = p.slice(1, p.lastIndexOf('"'));
  const esc: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\') {
      const cp = s.codePointAt(i)!;
      bytes.push(...Buffer.from(String.fromCodePoint(cp)));
      if (cp > 0xffff) i++;
      continue;
    }
    const oct = /^[0-7]{3}/.exec(s.slice(i + 1, i + 4));
    if (oct) {
      bytes.push(parseInt(oct[0], 8));
      i += 3;
    } else {
      bytes.push(esc[s[++i]] ?? s.charCodeAt(i));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

const stripPrefix = (p: string) => unquote(p.replace(/\t$/, '')).replace(/^[ab]\//, '');

/** Path from "diff --git a/X b/X"; only needed when there are no ---/+++/rename lines, where both sides match. */
function pathFromGitHeader(line: string): string {
  const rest = line.slice('diff --git '.length);
  if (rest.startsWith('"')) return stripPrefix(rest.slice(0, rest.indexOf('" ') + 1));
  return rest.slice(0, (rest.length - 1) / 2).replace(/^a\//, '');
}

export function parseDiff(text: string): FileDiff[] {
  const src = text.split('\n');
  const files: FileDiff[] = [];
  let file: FileDiff | undefined;
  for (let i = 0; i < src.length; i++) {
    const l = src[i];
    if (l.startsWith('diff --git ')) {
      file = { path: pathFromGitHeader(l), status: 'modified', hunks: [] };
      files.push(file);
    } else if (!file) {
      continue;
    } else if (l.startsWith('new file mode')) {
      file.status = 'added';
    } else if (l.startsWith('deleted file mode')) {
      file.status = 'deleted';
    } else if (l.startsWith('rename from ')) {
      file.status = 'renamed';
      file.oldPath = unquote(l.slice(12));
    } else if (l.startsWith('rename to ')) {
      file.path = unquote(l.slice(10));
      file.note = `Renamed from ${file.oldPath}`;
    } else if (l.startsWith('new mode ')) {
      file.note = `File mode changed to ${l.slice(9)}`;
    } else if (l.startsWith('Binary files ')) {
      file.note = `Binary file ${file.status}`;
    } else if (l.startsWith('--- ') && l !== '--- /dev/null') {
      if (file.status !== 'renamed') file.path = stripPrefix(l.slice(4));
    } else if (l.startsWith('+++ ') && l !== '+++ /dev/null') {
      file.path = stripPrefix(l.slice(4));
    } else if (l.startsWith('@@ ')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(l);
      if (!m) continue;
      let oldLine = +m[1];
      let newLine = +m[3];
      let oldLeft = m[2] === undefined ? 1 : +m[2];
      let newLeft = m[4] === undefined ? 1 : +m[4];
      const hunk: RawHunk = { header: m[5], lines: [] };
      // Consume by count, so content that looks like diff syntax cannot confuse the parser.
      while ((oldLeft > 0 || newLeft > 0) && i + 1 < src.length) {
        const c = src[++i];
        const body = c.slice(1);
        if (c[0] === '+') {
          hunk.lines.push({ kind: '+', text: body, newLine: newLine++ });
          newLeft--;
        } else if (c[0] === '-') {
          hunk.lines.push({ kind: '-', text: body, oldLine: oldLine++ });
          oldLeft--;
        } else if (c[0] !== '\\') {
          hunk.lines.push({ kind: ' ', text: body, oldLine: oldLine++, newLine: newLine++ });
          oldLeft--;
          newLeft--;
        }
      }
      file.hunks.push(hunk);
    }
  }
  return files;
}

const changed = (l: DiffLine) => l.kind !== ' ';
const indent = (s: string) => /^\s*/.exec(s)![0].replace(/\t/g, '    ').length;

/** Slice a long hunk near `target` lines, preferring blank lines followed by top-level code. */
export function splitLines(lines: DiffLine[], target = 60): DiffLine[][] {
  const out: DiffLine[][] = [];
  let rest = lines;
  while (rest.length > target * 1.5) {
    let best = target;
    let bestScore = -Infinity;
    for (let i = Math.floor(target * 0.5); i <= Math.min(rest.length - 8, Math.ceil(target * 1.4)); i++) {
      const prev = rest[i - 1];
      const next = rest[i];
      let score = (-Math.abs(i - target) / target) * 6;
      if (!prev.text.trim()) score += 8;
      if (next.text.trim()) score += Math.max(0, 8 - indent(next.text));
      if (prev.kind === '-' && next.kind !== ' ') score -= 30; // keep a removal with its replacement
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    }
    out.push(rest.slice(0, best));
    rest = rest.slice(best);
  }
  out.push(rest);
  // A slice with nothing changed is not reviewable on its own.
  const merged: DiffLine[][] = [];
  for (const part of out) {
    if (merged.length && (!part.some(changed) || !merged[merged.length - 1].some(changed))) {
      merged[merged.length - 1] = [...merged[merged.length - 1], ...part];
    } else merged.push(part);
  }
  return merged;
}

export function toChunks(files: FileDiff[], target = 60): Chunk[] {
  const chunks: Chunk[] = [];
  const add = (c: Omit<Chunk, 'id'>) => chunks.push({ id: `c${chunks.length + 1}`, ...c });
  for (const f of files) {
    const base = { path: f.path, oldPath: f.oldPath, status: f.status, noise: isNoise(f.path) };
    if (!f.hunks.length) {
      add({ ...base, hunk: 0, part: 1, parts: 1, header: '', lines: [], note: f.note ?? `Empty file ${f.status}` });
      continue;
    }
    f.hunks.forEach((h, hunk) => {
      const parts = base.noise ? [h.lines] : splitLines(h.lines, target);
      parts.forEach((lines, i) =>
        add({ ...base, hunk, part: i + 1, parts: parts.length, header: h.header, lines, note: hunk === 0 && i === 0 ? f.note : undefined }),
      );
    });
  }
  return chunks;
}

export function stats(chunks: Chunk[]) {
  let additions = 0;
  let deletions = 0;
  for (const c of chunks)
    for (const l of c.lines) {
      if (l.kind === '+') additions++;
      else if (l.kind === '-') deletions++;
    }
  return { additions, deletions, changed: additions + deletions, files: new Set(chunks.map((c) => c.path)).size };
}

/** Line range the chunk occupies on one side, or undefined when it has no lines there. */
/**
 * Where a chunk's label is sure to be seen: after one of its first lines that is short enough,
 * or in front of the first line if none is. `taken` lines already end in a note.
 */
export function labelSpot(c: Chunk, side: 'RIGHT' | 'LEFT', room: number, taken: Set<number> = new Set()): { line: number; before: boolean } | undefined {
  const lines = c.lines.flatMap((l) => {
    const line = side === 'RIGHT' ? l.newLine : l.oldLine;
    return line === undefined ? [] : [{ line, width: l.text.replace(/\t/g, '    ').length }];
  });
  if (!lines.length) return undefined;
  const short = lines.slice(0, 4).find((l) => l.width <= room && !taken.has(l.line));
  return short ? { line: short.line, before: false } : { line: lines[0].line, before: true };
}

export function range(c: Chunk, side: 'RIGHT' | 'LEFT'): [number, number] | undefined {
  const ns = c.lines.map((l) => (side === 'RIGHT' ? l.newLine : l.oldLine)).filter((n): n is number => n !== undefined);
  return ns.length ? [ns[0], ns[ns.length - 1]] : undefined;
}

const DECLARES = /^(?:(?:export|default|public|private|protected|static|abstract|async|pub|final)\s+)*(?:function|class|interface|type|enum|struct|trait|impl|def|fn|func|module|namespace|const|let|var)\s+\*?([A-Za-z_$][\w$]*)/;
/** What to call a chunk besides its place: the first thing it declares, or what git says it is inside of. */
export function chunkName(c: Chunk): string | undefined {
  for (const l of c.lines) {
    const name = l.kind !== '-' && DECLARES.exec(l.text)?.[1];
    if (name) return name;
  }
  const inside = c.header.trim();
  return DECLARES.exec(inside)?.[1] ?? (inside ? (inside.length > 40 ? `${inside.slice(0, 40)}…` : inside) : undefined);
}

export function findLine(chunks: Chunk[], path: string, side: 'RIGHT' | 'LEFT', line: number) {
  for (const chunk of chunks) {
    if (chunk.path !== path) continue;
    const hit = chunk.lines.find((l) => (side === 'RIGHT' ? l.newLine : l.oldLine) === line);
    if (hit) return { chunk, line: hit };
  }
  return undefined;
}

/** The part of a selection that lies in this chunk. */
export function within(c: Chunk, side: 'RIGHT' | 'LEFT', from: number, to: number): [number, number] | undefined {
  const ns = c.lines.map((l) => (side === 'RIGHT' ? l.newLine : l.oldLine)).filter((n): n is number => n !== undefined && n >= from && n <= to);
  return ns.length ? [ns[0], ns[ns.length - 1]] : undefined;
}

/** Where a line of the old version belongs in the new one: at itself if it is still there, else at the line that follows. */
export function besideOld(chunks: Chunk[], path: string, oldLine: number): number | undefined {
  const hit = findLine(chunks, path, 'LEFT', oldLine);
  if (!hit) return undefined;
  const lines = chunks.filter((c) => c.path === path && c.hunk === hit.chunk.hunk).flatMap((c) => c.lines);
  const at = lines.indexOf(hit.line);
  return (lines.slice(at).find((l) => l.newLine !== undefined) ?? lines.slice(0, at).reverse().find((l) => l.newLine !== undefined))?.newLine ?? 1;
}

/**
 * Which of `next` were already cleared earlier and have not changed since. Matching is on the text of the
 * hunk including context, not line numbers, so it survives rebases; any doubt means "review it again".
 */
export function carryOver(cleared: Chunk[], next: Chunk[]): string[] {
  const serialise = (c: Chunk) => c.lines.map((l) => `${l.kind}${l.text}\n`).join('');
  const byPath = new Map<string, string>();
  let prev: Chunk | undefined;
  for (const c of cleared) {
    const contiguous = prev && prev.path === c.path && prev.hunk === c.hunk && prev.part + 1 === c.part;
    byPath.set(c.path, (byPath.get(c.path) ?? '\0') + (contiguous ? '' : '\0\n') + serialise(c));
    prev = c;
  }
  return next
    .filter((c) => {
      if (!c.lines.length) return cleared.some((o) => !o.lines.length && o.path === c.path && o.note === c.note && !/binary/i.test(o.note ?? ''));
      // The leading newline anchors the match at a line start.
      return (byPath.get(c.path) ?? '').includes(`\n${serialise(c)}`);
    })
    .map((c) => c.id);
}

/** Diff text with explicit line numbers, which is what lets the agent cite lines accurately. */
export function renderChunk(c: Chunk, maxLines = Infinity): string {
  const head = `### ${c.id} · ${c.path}${c.oldPath && c.oldPath !== c.path ? ` (was ${c.oldPath})` : ''} · ${c.status}${
    c.parts > 1 ? ` · part ${c.part}/${c.parts} of one hunk` : ''
  }${c.header ? ` · in ${c.header}` : ''}${c.note ? ` · ${c.note}` : ''}`;
  const shown = c.lines.slice(0, maxLines).map((l) => {
    const n = l.kind === '-' ? `L${l.oldLine}` : `${l.newLine}`;
    return `${n.padStart(6)} ${l.kind} ${l.text.length > 400 ? l.text.slice(0, 400) + '…' : l.text}`;
  });
  if (c.lines.length > maxLines) shown.push(`       … ${c.lines.length - maxLines} more lines omitted`);
  return [head, ...shown].join('\n');
}

/** Render many chunks within a character budget, trimming the longest ones first. */
export function renderChunks(chunks: Chunk[], budget: number): { text: string; trimmed: boolean } {
  for (const max of [Infinity, 60, 40, 25, 12, 6, 3]) {
    const text = chunks.map((c) => renderChunk(c, max)).join('\n\n');
    if (text.length <= budget) return { text, trimmed: max !== Infinity };
  }
  const text = chunks
    .map((c) => {
      const s = stats([c]);
      return `${c.id} ${c.path} +${s.additions} -${s.deletions} ${c.header.slice(0, 60)}`;
    })
    .join('\n');
  return { text, trimmed: true };
}
