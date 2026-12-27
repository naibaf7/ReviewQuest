import * as vscode from 'vscode';

const SETTING = 'diffEditor.useInlineViewWhenSpaceIsLimited';
const HELD = 'heldInlineDiff';

/**
 * Keeps diffs in two columns in narrow editors, for as long as a review needs it.
 * VS Code only offers a setting for this. It goes into the user settings, because workspace settings
 * are a file in the repository under review.
 */
export class TwoColumns {
  private work: Promise<void> = Promise.resolve();
  private wanted?: boolean;

  constructor(private readonly memory: vscode.Memento) {}

  /** Safe to call often. The first call also undoes what a closed window left behind. */
  want(on: boolean): Promise<void> {
    if (on === this.wanted) return this.work;
    this.wanted = on;
    return (this.work = this.work.then(() => (on ? this.hold() : this.release())).catch(() => {}));
  }
  /** Before a diff opens: another window may have put the setting back. */
  renew(): Promise<void> {
    return this.wanted ? (this.work = this.work.then(() => this.hold()).catch(() => {})) : this.work;
  }

  private get user() {
    return vscode.workspace.getConfiguration().inspect<boolean>(SETTING)?.globalValue;
  }
  private async hold() {
    if (this.user === false) return; // already so, by choice or from another window
    await this.memory.update(HELD, { was: this.user ?? null });
    await vscode.workspace.getConfiguration().update(SETTING, false, vscode.ConfigurationTarget.Global);
  }
  private async release() {
    const held = this.memory.get<{ was: boolean | null }>(HELD);
    if (!held) return;
    // Someone who changed it in the meantime meant it.
    if (this.user === false) await vscode.workspace.getConfiguration().update(SETTING, held.was ?? undefined, vscode.ConfigurationTarget.Global);
    await this.memory.update(HELD, undefined);
  }
}
