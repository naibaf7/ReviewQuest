import * as vscode from 'vscode';
import type { FromWebview, ToWebview } from '../core/view';
import { mediaRoot, mountPage } from './page';

export const VIEW_ID = 'reviewquest.review';
export const PANEL_ID = 'reviewquest.panel';
/**
 * Grok Build, the editor that used to be Cursor and still calls itself that in places. It keeps the right side bar
 * for its own agent, so there the review docks as a panel on the right.
 */
export const isGrokBuild = /^(cursor|grok)/i.test(vscode.env.uriScheme) || /cursor|grok/i.test(vscode.env.appName);

/** One UI, two homes: the secondary side bar in VS Code, an editor panel in Grok Build. */
export class ReviewUi implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private panel?: vscode.WebviewPanel;
  private ready = false;
  private queue: ToWebview[] = [];

  constructor(
    private readonly extension: vscode.Uri,
    private readonly onMessage: (m: FromWebview) => void,
  ) {}

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    this.ready = false;
    this.mount(view.webview);
    view.onDidDispose(() => {
      this.view = undefined;
      this.ready = false;
    });
  }

  async show() {
    if (!isGrokBuild) return void (await vscode.commands.executeCommand(`${VIEW_ID}.focus`));
    if (this.panel) return this.panel.reveal(undefined, true);
    const single = vscode.window.tabGroups.all.length === 1;
    const panel = vscode.window.createWebviewPanel(PANEL_ID, 'ReviewQuest', { viewColumn: vscode.ViewColumn.Beside }, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [this.media] });
    this.adopt(panel);
    // Locking the group makes files opened from the review land next to it, not on top of it.
    await vscode.commands.executeCommand('workbench.action.lockEditorGroup');
    if (single) await vscode.commands.executeCommand('vscode.setEditorLayout', { orientation: 0, groups: [{ size: 0.64 }, { size: 0.36 }] });
  }

  /** Take over a panel: a new one, or one the editor restored after a window reload. */
  adopt(panel: vscode.WebviewPanel) {
    this.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(this.media, 'icon.svg');
    this.ready = false;
    this.mount(panel.webview);
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.ready = false;
    });
  }

  post(m: ToWebview) {
    const target = (this.panel ?? this.view)?.webview;
    if (target && this.ready) void target.postMessage(m);
    // A full view is sent as soon as the page is ready, so only one-off instructions need to wait.
    else if (m.type === 'compose' || m.type === 'focusChat') this.queue.push(m);
  }

  dispose() {
    this.panel?.dispose();
  }

  private get media() {
    return mediaRoot(this.extension);
  }

  private mount(web: vscode.Webview) {
    web.onDidReceiveMessage((m: FromWebview) => {
      if (m.type === 'ready') this.ready = true;
      this.onMessage(m);
      if (m.type === 'ready') for (const q of this.queue.splice(0)) void web.postMessage(q);
    });
    mountPage(web, this.extension, 'webview');
  }
}
