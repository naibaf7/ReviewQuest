import * as vscode from 'vscode';

/** Where this extension runs, which is not where the window is when working remotely. */
export function place(): string {
  const remote = vscode.env.remoteName;
  if (!remote) return 'on this computer';
  if (remote === 'wsl') return 'in WSL';
  if (/container/.test(remote)) return 'in this container';
  if (/^ssh/.test(remote)) return 'on this SSH host';
  return 'in this remote environment';
}
