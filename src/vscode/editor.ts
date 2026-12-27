import * as vscode from 'vscode';
import { findLine, labelSpot, range } from '../core/diff';
import type { Git } from '../core/git';
import type { ReviewSession } from '../core/session';
import type { Chunk, FocusSpot, Side } from '../core/types';
import { absolute } from './start';

export const SCHEME = 'reviewquest';
const color = (id: string) => new vscode.ThemeColor(id);

/** Serves files as they are at a given commit: reviewquest:/path?sha */
export class RevisionContent implements vscode.TextDocumentContentProvider {
  git?: Git;
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    if (!this.git || !uri.query) return '';
    try {
      return await this.git.show(uri.query, uri.path.slice(1));
    } catch {
      return ''; // the file does not exist on that side
    }
  }
}
const revision = (sha: string, file: string) => vscode.Uri.from({ scheme: SCHEME, path: `/${file}`, query: sha });

export interface Located {
  path: string;
  side: Side;
}

/** Opens chunks in the regular editor and paints the diff and the spots worth a closer look onto it. */
export class ChunkEditor implements vscode.Disposable {
  private readonly added = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: color('diffEditor.insertedLineBackground'),
    overviewRulerColor: color('editorOverviewRuler.addedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  private readonly removed = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: color('diffEditor.removedLineBackground'),
    overviewRulerColor: color('editorOverviewRuler.deletedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  private readonly removedHint = vscode.window.createTextEditorDecorationType({
    after: { color: color('editorCodeLens.foreground'), margin: '0 0 0 3em', fontStyle: 'italic' },
  });
  private readonly elsewhere = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderColor: color('editorGutter.addedBackground'),
    borderStyle: 'solid',
    borderWidth: '0 0 0 2px',
  });
  /** Frames the current chunk, since its neighbours in the same file look much alike. */
  private readonly top = vscode.window.createTextEditorDecorationType({ isWholeLine: true, borderColor: color('focusBorder'), borderStyle: 'solid', borderWidth: '1px 0 0 0' });
  private readonly bottom = vscode.window.createTextEditorDecorationType({ isWholeLine: true, borderColor: color('focusBorder'), borderStyle: 'solid', borderWidth: '0 0 1px 0' });
  private readonly label = vscode.window.createTextEditorDecorationType({});
  private readonly spots: Record<FocusSpot['severity'], vscode.TextEditorDecorationType>;

  constructor() {
    const spot = (c: string) =>
      vscode.window.createTextEditorDecorationType({
        isWholeLine: true,
        borderColor: color(c),
        borderStyle: 'solid',
        borderWidth: '0 0 0 4px',
        backgroundColor: color('editor.findMatchHighlightBackground'),
        overviewRulerColor: color(c),
        overviewRulerLane: vscode.OverviewRulerLane.Full,
        after: { color: color(c), margin: '0 0 0 2em' },
      });
    this.spots = { look: spot('editorInfo.foreground'), warn: spot('editorWarning.foreground'), bug: spot('editorError.foreground') };
  }

  private get all() {
    return [this.added, this.removed, this.removedHint, this.elsewhere, this.top, this.bottom, this.label, ...Object.values(this.spots)];
  }
  dispose() {
    for (const d of this.all) d.dispose();
  }

  private readonly checked = new WeakMap<vscode.TextDocument, { version: number; s: ReviewSession; fits: boolean }>();
  /** Whether a working file still has the reviewed lines in the reviewed places, whatever happened to it since. */
  private fits(uri: vscode.Uri, s: ReviewSession, file: string): boolean {
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    if (!doc) return true;
    const known = this.checked.get(doc);
    if (known?.version === doc.version && known.s === s) return known.fits;
    // Plain characters only, so another file encoding does not count as a difference.
    const plain = (t: string) => t.replace(/[^\x20-\x7e]/g, '');
    const fits = s.state.chunks.every((c) => c.path !== file || c.lines.every((l) => l.newLine === undefined || (l.newLine <= doc.lineCount && plain(doc.lineAt(l.newLine - 1).text) === plain(l.text))));
    this.checked.set(doc, { version: doc.version, s, fits });
    return fits;
  }

  /** Which file and side of the review a document shows, if any. */
  locate(uri: vscode.Uri, s: ReviewSession, git: Git): Located | undefined {
    if (uri.scheme === SCHEME) {
      const file = uri.path.slice(1);
      if (uri.query === s.state.headSha) return { path: file, side: 'RIGHT' };
      if (uri.query !== s.state.mergeBase) return undefined;
      const c = s.state.chunks.find((x) => (x.oldPath ?? x.path) === file);
      return c && { path: c.path, side: 'LEFT' };
    }
    if (uri.scheme !== 'file') return undefined;
    const c = s.state.chunks.find((x) => absolute(git, x.path).fsPath === uri.fsPath);
    return c && this.fits(uri, s, c.path) ? { path: c.path, side: 'RIGHT' } : undefined;
  }

  /** The working file when it matches the reviewed commit, otherwise a snapshot, so line numbers always fit. */
  private async source(s: ReviewSession, git: Git, file: string): Promise<vscode.Uri> {
    const clean = (await git.head()) === s.state.headSha && !(await git.isModified(file));
    return clean ? absolute(git, file) : revision(s.state.headSha, file);
  }

  async open(s: ReviewSession, git: Git, c: Chunk, asDiff: boolean, line?: number, side?: Side): Promise<void> {
    if (/^Binary/.test(c.note ?? '')) return void (await vscode.commands.executeCommand('vscode.open', absolute(git, c.path), { viewColumn: column(), preserveFocus: true }));
    const gone = c.status === 'deleted';
    const firstChange = c.lines.find((l) => l.kind !== ' ');
    const wantLeft = gone || side === 'LEFT';
    const at = line ?? (wantLeft ? firstChange?.oldLine : (firstChange?.newLine ?? range(c, 'RIGHT')?.[0])) ?? 1;
    const base = revision(s.state.mergeBase, c.oldPath ?? c.path);
    const options: vscode.TextDocumentShowOptions = { viewColumn: column(), preserveFocus: true, preview: true, selection: new vscode.Range(at - 1, 0, at - 1, 0) };
    if (asDiff && !gone) {
      const title = `${c.path.split('/').pop()} (review)`;
      const left = c.status === 'added' ? revision('', c.path) : base;
      const right = await this.source(s, git, c.path);
      await vscode.commands.executeCommand('vscode.diff', left, right, title, options);
      if (line === undefined) for (const e of await shown(right)) toTop(e, range(c, 'RIGHT')?.[0] ?? at);
    } else {
      const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(wantLeft ? base : await this.source(s, git, c.path)), options);
      const start = range(c, wantLeft ? 'LEFT' : 'RIGHT')?.[0] ?? at;
      // Going to a chunk always puts its start near the top, so it is clear that something moved, and where to read.
      if (line === undefined) toTop(editor, start);
      else editor.revealRange(new vscode.Range(at - 1, 0, at - 1, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
    this.paint(s, git);
  }

  async jump(git: Git, file: string, line: number) {
    const doc = await vscode.workspace.openTextDocument(absolute(git, file));
    const pos = Math.min(Math.max(line, 1), doc.lineCount) - 1;
    const editor = await vscode.window.showTextDocument(doc, { viewColumn: column(), preview: true });
    editor.selection = new vscode.Selection(pos, 0, pos, 0);
    editor.revealRange(new vscode.Range(pos, 0, pos, 0), vscode.TextEditorRevealType.InCenter);
  }

  paint(s: ReviewSession | undefined, git: Git | undefined) {
    for (const e of vscode.window.visibleTextEditors) {
      const loc = s && git && s.screen === 'quest' ? this.locate(e.document.uri, s, git) : undefined;
      // A file edited after the review started no longer lines up, so painting it would mislead.
      if (!s || !loc || e.document.isDirty) {
        for (const d of this.all) e.setDecorations(d, []);
        continue;
      }
      this.paintEditor(e, s, loc);
    }
  }

  private paintEditor(e: vscode.TextEditor, s: ReviewSession, loc: Located) {
    const right = loc.side === 'RIGHT';
    const inDiffView = vscode.window.tabGroups.all.some((g) => {
      const input = g.activeTab?.input;
      return input instanceof vscode.TabInputTextDiff && (input.modified.toString() === e.document.uri.toString() || input.original.toString() === e.document.uri.toString());
    });
    const full = (n: number) => new vscode.Range(n - 1, 0, n - 1, Number.MAX_SAFE_INTEGER);
    const focus = s.chunk?.path === loc.path ? (s.detail(s.chunk.id)?.focus.filter((f) => f.side === loc.side) ?? []) : [];
    const taken = new Set(focus.map((f) => f.line));
    const changed: vscode.Range[] = [];
    const elsewhere: vscode.Range[] = [];
    const hints: vscode.DecorationOptions[] = [];
    const labels: vscode.DecorationOptions[] = [];
    const frame: { top: vscode.Range[]; bottom: vscode.Range[] } = { top: [], bottom: [] };

    for (const c of s.state.chunks) {
      if (c.path !== loc.path) continue;
      const current = c === s.chunk;
      const at = range(c, loc.side);
      if (at && current) {
        frame.top.push(full(at[0]));
        frame.bottom.push(full(at[1]));
      }
      let removed: string[] = [];
      let anchor: number | undefined;
      const flush = () => {
        if (removed.length && current && right) {
          const line = Math.min(anchor ?? 1, e.document.lineCount);
          const block = new vscode.MarkdownString(`**Removed here**\n`);
          block.appendCodeblock(removed.join('\n'), e.document.languageId);
          const first = removed.find((t) => t.trim())?.trim() ?? '';
          if (!inDiffView) taken.add(line);
          hints.push({
            range: full(line),
            hoverMessage: block,
            renderOptions: { after: { contentText: `− ${removed.length > 1 ? `${removed.length} lines: ` : ''}${first.length > 60 ? `${first.slice(0, 60)}…` : first}` } },
          });
        }
        removed = [];
      };
      for (const l of c.lines) {
        if (l.kind === '-') {
          removed.push(l.text);
          if (!right) changed.push(full(l.oldLine!));
          continue;
        }
        if (removed.length) {
          anchor = l.newLine;
          flush();
        }
        anchor = l.newLine;
        if (l.kind === '+' && right) (current ? changed : elsewhere).push(full(l.newLine!));
      }
      flush();
      const number = s.numberOf(c.id);
      const spot = labelSpot(c, loc.side, inDiffView ? 16 : 40, taken);
      if (number && spot) {
        const look = {
          contentText: current ? `Chunk ${number} of ${s.total}` : `Chunk ${number}`,
          color: color(current ? 'textLink.foreground' : 'editorCodeLens.foreground'),
          fontWeight: current ? 'bold' : 'normal',
          margin: spot.before ? '0 2em 0 0' : '0 0 0 2em',
        };
        labels.push({ range: full(spot.line), renderOptions: spot.before ? { before: look } : { after: look } });
      }
    }
    e.setDecorations(this.label, labels);
    e.setDecorations(this.top, frame.top);
    e.setDecorations(this.bottom, frame.bottom);
    // The diff editor already colours changes itself.
    e.setDecorations(this.added, right && !inDiffView ? changed : []);
    e.setDecorations(this.removed, !right && !inDiffView ? changed : []);
    e.setDecorations(this.elsewhere, inDiffView ? [] : elsewhere);
    e.setDecorations(this.removedHint, inDiffView ? [] : hints);

    for (const severity of ['look', 'warn', 'bug'] as const) {
      e.setDecorations(
        this.spots[severity],
        focus
          .filter((f) => f.severity === severity)
          .flatMap((f) =>
            Array.from({ length: f.endLine - f.line + 1 }, (_, i): vscode.DecorationOptions => ({
              range: full(f.line + i),
              hoverMessage: new vscode.MarkdownString(f.note),
              renderOptions: i === 0 ? { after: { contentText: oneLine(f.note) } } : undefined,
            })),
          ),
      );
    }
  }

  /** The selection in the editor, as a place the reviewer can comment on or ask about. */
  selection(s: ReviewSession, git: Git, e = vscode.window.activeTextEditor) {
    const loc = e && this.locate(e.document.uri, s, git);
    if (!e || !loc) return undefined;
    const sel = e.selection;
    const start = sel.start.line + 1;
    // A selection ending at column 0 does not visually include that last line.
    const end = Math.max(start, sel.end.character === 0 && !sel.isEmpty ? sel.end.line : sel.end.line + 1);
    return { ...loc, line: start, endLine: end, text: e.document.getText(sel), hit: findLine(s.state.chunks, loc.path, loc.side, end) };
  }
}

const toTop = (e: vscode.TextEditor, line: number) => {
  const at = Math.max(line - 4, 0);
  e.revealRange(new vscode.Range(at, 0, at, 0), vscode.TextEditorRevealType.AtTop);
};

/** The editors showing a document. The two halves of a diff are only known a moment after it opens. */
async function shown(uri: vscode.Uri): Promise<vscode.TextEditor[]> {
  const find = () => vscode.window.visibleTextEditors.filter((e) => e.document.uri.toString() === uri.toString());
  for (let i = 0; i < 20 && !find().length; i++) await new Promise((r) => setTimeout(r, 50));
  return find();
}

const oneLine = (note: string) => {
  const t = note.replace(/[`*_]/g, '').replace(/\s+/g, ' ');
  return `◂ ${t.length > 90 ? `${t.slice(0, 90)}…` : t}`;
};

/** Keep code on the left when the review panel itself occupies a column. */
function column(): vscode.ViewColumn {
  const active = vscode.window.tabGroups.activeTabGroup;
  const isPanel = active.activeTab?.input instanceof vscode.TabInputWebview;
  return isPanel || !active.viewColumn ? vscode.ViewColumn.One : active.viewColumn;
}
