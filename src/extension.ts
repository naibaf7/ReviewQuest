import * as vscode from 'vscode';
import { AGENT_LABEL, BACKENDS, fixLabel } from './core/agents/backends';
import { EFFORT_LABEL } from './core/agents/effort';
import { AgentError, fixFor, type Fix } from './core/agents/types';
import { besideOld, findLine, within } from './core/diff';
import { ACHIEVEMENTS, currentStreak, levelOf, newProfile, type Profile } from './core/game';
import { Git, GitMissing } from './core/git';
import type { Tool } from './core/install';
import { reviewMarkdown } from './core/github';
import { messageOf, ReviewSession } from './core/session';
import { ProfileStore, ReviewStore } from './core/store';
import type { BackendId, Chunk, Explain, ReviewEvent, ReviewState, Side } from './core/types';
import type { AppView, FromLauncher, FromWebview, LauncherView, Load } from './core/view';
import { InlineComments, type DraftComment } from './vscode/comments';
import { Agents, config, setConfig } from './vscode/context';
import { TwoColumns } from './vscode/columns';
import { ChunkEditor, RevisionContent, SCHEME } from './vscode/editor';
import { NeedsTool, UserError } from './vscode/errors';
import { Launcher, LAUNCHER_ID } from './vscode/launcher';
import { place } from './vscode/place';
import { Setup } from './vscode/setup';
import { checkoutPull, openReview, pickRepo, returnTo, type Opened } from './vscode/start';
import { isGrokBuild, PANEL_ID, ReviewUi, VIEW_ID } from './vscode/ui';
import { watchHead } from './vscode/watch';

let app: App | undefined;

export function activate(ctx: vscode.ExtensionContext) {
  app = new App(ctx);
  ctx.subscriptions.push(app);
  void vscode.commands.executeCommand('setContext', 'reviewquest.sidebar', !isGrokBuild);
}
export const deactivate = () => app?.end();

class App implements vscode.Disposable {
  private readonly agents: Agents;
  private readonly setup: Setup;
  private readonly profiles = new ProfileStore();
  private readonly editor = new ChunkEditor();
  private readonly content = new RevisionContent();
  private readonly columns: TwoColumns;
  private readonly comments: InlineComments;
  private readonly ui: ReviewUi;
  private readonly launcher: Launcher;
  private readonly status = vscode.window.createStatusBarItem('reviewquest', vscode.StatusBarAlignment.Left, 50);
  private readonly subs: vscode.Disposable[] = [];
  private profile: Profile = newProfile();
  private opened?: Opened;
  private session?: ReviewSession;
  private busy?: string;
  private asDiff = false;
  /** Not looked for yet counts as found, so nothing flashes up as missing at the start. */
  private found: Partial<Record<BackendId | 'git', boolean>> = {};
  private modelsLoad: Load = { state: 'ready' };
  private lastShown = '';
  private allowGrokConfig = false;
  private refreshTimer?: NodeJS.Timeout;
  private saved: LauncherView['saved'] = [];
  private heardAt = 0;
  private headWatch?: vscode.Disposable;
  private looking: Promise<void> = Promise.resolve();

  constructor(ctx: vscode.ExtensionContext) {
    this.agents = new Agents(ctx);
    this.setup = new Setup(this.agents, (tool) => this.toolChanged(tool));
    this.columns = new TwoColumns(ctx.globalState);
    this.comments = new InlineComments(this.editor);
    this.ui = new ReviewUi(ctx.extensionUri, (m) => void this.handle(m));
    this.launcher = new Launcher(ctx.extensionUri, (m) => void this.guard(() => this.launch(m)));
    this.asDiff = config().get('openAs') === 'diff';
    this.detectAgent();

    const command = (id: string, fn: (...a: any[]) => unknown) =>
      this.subs.push(vscode.commands.registerCommand(`reviewquest.${id}`, (...a) => this.guard(() => fn(...a))));
    command('start', () => this.start());
    command('checkout', () => this.checkout());
    command('pickModel', () => this.agents.pick());
    command('login', () => this.setup.login(this.agents.backend));
    command('setup', () => this.setup.pick());
    command('open', () => this.ui.show());
    command('next', () => this.move(1));
    command('previous', () => this.move(-1));
    command('clear', () => this.handle({ type: 'mark', status: 'cleared' }));
    command('flag', () => this.handle({ type: 'mark', status: 'flagged' }));
    command('toggleDiff', () => this.handle({ type: 'showDiff' }));
    command('finish', () => this.handle({ type: 'finish' }));
    command('close', () => this.putAway());
    command('comment', () => this.commentOnSelection());
    command('ask', async () => {
      await this.ui.show();
      this.ui.post({ type: 'focusChat' });
    });
    command('createDraft', (r: vscode.CommentReply) => this.comments.create(r));
    command('editDraft', (c: DraftComment) => this.comments.edit(c));
    command('saveDraft', (c: DraftComment) => this.comments.save(c));
    command('cancelDraftEdit', (c: DraftComment) => this.comments.stopEditing(c));
    command('deleteDraft', (c: DraftComment) => this.deleteDraft(c.draftId));
    command('reply', (r: vscode.CommentReply) => this.replyInline(r));
    command('resolve', (t: vscode.CommentThread) => {
      const id = this.comments.idOf(t);
      return id && this.session?.resolve(id, true);
    });

    this.status.command = 'reviewquest.open';
    this.subs.push(
      this.status, this.editor, this.comments, this.ui, this.setup,
      vscode.window.registerWebviewViewProvider(VIEW_ID, this.ui, { webviewOptions: { retainContextWhenHidden: true } }),
      vscode.window.registerWebviewViewProvider(LAUNCHER_ID, this.launcher),
      vscode.window.registerWebviewPanelSerializer(PANEL_ID, { deserializeWebviewPanel: async (panel) => (isGrokBuild ? this.ui.adopt(panel) : panel.dispose()) }),
      vscode.workspace.registerTextDocumentContentProvider(SCHEME, this.content),
      vscode.window.onDidChangeVisibleTextEditors(() => this.paint()),
      vscode.window.onDidChangeTextEditorSelection((e) => this.followSelection(e)),
      vscode.workspace.onDidChangeTextDocument((e) => vscode.window.visibleTextEditors.some((v) => v.document === e.document) && this.paint()),
      vscode.workspace.onDidSaveTextDocument(() => this.paint()),
      vscode.extensions.onDidChange(() => this.detectAgent()),
      vscode.window.onDidChangeWindowState((w) => {
        if (!w.focused) return;
        void this.look();
        void this.listSaved();
        if (Date.now() - this.heardAt > 20_000) this.listen();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('reviewquest')) return;
        if (e.affectsConfiguration('reviewquest.openAs')) this.asDiff = config().get('openAs') === 'diff';
        if (e.affectsConfiguration('reviewquest.explain')) this.session?.explainChanged();
        this.detectAgent();
      }),
    );
    void this.profiles.load().then((p) => {
      this.profile = p;
      this.refresh();
    });
    // Nobody is there to read new comments while the window is in the background.
    const timer = setInterval(() => vscode.window.state.focused && this.listen(), 90_000);
    this.subs.push({ dispose: () => clearInterval(timer) });
  }

  private async deleteDraft(id: string) {
    const s = this.session;
    const d = s?.state.drafts.find((x) => x.id === id);
    if (!s || !d) return;
    s.deleteDraft(id);
    const undo = 'Undo';
    if ((await vscode.window.showInformationMessage('Draft comment deleted.', undo)) === undo && this.session === s && !s.state.submitted) s.restoreDraft(d);
  }

  /** Pick up what others wrote on GitHub. */
  private listen() {
    this.heardAt = Date.now();
    void this.session?.refreshDiscussion();
  }
  private async replyInline(r: vscode.CommentReply) {
    const id = this.comments.idOf(r.thread);
    if (!id || !this.session) return;
    try {
      await this.session.reply(id, r.text);
    } catch (e) {
      // The editor has already emptied its reply box.
      const copy = 'Copy my reply';
      if ((await vscode.window.showErrorMessage(`Your reply was not posted: ${messageOf(e)}`, copy)) === copy) await vscode.env.clipboard.writeText(r.text);
    }
  }

  dispose() {
    clearTimeout(this.refreshTimer);
    this.headWatch?.dispose();
    for (const s of this.subs) s.dispose();
  }
  async end() {
    await Promise.all([this.close(), this.columns.want(false)]);
  }
  async close() {
    this.headWatch?.dispose();
    await this.session?.dispose();
    this.session = undefined;
  }

  /** See what is checked out, which pauses or resumes the review. One look at a time, so the latest one wins. */
  private look(): Promise<void> {
    const s = this.session;
    const git = this.opened?.git;
    if (!s || !git) return Promise.resolve();
    return (this.looking = this.looking.catch(() => {}).then(async () => {
      const at = await Promise.all([git.head(), git.branch()]).catch(() => undefined);
      if (!at || s !== this.session) return;
      const was = s.pausedOn;
      s.checkout(...at);
      if (was !== s.pausedOn) void this.listSaved();
    }));
  }
  private async listSaved() {
    const found = new Map<string, LauncherView['saved']>();
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      const git = await Git.open(f.uri.fsPath).catch(() => undefined);
      if (git && !found.has(git.commonDir)) found.set(git.commonDir, (await new ReviewStore(git.commonDir).list()).map((r) => ({ ...r, root: git.root })));
    }
    this.saved = [...found.values()].flat().sort((a, b) => b.updated.localeCompare(a.updated));
    this.refresh();
  }
  /** The open review, or an explanation of why it cannot be worked on. */
  private present(): ReviewSession | undefined {
    const s = this.session;
    if (s?.pausedOn && !s.state.submitted) throw new UserError(`This review is paused, because ${s.pausedOn} is checked out. Switch back to ${s.state.branch ?? s.state.headSha.slice(0, 7)} to continue.`);
    return s;
  }

  private get explain() {
    return config().get<Explain>('explain', 'notSimple');
  }

  private get gamified() {
    return config().get<boolean>('points.enabled', true);
  }
  private detectAgent() {
    this.found = { git: !!this.setup.find('git') };
    for (const id of BACKENDS) this.found[id] = !!this.agents.find(id);
    this.refresh();
  }
  private toolChanged(tool: Tool) {
    this.detectAgent();
    if (tool === this.agents.backend) void this.loadModels(true);
    if (tool === 'git') void this.listSaved();
  }
  private async offer(message: string, tool: Tool, action: Fix) {
    const button = fixLabel(action, tool);
    if ((await vscode.window.showErrorMessage(message, button)) !== button) return;
    return action === 'login' && tool !== 'git' ? this.setup.login(tool) : this.setup.install(tool);
  }

  private async guard(fn: () => unknown) {
    try {
      await fn();
    } catch (e) {
      if (e instanceof AgentError && e.code === 'cancelled') return;
      const fix = fixFor(e);
      const agent = this.agents.backend;
      if (fix) return void (await this.offer(fix === 'login' && agent !== 'openai' ? `${AGENT_LABEL[agent]} is not logged in.` : messageOf(e), agent, fix));
      if (e instanceof NeedsTool) return void (await this.offer(e.message, e.tool, e.action));
      if (e instanceof GitMissing) return void (await this.offer(`Git was not found ${place()}.`, 'git', 'install'));
      void vscode.window.showErrorMessage(e instanceof UserError ? e.message : `ReviewQuest: ${messageOf(e)}`);
    }
  }

  // ---- starting ----

  private async checkout() {
    const git = await pickRepo();
    if (git && (await checkoutPull(git))) await this.start(git);
  }

  /** Continue a review from the list, on its own branch. */
  private async resume(root: string, key: string) {
    if (this.busy) return;
    const git = await Git.open(root);
    if (this.opened?.git.commonDir === git.commonDir && this.session?.state.key === key) return this.comeBack();
    const saved = await new ReviewStore(git.commonDir).load(key);
    if (saved) return this.start(git, saved);
    await this.listSaved();
    throw new UserError('This review is no longer there.');
  }
  private async forget(root: string, key: string) {
    const r = this.saved.find((x) => x.root === root && x.key === key);
    if (!r) return;
    const remove = 'Delete review';
    const answer = await vscode.window.showWarningMessage(`Delete the paused review "${r.title}"?`, { modal: true, detail: 'Its progress, draft comments and chats are deleted for good. Your code and anything on GitHub stay as they are.' }, remove);
    if (answer !== remove) return;
    await new ReviewStore((await Git.open(root)).commonDir).remove(key);
    await this.listSaved();
  }
  /** Back to the branch of the open review. It resumes by itself once that is checked out. */
  private async comeBack() {
    const s = this.session;
    const o = this.opened;
    if (!s || !o || this.busy) return;
    this.setBusy(`Switching to ${s.state.branch ?? s.state.headSha.slice(0, 7)}`);
    try {
      if (!(await returnTo(o.git, s.state))) return;
      await this.look();
    } finally {
      this.setBusy(undefined);
    }
    await this.ui.show();
    if (s.state.submitted || s.outdated) await this.update();
  }
  /** Close the open review. Unfinished ones stay in the list of paused reviews. */
  private async putAway() {
    if (!this.session || this.busy) return;
    if (this.session.posting) throw new UserError('The review is still being posted.');
    await this.close();
    this.opened = undefined;
    void vscode.commands.executeCommand('setContext', 'reviewquest.active', false);
    await this.listSaved();
  }
  /** Bring the open review up to its branch's current commit. */
  private update() {
    const o = this.opened;
    const s = this.session?.state;
    // A review of one commit has nothing to update to, so that starts with the choice of what to review.
    return this.start(o?.git, s?.key.startsWith('commit-') ? undefined : s);
  }

  private async start(git?: Git, saved?: ReviewState) {
    if (this.busy) return;
    if (this.session?.posting) throw new UserError('The current review is still being posted.');
    git ??= await pickRepo();
    if (!git) return;
    await this.ui.show();
    this.setBusy('Opening the review');
    try {
      if (saved && !(await returnTo(git, saved))) return;
      await this.opened?.store.flush(); // it may be the same review
      const opened = await openReview(git, this.agents.backend, (m) => this.setBusy(m), saved);
      if (!opened) return;
      await this.close();
      this.attach(opened);
    } finally {
      this.setBusy(undefined);
      void this.look();
      void this.listSaved();
    }
    await this.confirmGrokConfig();
    void this.session?.plan();
  }

  /** Files in this change that could start programs, if the repository is one the user told Grok Build to trust. */
  private grokConfig() {
    if (this.agents.backend !== 'grok' || this.allowGrokConfig) return [];
    return [...new Set(this.session?.state.chunks.map((c) => c.path).filter((p) => /(^|\/)(\.grok\/|\.mcp\.json$)/.test(p)))];
  }
  private async confirmGrokConfig() {
    const files = this.grokConfig();
    if (!files.length) return;
    const allow = 'Run Grok Build anyway';
    const answer = await vscode.window.showWarningMessage('This change edits Grok Build\'s own configuration.', { modal: true, detail: `If you marked this repository as trusted in Grok Build, it runs hooks and servers from these files as soon as it starts. Read them first:\n\n${files.slice(0, 8).join('\n')}` }, allow);
    this.allowGrokConfig = answer === allow;
  }

  private attach(o: Opened) {
    this.opened = o;
    this.content.git = o.git;
    const session: ReviewSession = new ReviewSession(o.state, {
      root: o.git.root,
      store: o.store,
      profiles: this.profiles,
      onContextWindow: (tokens) => this.agents.learnContextWindow(tokens, session.state.backend, this.agents.model(session.state.backend)),
      agent: () => {
        if (this.grokConfig().length) throw new AgentError('Grok Build was not started, because this change edits its own configuration. Read those files first, then try again.', 'failed');
        return this.agents.create();
      },
      github: o.github,
      look: () => this.look(),
      budget: config().get<number>('diffBudget', 400_000),
      gamified: () => this.gamified,
      explain: () => this.explain,
      onChange: () => session === this.session && this.refresh(),
      onDelta: (questId, text) => this.ui.post({ type: 'delta', questId, text }),
      onReward: (reward) => {
        void this.profiles.load().then((p) => {
          this.profile = p;
          this.ui.post({ type: 'reward', reward });
          this.refresh();
        });
      },
    });
    session.me = o.me;
    this.session = session;
    this.heardAt = Date.now();
    this.lastShown = '';
    this.allowGrokConfig = false;
    this.headWatch = watchHead(o.git, () => void this.look());
    void vscode.commands.executeCommand('setContext', 'reviewquest.active', true);
  }

  private setBusy(m: string | undefined) {
    this.busy = m;
    this.refresh();
  }

  // ---- drawing ----

  private refresh() {
    // Many small changes arrive together; one redraw covers them.
    this.refreshTimer ??= setTimeout(() => {
      this.refreshTimer = undefined;
      this.ui.post({ type: 'view', view: this.view() });
      this.launcher.update(this.launcherView());
      this.updateStatus();
      this.paint();
      void this.columns.want(this.asDiff && !!this.session && !this.session.pausedOn && config().get('alwaysTwoColumns', false));
      void this.guard(() => this.followChunk());
    }, 16);
  }

  /** Bring the current chunk up in the editor whenever the reviewer moves to another one. */
  private async followChunk() {
    const s = this.session;
    const c = s?.chunk;
    if (!s || !c || !this.opened || s.pausedOn || s.screen !== 'quest') {
      this.lastShown = '';
      return;
    }
    const key = `${c.id}:${this.asDiff}`;
    if (key === this.lastShown) return;
    this.lastShown = key;
    await this.columns.renew();
    await this.editor.open(s, this.opened.git, c, this.asDiff);
  }

  private paint() {
    const s = this.session?.pausedOn ? undefined : this.session;
    this.editor.paint(s, this.opened?.git);
    this.comments.sync(s, this.opened?.git);
  }

  private updateStatus() {
    const r = this.session?.view();
    if (!r) {
      this.status.text = '$(checklist) ReviewQuest';
      this.status.tooltip = 'Start a review';
      this.status.command = 'reviewquest.start';
    } else {
      const pct = r.progress.total ? Math.round((100 * r.progress.done) / r.progress.total) : 100;
      const paused = r.paused && !r.submitted;
      this.status.text = `$(${paused ? 'debug-pause' : 'checklist'}) ${r.prNumber ? `#${r.prNumber} ` : ''}${pct}%`;
      this.status.tooltip = `${r.title}: ${r.progress.done} of ${r.progress.total} chunks reviewed${paused ? '. Paused, because another branch is checked out.' : ''}`;
      this.status.command = 'reviewquest.open';
    }
    this.status.show();
  }

  private view(): AppView {
    const p = this.profile;
    const id = this.agents.backend;
    return {
      gamified: this.gamified,
      asDiff: this.asDiff,
      agent: { id, label: AGENT_LABEL[id], model: this.agents.model() || 'default', effort: this.agents.effort(), available: this.found[id] !== false },
      player: this.gamified
        ? {
            ...levelOf(p.points),
            points: p.points,
            streak: currentStreak(p),
            achievements: ACHIEVEMENTS.map((a) => ({ id: a.id, name: a.name, how: a.how, unlocked: !!p.achievements[a.id] })),
          }
        : undefined,
      review: this.session?.view(),
      busy: this.busy,
    };
  }

  private launcherView(): LauncherView {
    const id = this.agents.backend;
    const r = this.session?.view();
    return {
      agent: id,
      agents: BACKENDS.map((a) => ({ id: a, label: AGENT_LABEL[a], found: this.found[a] !== false })),
      model: this.agents.model(),
      models: this.agents.known(),
      modelsLoad: this.modelsLoad,
      contextWindow: this.agents.contextWindow(),
      effort: this.agents.effort(),
      efforts: this.agents.efforts().map((e) => ({ id: e, label: EFFORT_LABEL[e] })),
      openAs: config().get<string>('openAs', 'editor'),
      explain: this.explain,
      twoColumns: config().get<boolean>('alwaysTwoColumns', false),
      points: this.gamified,
      gitMissing: this.found.git === false,
      busy: !!this.busy,
      review: r && { title: `${r.prNumber ? `#${r.prNumber} ` : ''}${r.title}`, done: r.progress.done, total: r.progress.total, finished: !!r.submitted, pausedOn: r.paused?.on, branch: r.paused?.branch ?? r.paused?.commit ?? '' },
      saved: this.saved.filter((x) => !(x.key === this.session?.state.key && x.root === this.opened?.git.root)),
    };
  }

  // ---- acting ----

  private async loadModels(refresh = false) {
    const id = this.agents.backend;
    const done = (load: Load) => {
      if (id !== this.agents.backend) return; // switched meanwhile
      this.modelsLoad = load;
      this.refresh();
    };
    done({ state: 'loading' });
    try {
      await this.agents.models(id, refresh);
      done({ state: 'ready' });
    } catch (e) {
      done({ state: 'error', message: messageOf(e), fix: fixFor(e) });
    }
  }

  private async launch(m: FromLauncher): Promise<unknown> {
    if (m.type === 'ready') return Promise.all([this.loadModels(), this.listSaved()]);
    if (m.type === 'resume') return this.resume(m.root, m.key);
    if (m.type === 'forget') return this.forget(m.root, m.key);
    if (m.type === 'set') {
      if (m.key === 'model') return this.agents.setModel(String(m.value));
      await setConfig(m.key === 'effort' ? `${this.agents.backend}.effort` : m.key, m.value);
      return m.key === 'agent' ? this.loadModels() : undefined;
    }
    switch (m.command) {
      case 'start': return this.start();
      case 'checkout': return this.checkout();
      case 'comeBack': return this.comeBack();
      case 'close': return this.putAway();
      case 'open': return this.ui.show();
      case 'finish':
        await this.ui.show();
        return this.present()?.show('finish');
      case 'typeModel': {
        const name = await this.agents.typeModel();
        if (name !== undefined) await this.agents.setModel(name);
        return this.refresh(); // puts the dropdown back when nothing was entered
      }
      case 'reloadModels':
        this.detectAgent();
        return this.loadModels(true);
      case 'login': return this.setup.login(this.agents.backend);
      case 'install': return this.setup.install(this.agents.backend);
      case 'installGit': return this.setup.install('git');
      case 'setup': return this.setup.pick();
      case 'settings': return vscode.commands.executeCommand('workbench.action.openSettings', '@ext:Smartapes.reviewquest');
      case 'shortcuts': return vscode.commands.executeCommand('workbench.action.openGlobalKeybindings', '@ext:Smartapes.reviewquest');
    }
  }

  private move(delta: 1 | -1) {
    this.present()?.step(delta);
  }

  private async commentOnSelection() {
    const s = this.present();
    if (!s || !this.opened) return;
    const sel = this.editor.selection(s, this.opened.git);
    if (!sel) throw new UserError('Place the cursor on a line of a file in this review first. The file also has to match the reviewed commit.');
    if (!sel.hit) throw new UserError('GitHub only accepts comments on lines that are part of the diff.');
    if (s.state.plan) s.goto(sel.hit.chunk.id);
    await this.ui.show();
    this.ui.post({ type: 'compose', path: sel.path, side: sel.side, line: sel.endLine, startLine: sel.line < sel.endLine ? sel.line : undefined, chunkId: sel.hit.chunk.id });
  }

  /** Selecting lines of the current chunk moves the panel's comment box there. */
  private followSelection(e: vscode.TextEditorSelectionChangeEvent) {
    // Opening a chunk also sets the cursor; only the reviewer's own selections count.
    if (e.kind !== vscode.TextEditorSelectionChangeKind.Mouse && e.kind !== vscode.TextEditorSelectionChangeKind.Keyboard) return;
    const s = this.session;
    const c = s?.chunk;
    if (!s || !c || !this.opened || s.pausedOn || s.screen !== 'quest') return;
    const sel = this.editor.selection(s, this.opened.git, e.textEditor);
    const lines = sel?.path === c.path ? within(c, sel.side, sel.line, sel.endLine) : undefined;
    if (!sel || !lines) return;
    this.ui.post({ type: 'compose', path: c.path, side: sel.side, line: lines[1], startLine: lines[0] < lines[1] ? lines[0] : undefined, chunkId: c.id, quiet: true });
  }

  /** Open the place a comment is about. Removed lines are shown where they used to be. */
  private showLine(s: ReviewSession, git: Git, c: Chunk, side: Side, line: number) {
    const at = side === 'LEFT' && c.status !== 'deleted' ? besideOld(s.state.chunks, c.path, line) : undefined;
    return this.editor.open(s, git, c, this.asDiff, at ?? line, at === undefined ? side : 'RIGHT');
  }

  private handle(m: FromWebview) {
    return this.guard(() => this.dispatch(m));
  }

  private async dispatch(m: FromWebview): Promise<unknown> {
    switch (m.type) {
      case 'ready': return this.refresh();
      case 'start': return this.start();
      case 'checkout': return this.checkout();
      case 'pickModel': return this.agents.pick();
      case 'login': return this.setup.login(this.agents.backend);
      case 'install': return this.setup.install(this.agents.backend);
      case 'openUrl': return /^https?:\/\//i.test(m.url) ? vscode.env.openExternal(vscode.Uri.parse(m.url)) : undefined;
    }
    if (m.type === 'comeBack') return this.comeBack();
    if (m.type === 'close') return this.putAway();
    // What is being typed may still arrive just after pausing, and must not be lost.
    if (m.type === 'body') return this.session?.setBody(m.text);
    const s = this.present();
    const o = this.opened;
    if (!s || !o) return;
    if (['retry', 'ask', 'aiDraft', 'writeSummary'].includes(m.type)) await this.confirmGrokConfig();
    switch (m.type) {
      case 'map': return s.show('map');
      case 'finish': return s.show('finish');
      case 'next': return this.move(1);
      case 'prev': return this.move(-1);
      case 'retry': return s.retry();
      case 'openPr': return s.state.pr && vscode.env.openExternal(vscode.Uri.parse(s.state.pr.url));
      case 'openQuest': return s.openQuest(m.id);
      case 'goto': return s.goto(m.id);
      case 'mark': return s.mark(m.status);
      case 'clearNoise': return s.clearNoise();
      case 'inspect': {
        const c = s.chunk;
        const f = c && s.detail(c.id)?.focus[m.index];
        if (!c || !f) return;
        await this.editor.open(s, o.git, c, this.asDiff && f.side === 'RIGHT', f.line, f.side);
        return s.inspect(m.index);
      }
      case 'jump': return this.jump(o.git, m.path, m.line);
      case 'refreshDiscussion': return this.listen();
      case 'reply':
        return s.reply(m.id, m.body).catch((e) => {
          throw new UserError(`Not posted to GitHub: ${messageOf(e)}`);
        });
      case 'resolve':
        return s.resolve(m.id, m.resolved).catch((e) => {
          throw new UserError(`Not changed on GitHub: ${messageOf(e)}`);
        });
      case 'draftFindings': return s.draftFindings();
      case 'showThread': {
        const t = s.state.threads.find((x) => x.id === m.id);
        if (!t) return;
        const hit = t.line === undefined ? undefined : findLine(s.state.chunks, t.path, t.side, t.line);
        if (!hit) return this.jump(o.git, t.path, t.line ?? 1);
        s.goto(hit.chunk.id);
        this.lastShown = `${hit.chunk.id}:${this.asDiff}`; // go to the comment instead of the chunk's start
        return this.showLine(s, o.git, hit.chunk, t.side, t.line!);
      }
      case 'showLine': {
        const hit = findLine(s.state.chunks, m.path, m.side, m.line);
        return hit ? this.showLine(s, o.git, hit.chunk, m.side, m.line) : this.jump(o.git, m.path, m.line);
      }
      case 'showDiff':
        this.asDiff = !this.asDiff;
        return this.refresh();
      case 'ask': {
        const sel = this.editor.selection(s, o.git);
        return s.ask(m.text, sel?.text.trim() ? sel : undefined);
      }
      case 'cancelChat': return s.cancelChat();
      case 'quiz': return s.answerQuiz(m.choice);
      case 'addDraft': {
        const problem = await s.addDraft(m);
        if (problem) throw new UserError(problem);
        return;
      }
      case 'editDraft': return s.editDraft(m.id, m.body);
      case 'deleteDraft': return this.deleteDraft(m.id);
      case 'aiDraft': {
        const d = await s.aiDraft(m.hint);
        if (d && s.chunk) this.ui.post({ type: 'compose', ...d, chunkId: s.chunk.id });
        return;
      }
      case 'writeSummary': return s.writeSummary();
      case 'conclude':
        if (!s.state.pr && !s.state.submitted) await s.complete('COMMENT');
        return;
      case 'copyMarkdown':
        await vscode.env.clipboard.writeText(reviewMarkdown(s.state.title, s.view().finish.body, s.state.drafts));
        return vscode.window.showInformationMessage('Review copied as Markdown.');
      case 'submit': return this.submit(s, m.event, m.body);
      case 'newRound': return this.update();
    }
  }

  private async jump(git: Git, file: string, line: number) {
    // Paths in chat come from the model and may be shortened, so fall back to a search by suffix.
    try {
      return await this.editor.jump(git, file, line);
    } catch {
      const base = file.split('/').pop()!.replace(/[[\]{}*?]/g, '?');
      const hits = await vscode.workspace.findFiles(new vscode.RelativePattern(git.root, `**/${base}`), '**/node_modules/**', 20);
      const hit = hits.find((u) => u.path.endsWith(`/${file}`)) ?? hits[0];
      if (!hit) throw new UserError(`${file} was not found in this repository.`);
      return this.editor.jump(git, vscode.workspace.asRelativePath(hit, false), line);
    }
  }

  private async submit(s: ReviewSession, event: ReviewEvent, body: string) {
    const { pr, drafts } = s.state;
    if (!pr) return;
    if (event !== 'APPROVE' && !body.trim() && !drafts.length) throw new UserError('Write a summary or at least one comment first.');
    if (event === 'REQUEST_CHANGES' && !body.trim()) throw new UserError('GitHub needs a summary when you request changes.');
    const verb = { APPROVE: 'Approve', REQUEST_CHANGES: 'Request changes on', COMMENT: 'Comment on' }[event];
    const comments = drafts.length ? ` with ${drafts.length} inline comment${drafts.length > 1 ? 's' : ''}` : '';
    const post = 'Post review';
    const ok = await vscode.window.showInformationMessage(`${verb} PR #${pr.number}${comments}?`, { modal: true, detail: 'This posts to GitHub under your account.' }, post);
    if (ok !== post) return;
    await s.submit(event, body);
    this.listen(); // brings the comments back as threads
    await this.listSaved();
  }
}
