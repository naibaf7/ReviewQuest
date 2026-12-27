import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Some CLIs start hooks and MCP servers from the folder they run in, which code under review must not get to do.
 * They run in this empty folder instead, and are only given leave to read the repository.
 */
export async function emptyFolder(): Promise<string> {
  const dir = path.join(os.homedir(), '.reviewquest', 'empty');
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export const fromOutside = (root: string, prompt: string, limits = '') =>
  `The repository is checked out at ${root}, which is not your working directory. Give your tools full paths inside it, and look at nothing outside it.${limits} In your answer, write paths relative to the repository.\n\n${prompt}`;

/** Hand a CLI files it takes by name, and clean up afterwards. */
export async function withTemp<T>(work: (write: (name: string, body: string) => Promise<string>, dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reviewquest-'));
  try {
    return await work(async (name, body) => {
      const file = path.join(dir, name);
      await fs.writeFile(file, body, { mode: 0o600 });
      return file;
    }, dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
