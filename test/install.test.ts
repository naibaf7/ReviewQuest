import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { AgentError, fixFor } from '../src/core/agents/types';
import { findProgram } from '../src/core/find';
import { installCommand, loginArgs, loginEnv, type System, type Tool } from '../src/core/install';
import { tmp } from './helpers';

const sys = (platform: NodeJS.Platform, programs: string, root = false): System => ({ platform, root, has: (p) => programs.split(' ').includes(p) });
const TOOLS: Tool[] = ['git', 'gh', 'claude', 'codex', 'copilot', 'antigravity', 'grok', 'cursor'];

test('install: a root container without curl gets it first, and no sudo', () => {
  const s = sys('linux', 'bash apt-get', true);
  assert.equal(installCommand('grok', s), 'apt-get update && apt-get install -y curl && curl -fsSL https://x.ai/cli/unified/install.sh | bash');
  assert.equal(installCommand('git', s), 'apt-get update && apt-get install -y git');
  assert.ok(!TOOLS.some((t) => /sudo/.test(installCommand(t, s)!)));
});

test('install: agents never need root when the basics are there', () => {
  const s = sys('linux', 'bash curl');
  assert.equal(installCommand('claude', s), 'curl -fsSL https://claude.ai/install.sh | bash');
  assert.equal(installCommand('claude', sys('linux', 'bash wget')), 'wget -qO- https://claude.ai/install.sh | bash');
  assert.equal(installCommand('git', s), undefined, 'no package manager and no sudo');
  assert.equal(installCommand('git', sys('linux', 'bash apt-get')), undefined, 'no way to become root');
});

test('install: follows the system', () => {
  assert.equal(installCommand('git', sys('linux', 'sudo dnf')), 'sudo dnf install -y git');
  assert.equal(installCommand('gh', sys('linux', 'sudo pacman')), 'sudo pacman -S --needed github-cli');
  assert.equal(installCommand('gh', sys('darwin', 'brew')), 'brew install gh');
  assert.equal(installCommand('git', sys('darwin', '')), 'xcode-select --install');
  assert.equal(installCommand('claude', sys('win32', '')), 'irm https://claude.ai/install.ps1 | iex');
  assert.equal(installCommand('grok', sys('linux', 'bash curl apk', true)), undefined, 'not available for Alpine');
  assert.equal(installCommand('antigravity', sys('linux', 'bash curl apk', true)), undefined, 'not available for Alpine');
  assert.equal(installCommand('copilot', sys('linux', 'bash curl apk', true)), undefined, 'the script installs a build that does not run on Alpine');
  assert.equal(installCommand('cursor', sys('linux', 'bash curl')), 'curl -fsSL https://cursor.com/install | bash');
  assert.equal(installCommand('cursor', sys('win32', '')), "irm 'https://cursor.com/install?win32=true' | iex");
  assert.equal(installCommand('cursor', sys('linux', 'bash curl apk', true)), undefined, 'not available for Alpine');
  assert.equal(installCommand('codex', sys('linux', 'bash curl')), 'curl -fsSL https://chatgpt.com/codex/install.sh | bash');
  assert.equal(installCommand('copilot', sys('darwin', 'bash curl')), 'curl -fsSL https://gh.io/copilot-install | bash');
  assert.equal(installCommand('copilot', sys('win32', '')), 'winget install --id GitHub.Copilot --source winget');
  assert.equal(installCommand('openai', sys('linux', 'bash curl')), undefined, 'a server, not a program');
});

test('install: every command is valid shell', { skip: process.platform === 'win32' }, () => {
  for (const manager of ['apt-get', 'dnf', 'dnf dnf5', 'yum', 'apk', 'pacman', 'zypper'])
    for (const programs of ['', 'curl bash', 'wget bash sudo', 'sudo'])
      for (const root of [true, false])
        for (const tool of TOOLS) {
          const command = installCommand(tool, sys('linux', `${manager} ${programs}`, root));
          if (!command) continue;
          assert.ok(!/undefined|\n/.test(command), command); // a line break would start it without asking
          execFileSync('sh', ['-n', '-c', command]);
        }
});

test('login without a browser uses a code', () => {
  assert.deepEqual(loginArgs('grok', true), ['login', '--device-auth']);
  assert.deepEqual(loginArgs('claude', true), ['auth', 'login']);
  assert.deepEqual(loginArgs('codex', true), ['login', '--device-auth']);
  assert.deepEqual(loginArgs('antigravity', true), ['login', '--no-browser']);
  assert.deepEqual([loginArgs('cursor', true), loginEnv('cursor', true), loginEnv('cursor', false)], [['login'], { NO_OPEN_BROWSER: '1' }, {}]);
});

test('errors say what would fix them', () => {
  assert.equal(fixFor(new AgentError('', 'not-found')), 'install');
  assert.equal(fixFor(new AgentError('', 'auth')), 'login');
  assert.equal(fixFor(new AgentError('', 'failed')), undefined);
  assert.equal(fixFor(new Error('')), undefined);
});

test('a program installed later is found', { skip: process.platform === 'win32' }, () => {
  const dir = tmp();
  const before = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${before}`;
  try {
    assert.equal(findProgram('rq-later'), undefined);
    fs.writeFileSync(path.join(dir, 'rq-later'), '', { mode: 0o755 });
    assert.equal(findProgram('rq-later'), path.join(dir, 'rq-later'));
  } finally {
    process.env.PATH = before;
  }
});
