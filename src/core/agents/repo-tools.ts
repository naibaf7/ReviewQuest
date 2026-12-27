import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { findProgram } from '../find';

const MAX_LINES = 600;
const MAX_CHARS = 40_000;
const MAX_FILE = 4_000_000;

const str = (description: string) => ({ type: 'string', description });
const int = (description: string) => ({ type: 'integer', description });
const tool = (name: string, description: string, properties: Record<string, object>, required: string[]) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });

/** What a model behind a plain endpoint gets to look around with. There is nothing here that writes, runs or connects. */
export const TOOLS = [
  tool('read_file', `Read a file of the repository, with line numbers. At most ${MAX_LINES} lines at a time.`, { path: str('Path relative to the repository'), start_line: int('First line, from 1'), end_line: int('Last line') }, ['path']),
  tool('search', 'Search the files of the repository for an extended regular expression.', { pattern: str('Extended regular expression'), path: str('Only search in this file or folder') }, ['pattern']),
  tool('list_files', 'List the files in a folder of the repository, including subfolders.', { path: str('Folder relative to the repository; leave out for everything') }, []),
];

export function describeTool(name: string, a: any): string {
  if (name === 'read_file') return `Reading ${String(a?.path ?? '').split(/[\\/]/).pop()}`;
  if (name === 'search') return `Searching for ${String(a?.pattern ?? '').slice(0, 40)}`;
  return 'Looking through folders';
}

/** Never throws: what went wrong is an answer the model can work with. */
export async function useTool(root: string, name: string, a: any): Promise<string> {
  try {
    if (name === 'read_file') return await read(root, a);
    if (name === 'search') return await search(root, a);
    if (name === 'list_files') return await list(root, a);
    return `There is no tool called ${name}.`;
  } catch (e) {
    return `Error: ${(e as Error).message}`;
  }
}

/** A path inside the repository, also after following links. Git's own files and ignored ones, such as .env, are off limits. */
async function inside(root: string, given: unknown): Promise<{ full: string; rel: string }> {
  const base = await fs.realpath(root);
  const asked = path.resolve(base, String(given || '.'));
  const full = await fs.realpath(asked).catch(() => {
    throw new Error(`${given} does not exist`);
  });
  for (const p of [asked, full]) {
    const rel = path.relative(base, p);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(`${given} is outside the repository`);
    if (/^\.git$/i.test(rel.split(path.sep)[0])) throw new Error(`${given} is off limits`);
    if (rel && (await git(base, ['check-ignore', '-q', '--', rel])).code === 0) throw new Error(`${given} is ignored by git, so it is not part of the review`);
  }
  return { full, rel: path.relative(base, full) };
}

async function read(root: string, a: any): Promise<string> {
  const { full } = await inside(root, a?.path);
  const stat = await fs.stat(full);
  if (stat.isDirectory()) return `${a.path} is a folder. Use list_files.`;
  if (!stat.isFile() || stat.size > MAX_FILE) return `${a.path} is too large or not a regular file.`;
  const text = await fs.readFile(full, 'utf8');
  if (text.includes('\0')) return `${a.path} is a binary file.`;
  const lines = text.replace(/\n$/, '').split('\n');
  const from = Math.min(Math.max(1, Math.trunc(Number(a.start_line)) || 1), lines.length);
  const to = Math.min(lines.length, from + MAX_LINES - 1, Math.max(from, Math.trunc(Number(a.end_line)) || Infinity));
  const shown = cut(lines.slice(from - 1, to).map((l, i) => `${from + i}\t${l}`).join('\n'));
  return to < lines.length || from > 1 ? `${shown}\n(lines ${from} to ${to} of ${lines.length})` : shown;
}

async function search(root: string, a: any): Promise<string> {
  const { rel } = await inside(root, a?.path);
  const { code, out, err } = await git(root, ['grep', '-nIE', '--untracked', '--no-color', '--no-textconv', '-e', String(a?.pattern ?? ''), '--', `:(literal)${rel || '.'}`]);
  if (code === 1) return 'No matches.';
  if (code !== 0) return `Error: ${err.trim()}`;
  const lines = out.trimEnd().split('\n');
  return cut(lines.slice(0, 200).map((l) => l.slice(0, 300)).join('\n')) + (lines.length > 200 ? `\n(${lines.length - 200} more)` : '');
}

async function list(root: string, a: any): Promise<string> {
  const { rel } = await inside(root, a?.path);
  const { out } = await git(root, ['ls-files', '-co', '--exclude-standard', '--', `:(literal)${rel || '.'}`]);
  const files = out.trimEnd().split('\n');
  return files[0] ? files.slice(0, 1000).join('\n') + (files.length > 1000 ? `\n(${files.length - 1000} more; ask for a subfolder)` : '') : 'No files.';
}

const cut = (s: string) => (s.length > MAX_CHARS ? `${s.slice(0, MAX_CHARS)}\n(cut off here; ask for a smaller part)` : s);

const git = (cwd: string, args: string[]) =>
  new Promise<{ code: number; out: string; err: string }>((resolve) =>
    execFile(findProgram('git') ?? 'git', args, { cwd, timeout: 30_000, maxBuffer: 32_000_000, windowsHide: true }, (e, out, err) => resolve({ code: e ? (typeof e.code === 'number' ? e.code : 2) : 0, out, err: err || e?.message || '' })),
  );
