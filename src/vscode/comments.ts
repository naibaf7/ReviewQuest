import * as vscode from 'vscode';
import { besideOld, findLine, range } from '../core/diff';
import type { Git } from '../core/git';
import { messageOf, type ReviewSession } from '../core/session';
import type { Side } from '../core/types';
import type { ChunkEditor } from './editor';

/** A draft shown in the editor. The buttons on it pass this same object to their commands. */
export interface DraftComment extends vscode.Comment {
  draftId: string;
}
const EDITING = 'draft.editing';
const isEditing = (t: vscode.CommentThread) => t.comments.some((c) => c.contextValue === EDITING);

/** Inline comments in the editor: your drafts, plus open threads from GitHub that can be answered there. */
export class InlineComments implements vscode.Disposable {
  private readonly controller = vscode.comments.createCommentController('reviewquest', 'ReviewQuest');
  /** Separate, because its reply box has to say that replies are not drafts. */
  private readonly github = vscode.comments.createCommentController('reviewquest-github', 'GitHub');
  private readonly shown = new Map<string, { thread: vscode.CommentThread; content: string }>();
  private current?: { session: ReviewSession; git: Git };

  constructor(private readonly editor: ChunkEditor) {
    this.controller.options = { prompt: 'Draft a review comment', placeHolder: 'Stays a draft until you post the review' };
    this.github.options = { prompt: 'Reply on GitHub', placeHolder: 'Posted right away, under your account' };
    this.controller.commentingRangeProvider = {
      provideCommentingRanges: (doc) => {
        const loc = this.current && this.editor.locate(doc.uri, this.current.session, this.current.git);
        if (!loc) return [];
        return this.current!.session.state.chunks
          .filter((c) => c.path === loc.path)
          .map((c) => range(c, loc.side))
          .filter((r): r is [number, number] => !!r)
          .map(([a, b]) => new vscode.Range(a - 1, 0, b - 1, 0));
      },
    };
  }

  async create(reply: vscode.CommentReply) {
    const c = this.current;
    const loc = c && this.editor.locate(reply.thread.uri, c.session, c.git);
    const r = reply.thread.range;
    // Keeps the text in place, so it can still be copied or added later.
    if (!c || !loc || !r) return void vscode.window.showWarningMessage('Not added: this file does not match an open review right now.');
    const error = await c.session.addDraft({ ...loc, line: r.end.line + 1, startLine: r.start.line + 1, body: reply.text }).catch(messageOf);
    if (error) return void vscode.window.showWarningMessage(error);
    reply.thread.dispose(); // redrawn from the session's state
  }

  /** Turns a draft into a text box, in the place where it is shown. */
  edit(c: DraftComment) {
    for (const { thread } of this.shown.values())
      if (thread.comments.includes(c)) {
        c.mode = vscode.CommentMode.Editing;
        c.contextValue = EDITING;
        thread.comments = [...thread.comments];
      }
  }

  /** By now VS Code has put the new text into the comment. */
  save(c: DraftComment) {
    const text = typeof c.body === 'string' ? c.body : c.body.value;
    const session = this.current?.session;
    this.stopEditing(c); // VS Code has closed the text box already
    if (text.trim()) session?.editDraft(c.draftId, text);
    else void vscode.window.showWarningMessage('Not saved, because the comment was empty. To remove the draft, use Delete.');
  }

  /** Shows the draft as it was last saved. */
  stopEditing(c: DraftComment) {
    for (const x of this.shown.values())
      if (x.thread.comments.includes(c)) {
        c.contextValue = 'draft';
        x.content = '';
      }
    this.sync(this.current?.session, this.current?.git);
  }

  /** The GitHub thread behind one shown in the editor. */
  idOf(thread: vscode.CommentThread): string | undefined {
    for (const [key, x] of this.shown) if (x.thread === thread) return /^github (\S+) /.exec(key)?.[1];
    return undefined;
  }

  sync(session: ReviewSession | undefined, git: Git | undefined) {
    this.current = session && git ? { session, git } : undefined;
    const docs = new Map<string, vscode.Uri>();
    if (session && git)
      for (const e of vscode.window.visibleTextEditors) {
        const loc = this.editor.locate(e.document.uri, session, git);
        if (loc) docs.set(`${loc.side}:${loc.path}`, e.document.uri);
      }
    const keep = new Set<string>();
    // Going to another file must not throw away an edit that is not saved yet.
    if (session && !session.state.submitted)
      for (const [key, { thread }] of this.shown) if (isEditing(thread) && session.state.drafts.some((d) => !d.stale && key.startsWith(`draft ${d.id} `))) keep.add(key);
    // Threads are updated in place: replacing one would close it, along with any reply being typed.
    const show = (id: string, where: string, start: number, end: number, comments: { author: string; body: string; at?: string }[], look: { label: string; kind: string; canReply: boolean; draftId?: string }) => {
      const uri = docs.get(where);
      if (!uri) return;
      const key = `${id} ${uri}`;
      keep.add(key);
      const content = JSON.stringify([start, end, comments, look]);
      const known = this.shown.get(key);
      if (known && (known.content === content || isEditing(known.thread))) return;
      const range = new vscode.Range(start - 1, 0, end - 1, 0);
      const bodies = comments.map((c): vscode.Comment => ({ body: new vscode.MarkdownString(c.body), mode: vscode.CommentMode.Preview, author: { name: c.author }, timestamp: c.at ? new Date(c.at) : undefined, ...(look.draftId && { draftId: look.draftId, contextValue: 'draft' }) }));
      const t = known?.thread ?? (look.kind === 'draft' ? this.controller : this.github).createCommentThread(uri, range, bodies);
      if (known) {
        t.range = range;
        t.comments = bodies;
      } else t.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
      t.canReply = look.canReply;
      t.label = look.label;
      t.contextValue = look.kind;
      this.shown.set(key, { thread: t, content });
    };
    if (session) {
      const { chunks, drafts, threads, submitted } = session.state;
      // Comments on removed lines go where those lines were in the new version. The old one is not open in the
      // regular editor, and a diff in a single column keeps it hidden, along with any comments on it.
      const spot = (path: string, side: Side, start: number, end: number) => {
        const at = side === 'LEFT' && docs.has(`RIGHT:${path}`) ? besideOld(chunks, path, end) : undefined;
        if (at === undefined) return { where: `${side}:${path}`, start, end, on: '' };
        const kind = findLine(chunks, path, 'LEFT', end)?.line.kind === '-' ? 'removed' : 'old';
        return { where: `RIGHT:${path}`, start: at, end: at, on: ` on ${kind} line${start < end ? `s ${start}–` : ' '}${end}` };
      };
      // Once posted, they come back as threads.
      for (const d of submitted?.url ? [] : drafts) {
        if (d.stale) continue;
        const { where, start, end, on } = spot(d.path, d.side, d.startLine ?? d.line, d.line);
        show(`draft ${d.id}`, where, start, end, [{ author: d.finding ? 'From the agent' : 'You', body: d.body }], { label: `Draft${on}, not posted yet`, kind: 'draft', canReply: false, draftId: d.id });
      }
      for (const t of threads)
        if (!t.resolved && t.line !== undefined) {
          const { where, start, end, on } = spot(t.path, t.side, t.line, t.line);
          show(`github ${t.id}`, where, start, end, t.comments, { label: `On GitHub${on}${t.outdated ? ' (outdated)' : ''}`, kind: t.canResolve ? 'github.resolvable' : 'github', canReply: !!t.canReply });
        }
    }
    for (const [key, x] of this.shown)
      if (!keep.has(key)) {
        x.thread.dispose();
        this.shown.delete(key);
      }
  }

  dispose() {
    this.controller.dispose();
    this.github.dispose();
  }
}
