import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BackendId } from '../types';

const exe = process.platform === 'win32';

function isFile(p: string) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function onPath(name: string): string | undefined {
  const names = exe ? [`${name}.exe`, `${name}.cmd`] : [name];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter))
    for (const n of names) if (dir && isFile(path.join(dir, n))) return path.join(dir, n);
  return undefined;
}

export interface DiscoverHints {
  /** Explicit path from settings; wins over everything. */
  configured?: string;
  /** Install directory of the Claude Code editor extension, which bundles the CLI. */
  claudeExtension?: string;
}

export function discover(id: BackendId, h: DiscoverHints = {}): string | undefined {
  const home = os.homedir();
  if (h.configured) {
    const p = h.configured.replace(/^~(?=[\\/])/, home);
    return isFile(p) ? p : undefined;
  }
  if (id === 'claude') {
    const bin = exe ? 'claude.exe' : 'claude';
    const found = onPath('claude');
    // npm's claude.cmd needs a shell, which cannot carry the JSON schema argument safely.
    if (found && !/\.cmd$/i.test(found)) return found;
    return [
      path.join(home, '.local', 'bin', bin),
      path.join(home, '.claude', 'local', bin),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      ...(h.claudeExtension ? [path.join(h.claudeExtension, 'resources', 'native-binary', bin)] : []),
    ].find(isFile);
  }
  const bin = exe ? 'grok.exe' : 'grok';
  return onPath('grok') ?? [path.join(process.env.GROK_HOME || path.join(home, '.grok'), 'bin', bin), path.join(home, '.local', 'bin', bin)].find(isFile);
}

/** Whether the CLI from before Cursor became Grok Build is around, which can update itself to the new one. */
export const hasCursorCli = () => !!onPath('cursor-agent') || isFile(path.join(os.homedir(), '.local', 'bin', 'cursor-agent'));
