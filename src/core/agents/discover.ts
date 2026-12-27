import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isFile, onPath } from '../find';
import type { BackendId } from '../types';

const exe = process.platform === 'win32';

export interface DiscoverHints {
  /** Explicit path from settings; wins over everything. */
  configured?: string;
  /** Install directory of the Claude Code editor extension, which bundles the CLI. */
  claudeExtension?: string;
  /** The same for the Codex extension. */
  codexExtension?: string;
}

type Program = Exclude<BackendId, 'openai'>;
const codexFolder = `${exe ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux'}-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}`;
const COMMAND: Record<Program, string> = { claude: 'claude', codex: 'codex', copilot: 'copilot', antigravity: 'agy', grok: 'grok', cursor: 'cursor-agent' };

export function discover(id: Program, h: DiscoverHints = {}): string | undefined {
  const home = os.homedir();
  if (h.configured) {
    const p = h.configured.replace(/^~(?=[\\/])/, home);
    return isFile(p) ? p : undefined;
  }
  const name = COMMAND[id];
  const bin = !exe ? name : id === 'cursor' ? `${name}.cmd` : `${name}.exe`;
  const usable = (p: string) => isFile(p) && !(id === 'cursor' && isGrok(p));
  const found = onPath(name);
  // The .cmd files npm makes need a shell, which cannot carry JSON and similar arguments safely.
  if (found && usable(found) && (id === 'copilot' || id === 'grok' || id === 'cursor' || !/\.cmd$/i.test(found))) return found;
  const { GROK_HOME, LOCALAPPDATA = '' } = process.env;
  const places: Record<Program, string[]> = {
    claude: [path.join(home, '.claude', 'local'), ...(h.claudeExtension ? [path.join(h.claudeExtension, 'resources', 'native-binary')] : [])],
    codex: [...(exe ? [path.join(LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin')] : []), ...(h.codexExtension ? [path.join(h.codexExtension, 'bin', codexFolder)] : [])],
    copilot: exe ? [path.join(LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links')] : [],
    antigravity: exe ? [path.join(LOCALAPPDATA, 'agy', 'bin')] : [],
    grok: [path.join(GROK_HOME || path.join(home, '.grok'), 'bin')],
    cursor: exe ? [path.join(LOCALAPPDATA, 'cursor-agent')] : [],
  };
  return [path.join(home, '.local', 'bin'), ...(exe ? [] : ['/opt/homebrew/bin', '/usr/local/bin']), ...places[id]].map((d) => path.join(d, bin)).find(usable);
}

/** Grok Build's installer also links `cursor-agent` to itself where nothing else has that name. */
function isGrok(p: string): boolean {
  try {
    return /^agent-host/.test(path.basename(fs.realpathSync(p)));
  } catch {
    return false;
  }
}
