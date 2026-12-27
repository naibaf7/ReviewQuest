import * as fs from 'node:fs';
import * as path from 'node:path';

const windows = process.platform === 'win32';

export function isFile(p: string) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function onPath(name: string): string | undefined {
  const names = windows ? [`${name}.exe`, `${name}.cmd`] : [name];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter))
    for (const n of names) if (dir && isFile(path.join(dir, n))) return path.join(dir, n);
  return undefined;
}

/** Where installers put things that a running editor's PATH does not know about yet. */
function usualPlaces(name: string): string[] {
  if (!windows) return ['/opt/homebrew/bin', '/usr/local/bin'].map((d) => path.join(d, name));
  const { ProgramFiles = 'C:\\Program Files', LOCALAPPDATA = '' } = process.env;
  return name === 'git'
    ? [path.join(ProgramFiles, 'Git', 'cmd', 'git.exe'), path.join(LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe')]
    : name === 'gh'
      ? [path.join(ProgramFiles, 'GitHub CLI', 'gh.exe')]
      : [];
}

const known = new Map<string, string>();
/** Find a program such as git or gh. Only hits are remembered, so one installed later is found too. */
export function findProgram(name: string): string | undefined {
  const before = known.get(name);
  if (before) return before;
  const found = onPath(name) ?? usualPlaces(name).find(isFile);
  if (found) known.set(name, found);
  return found;
}
