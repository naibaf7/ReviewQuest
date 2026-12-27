import * as fs from 'node:fs';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import type { Git } from '../core/git';

/**
 * Calls back shortly after HEAD may have moved. Best effort, since file events are not reliable on every file
 * system: the caller also looks for itself before anything that depends on it.
 */
export function watchHead(git: Git, onMove: () => void): vscode.Disposable {
  let timer: NodeJS.Timeout | undefined;
  const watchers: fs.FSWatcher[] = [];
  // HEAD itself changes when switching; the log next to it also grows with every commit, reset and pull.
  for (const dir of [git.gitDir, path.join(git.gitDir, 'logs')]) {
    try {
      const w = fs.watch(dir, { persistent: false }, (_, name) => {
        if (name && name !== 'HEAD') return;
        clearTimeout(timer);
        timer = setTimeout(onMove, 150);
      });
      w.on('error', () => w.close());
      watchers.push(w);
    } catch {
      // No such folder, or no watching here.
    }
  }
  return {
    dispose() {
      clearTimeout(timer);
      for (const w of watchers) w.close();
    },
  };
}
