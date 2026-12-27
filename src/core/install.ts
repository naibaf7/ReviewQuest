import type { BackendId } from './types';

export type Tool = 'git' | 'gh' | BackendId;

/** What the choice of command depends on. */
export interface System {
  platform: NodeJS.Platform;
  root: boolean;
  has(program: string): boolean;
}

export const INSTALL_PAGE: Record<Tool, string> = {
  git: 'https://git-scm.com/install',
  gh: 'https://github.com/cli/cli#installation',
  claude: 'https://code.claude.com/docs/en/setup',
  codex: 'https://developers.openai.com/codex/cli',
  copilot: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli',
  antigravity: 'https://antigravity.google/docs/cli/install/',
  grok: 'https://docs.grok.com/build/overview',
  cursor: 'https://cursor.com/docs/cli/installation',
  openai: 'https://github.com/naibaf7/ReviewQuest#openai-compatible-endpoints',
};
/** Install scripts, without the ending that says which shell they are for. */
const SCRIPT = {
  claude: 'https://claude.ai/install',
  codex: 'https://chatgpt.com/codex/install',
  antigravity: 'https://antigravity.google/cli/install',
  grok: 'https://x.ai/cli/unified/install',
};
/** Copilot has a build for Alpine, but its install script fetches the one that does not run there. */
const NO_ALPINE: Tool[] = ['grok', 'antigravity', 'copilot', 'cursor'];
const GH = 'https://cli.github.com/packages';

/** The command its makers document for this system. Undefined when there is none that would work here. */
export function installCommand(tool: Tool, s: System): string | undefined {
  if (tool === 'openai') return undefined; // a server, not a program
  if (s.platform === 'win32') {
    if (tool === 'git') return 'winget install --id Git.Git -e --source winget';
    if (tool === 'gh') return 'winget install --id GitHub.cli --source winget';
    if (tool === 'copilot') return 'winget install --id GitHub.Copilot --source winget';
    if (tool === 'cursor') return "irm 'https://cursor.com/install?win32=true' | iex";
    return `irm ${SCRIPT[tool]}.ps1 | iex`;
  }
  if (NO_ALPINE.includes(tool) && s.has('apk')) return undefined;
  if (tool === 'copilot') return script('https://gh.io/copilot-install', s);
  if (tool === 'cursor') return script('https://cursor.com/install', s);
  if (tool !== 'git' && tool !== 'gh') return script(`${SCRIPT[tool]}.sh`, s);
  if (s.platform === 'darwin') {
    if (s.has('brew')) return `brew install ${tool}`;
    return tool === 'git' ? 'xcode-select --install' : undefined;
  }
  return tool === 'git' ? packages(['git'], s) : githubCli(s);
}

function script(url: string, s: System): string | undefined {
  const wget = !s.has('curl') && s.has('wget');
  // Small containers often lack these.
  const missing = ['bash', ...(wget ? [] : ['curl'])].filter((p) => !s.has(p));
  const run = `${wget ? 'wget -qO-' : 'curl -fsSL'} ${url} | bash`;
  if (!missing.length) return run;
  const first = packages(missing, s);
  return first && `${first} && ${run}`;
}

/** Prefix for commands that need root. Undefined when there is no way to become root. */
const sudo = (s: System) => (s.root ? '' : s.has('sudo') ? 'sudo ' : undefined);

function packages(names: string[], s: System): string | undefined {
  const su = sudo(s);
  if (su === undefined) return undefined;
  const list = names.join(' ');
  if (s.has('apt-get')) return `${su}apt-get update && ${su}apt-get install -y ${list}`;
  if (s.has('dnf')) return `${su}dnf install -y ${list}`;
  if (s.has('yum')) return `${su}yum install -y ${list}`;
  if (s.has('apk')) return `${su}apk add ${list}`;
  if (s.has('pacman')) return `${su}pacman -S --needed ${list}`;
  if (s.has('zypper')) return `${su}zypper install -y ${list}`;
  return undefined;
}

/** From GitHub's own packages where they exist: the version in Ubuntu 22.04 is too old to hand out its token. */
function githubCli(s: System): string | undefined {
  const su = sudo(s);
  if (su === undefined) return undefined;
  if (s.has('apt-get')) {
    const key = '/etc/apt/keyrings/githubcli-archive-keyring.gpg';
    return [
      ...(s.has('wget') ? [] : [packages(['wget'], s)]),
      `${su}mkdir -p -m 755 /etc/apt/keyrings /etc/apt/sources.list.d`,
      `out=$(mktemp)`,
      `wget -nv -O$out ${GH}/githubcli-archive-keyring.gpg`,
      `cat $out | ${su}tee ${key} > /dev/null`,
      `${su}chmod go+r ${key}`,
      `echo "deb [arch=$(dpkg --print-architecture) signed-by=${key}] ${GH} stable main" | ${su}tee /etc/apt/sources.list.d/github-cli.list > /dev/null`,
      `${su}apt-get update`,
      `${su}apt-get install -y gh`,
    ].join(' && ');
  }
  const repo = `${GH}/rpm/gh-cli.repo`;
  if (s.has('dnf5')) return `${su}dnf install -y dnf5-plugins && ${su}dnf config-manager addrepo --from-repofile=${repo} && ${su}dnf install -y gh`;
  if (s.has('dnf')) return `${su}dnf install -y 'dnf-command(config-manager)' && ${su}dnf config-manager --add-repo ${repo} && ${su}dnf install -y gh`;
  if (s.has('zypper')) return `${su}zypper addrepo ${repo} && ${su}zypper ref && ${su}zypper install -y gh`;
  if (s.has('apk') || s.has('pacman')) return packages(['github-cli'], s);
  return undefined;
}

/** Arguments that log a tool in. `remote`: no browser can be opened from there. */
export function loginArgs(tool: Exclude<Tool, 'git'>, remote: boolean): string[] {
  if (tool === 'grok' || tool === 'codex') return remote ? ['login', '--device-auth'] : ['login'];
  if (tool === 'copilot') return remote ? ['login', '--device-code'] : ['login'];
  if (tool === 'antigravity') return remote ? ['login', '--no-browser'] : ['login'];
  if (tool === 'cursor') return ['login'];
  return ['auth', 'login'];
}
/** For the one that is told this way instead. */
export const loginEnv = (tool: Tool, remote: boolean): Record<string, string> => (tool === 'cursor' && remote ? { NO_OPEN_BROWSER: '1' } : {});
