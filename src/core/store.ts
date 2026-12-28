import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { unescaped } from './agents/json';
import { newProfile, type Profile } from './game';
import type { ReviewState } from './types';

async function readJson<T>(file: string): Promise<T | undefined> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    // Keep the damaged file for rescue instead of overwriting it on the next save.
    await fs.rename(file, `${file}.corrupt-${Date.now()}`);
    return undefined;
  }
}

/** An unfinished review, in as much detail as a list needs. */
export interface SavedReview {
  key: string;
  title: string;
  prNumber?: number;
  branch?: string;
  done: number;
  total: number;
  /** ISO date of the last change. */
  updated: string;
}

async function writeJson(file: string, value: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await fs.rename(tmp, file);
}

/**
 * Review state lives inside the repository's .git directory: never committed, shared by all worktrees, and
 * the same whether the repository is open in VS Code or Grok Build.
 */
export class ReviewStore {
  private pending?: ReviewState;
  private timer?: NodeJS.Timeout;
  private writing: Promise<void> = Promise.resolve();
  constructor(private readonly gitDir: string) {}

  private file(key: string) {
    return path.join(this.gitDir, 'reviewquest', `${key.replace(/[^\w.-]+/g, '_')}.json`);
  }
  async load(key: string): Promise<ReviewState | undefined> {
    const s = await readJson<ReviewState>(this.file(key));
    if (s?.version !== 1 || s.key !== key) return undefined;
    // Up to 0.1.4, answers were saved with characters that the agent had escaped twice.
    return { ...s, plan: unescaped(s.plan), details: unescaped(s.details), drafts: unescaped(s.drafts) };
  }
  /** Unfinished reviews, most recent first. */
  async list(): Promise<SavedReview[]> {
    const dir = path.dirname(this.file(''));
    const names = (await fs.readdir(dir).catch(() => [])).filter((n) => n.endsWith('.json'));
    const all = await Promise.all(names.map((n) => summarise(path.join(dir, n)).catch(() => undefined)));
    return all.filter((r): r is SavedReview => !!r).sort((a, b) => b.updated.localeCompare(a.updated));
  }
  async remove(key: string) {
    await fs.rm(this.file(key), { force: true });
  }
  save(s: ReviewState) {
    this.pending = s;
    this.timer ??= setTimeout(() => void this.flush().catch(() => {}), 400);
  }
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const s = this.pending;
    this.pending = undefined;
    if (s) this.writing = this.writing.catch(() => {}).then(() => writeJson(this.file(s.key), s));
    return this.writing;
  }
}

/** Reviews hold whole diffs, so files that have not changed are not read again. */
const summaries = new Map<string, { mtime: number; review?: SavedReview }>();
async function summarise(file: string): Promise<SavedReview | undefined> {
  const { mtimeMs: mtime, mtime: date } = await fs.stat(file);
  const known = summaries.get(file);
  if (known?.mtime === mtime) return known.review;
  let review: SavedReview | undefined;
  try {
    const s = JSON.parse(await fs.readFile(file, 'utf8')) as ReviewState;
    if (s.version === 1 && !s.submitted) {
      const carried = new Set(s.carried);
      const active = s.chunks.filter((c) => !carried.has(c.id));
      review = { key: s.key, title: s.title, prNumber: s.pr?.number, branch: branchesOf(s)[0], done: active.filter((c) => s.progress[c.id]?.status).length, total: active.length, updated: date.toISOString() };
    }
  } catch {
    // Damaged. Opening it deals with that; a list just leaves it out.
  }
  summaries.set(file, { mtime, review });
  return review;
}

/** Where a review belongs, best guess first. Reviews saved by older versions did not record their branch. */
export function branchesOf(s: ReviewState): string[] {
  if (s.branch) return [s.branch];
  if (s.pr) return [`reviewquest/pr-${s.pr.number}`, s.pr.headRef];
  const name = /^(?:branch|all)-(.+)$/.exec(s.key)?.[1];
  return name ? [name] : [];
}

export class ProfileStore {
  constructor(private readonly file = path.join(process.env.REVIEWQUEST_HOME || path.join(os.homedir(), '.reviewquest'), 'profile.json')) {}
  private queue: Promise<unknown> = Promise.resolve();

  async load(): Promise<Profile> {
    const p = await readJson<Profile>(this.file);
    const fresh = newProfile();
    return p?.version === 1 ? { ...fresh, ...p, counts: { ...fresh.counts, ...p.counts } } : fresh;
  }
  /** Re-reads before writing, so two editor windows do not erase each other's points. */
  update<T>(fn: (p: Profile) => T): Promise<{ profile: Profile; result: T }> {
    const next = this.queue.catch(() => {}).then(async () => {
      const profile = await this.load();
      const result = fn(profile);
      await writeJson(this.file, profile);
      return { profile, result };
    });
    this.queue = next;
    return next;
  }
}
