import * as vscode from 'vscode';
import type { FromLauncher, LauncherView } from '../core/view';
import { mountPage } from './page';

export const LAUNCHER_ID = 'reviewquest.launcher';

/** The panel behind the activity bar icon: buttons to start things, and the settings people change most. */
export class Launcher implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;

  constructor(
    private readonly extension: vscode.Uri,
    private readonly onMessage: (m: FromLauncher) => void,
  ) {}

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    view.webview.onDidReceiveMessage(this.onMessage);
    view.onDidDispose(() => (this.view = undefined));
    mountPage(view.webview, this.extension, 'launcher');
  }

  /** Dropped while the page is loading; it asks for the current state once it is ready. */
  update(view: LauncherView) {
    void this.view?.webview.postMessage(view);
  }
}
