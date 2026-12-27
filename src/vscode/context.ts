import { execFile } from 'node:child_process';
import * as vscode from 'vscode';
import { ClaudeAgent } from '../core/agents/claude';
import { discover, hasCursorCli } from '../core/agents/discover';
import { EFFORT_LABEL, EFFORTS, validModel } from '../core/agents/effort';
import { GrokAgent } from '../core/agents/grok';
import { AgentError, type Agent, type ModelInfo } from '../core/agents/types';
import { GitHub, GitHubError } from '../core/github';
import type { BackendId, RepoRef } from '../core/types';

export const AGENT_LABEL: Record<BackendId, string> = { claude: 'Claude Code', grok: 'Grok Build' };
export const BACKENDS: BackendId[] = ['claude', 'grok'];

export const config = () => vscode.workspace.getConfiguration('reviewquest');

/** Change a setting where it currently takes effect, so a workspace override is not left hiding the new value. */
export function setConfig(key: string, value: unknown) {
  const own = config().inspect(key)?.workspaceValue !== undefined;
  return config().update(key, value, own ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
}

export class Agents {
  private readonly lists = new Map<BackendId, Promise<ModelInfo[]>>();
  constructor(private readonly ctx: vscode.ExtensionContext) {}

  get backend(): BackendId {
    // The setting may still say "cursor", which is what Grok Build was called.
    return config().get<string>('agent', 'claude') === 'claude' ? 'claude' : 'grok';
  }
  model(id = this.backend) {
    return config().get<string>(`${id}.model`, '').trim();
  }
  effort(id = this.backend) {
    return config().get<string>(`${id}.effort`, '').trim();
  }
  find(id = this.backend) {
    return discover(id, {
      configured: config().get<string>(`${id}.path`, '').trim() || undefined,
      claudeExtension: vscode.extensions.getExtension('anthropic.claude-code')?.extensionPath,
    });
  }
  create(id = this.backend): Agent {
    const bin = this.find(id);
    if (!bin) throw new AgentError(notFound(id), 'not-found');
    const model = this.model(id);
    const effort = this.effort(id);
    if (model && !validModel(model)) throw new AgentError(`"${model}" is not a valid model name.`, 'failed');
    if (effort && !EFFORTS[id].includes(effort)) throw new AgentError(`"${effort}" is not a valid effort.`, 'failed');
    return new (id === 'claude' ? ClaudeAgent : GrokAgent)({ bin, model, effort: effort || undefined });
  }

  login() {
    const id = this.backend;
    const bin = this.find(id);
    if (!bin) return void vscode.window.showErrorMessage(notFound(id));
    const term = vscode.window.createTerminal({ name: `${AGENT_LABEL[id]} login`, shellPath: bin, shellArgs: id === 'claude' ? ['auth', 'login'] : ['login'] });
    term.show();
  }

  /** Models the CLI offers, asked once per window. The last answer is kept so the list shows right away. */
  models(id = this.backend, refresh = false): Promise<ModelInfo[]> {
    const running = this.lists.get(id);
    if (running && !refresh) return running;
    const list = (async () => {
      const models = await this.create(id).models();
      await this.ctx.globalState.update(`models.${id}`, models);
      return models;
    })();
    this.lists.set(id, list);
    list.catch(() => this.lists.delete(id));
    return list;
  }
  known(id = this.backend): ModelInfo[] {
    return this.ctx.globalState.get<ModelInfo[]>(`models.${id}`, []);
  }

  /** Context window sizes only come with a finished run, so remember them for the start panel. */
  contextWindow(id = this.backend): number | undefined {
    return this.ctx.globalState.get<number>(`window.${id}.${this.model(id)}`);
  }
  learnContextWindow(tokens: number, id: BackendId, model: string) {
    void this.ctx.globalState.update(`window.${id}.${model}`, tokens);
  }

  setModel(model: string, id = this.backend) {
    return setConfig(`${id}.model`, model.trim());
  }
  async typeModel(id = this.backend): Promise<string | undefined> {
    const name = await vscode.window.showInputBox({ title: `${AGENT_LABEL[id]} model`, prompt: 'Model name or alias, as the CLI accepts it', value: this.model(id), ignoreFocusOut: true });
    return name?.trim();
  }

  /** Agent, model and effort, one step at a time. */
  async pick(): Promise<void> {
    type Item = vscode.QuickPickItem & { id: BackendId };
    const backends: Item[] = BACKENDS.map((id) => ({
      id,
      label: AGENT_LABEL[id],
      description: id === this.backend ? 'current' : '',
      detail: this.find(id) ?? 'CLI not found',
    }));
    const chosen = await vscode.window.showQuickPick(backends, { title: 'Review agent', placeHolder: 'Which CLI should assist the review?' });
    if (!chosen) return;
    const id = chosen.id;
    const models = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Loading models' }, async () => {
      try {
        return await this.models(id);
      } catch (e) {
        void vscode.window.showWarningMessage(`Could not list ${chosen.label} models: ${(e as Error).message}`);
        return [{ id: '', label: 'Default' }];
      }
    });
    const mark = (value: string, current: string) => [value, value === current ? 'current' : ''].filter(Boolean).join(' · ');
    const picked = await vscode.window.showQuickPick(
      [...models.map((m) => ({ label: m.label, description: mark(m.id, this.model(id)), id: m.id as string | undefined })), { label: 'Enter a model name…', description: '', id: undefined }],
      { title: `${chosen.label} model`, matchOnDescription: true },
    );
    if (!picked) return;
    const model = picked.id ?? (await this.typeModel(id));
    if (model === undefined) return;
    await setConfig('agent', id);
    await this.setModel(model, id);
    const effort = await vscode.window.showQuickPick(
      ['', ...EFFORTS[id]].map((e) => ({ label: EFFORT_LABEL[e], description: e === this.effort(id) ? 'current' : '', id: e })),
      { title: `${chosen.label} effort`, placeHolder: 'How hard the model should think. Higher is slower.' },
    );
    if (effort) await setConfig(`${id}.effort`, effort.id);
  }
}

const notFound = (id: BackendId) =>
  id === 'grok' && hasCursorCli()
    ? 'Only the old Cursor CLI was found. Run "cursor-agent update --channel grok" in a terminal to turn it into Grok Build, then try again.'
    : `The ${AGENT_LABEL[id]} CLI was not found. Install it, or set "reviewquest.${id}.path".`;

/** Sign in to GitHub, preferring credentials that already exist over a prompt. */
export async function connectGitHub(repo: RepoRef): Promise<GitHub | undefined> {
  const dotcom = repo.host === 'github.com';
  // The editor's enterprise session belongs to one server. Never send it to whatever host a remote happens to name.
  const enterprise = hostOf(vscode.workspace.getConfiguration('github-enterprise').get<string>('uri', ''));
  const provider = dotcom ? 'github' : enterprise === repo.host ? 'github-enterprise' : undefined;
  const session = async (options: vscode.AuthenticationGetSessionOptions) => {
    if (!provider) return undefined;
    try {
      return (await vscode.authentication.getSession(provider, ['repo'], options))?.accessToken;
    } catch {
      return undefined; // declined, or no such provider
    }
  };
  const envToken = dotcom ? process.env.GITHUB_TOKEN || process.env.GH_TOKEN : [enterprise, process.env.GH_HOST].includes(repo.host) ? process.env.GH_ENTERPRISE_TOKEN : undefined;
  const sources: (() => Promise<string | undefined>)[] = [
    () => session({ silent: true }),
    async () => envToken,
    () => ghToken(repo.host),
    () => session({ createIfNone: true }),
  ];
  for (const source of sources) {
    const token = await source();
    if (!token) continue;
    const gh = new GitHub(repo, token);
    try {
      await gh.login();
      return gh;
    } catch (e) {
      if (!(e instanceof GitHubError) || e.status !== 401) throw e; // only an expired token is worth moving on from
    }
  }
  return undefined;
}

function hostOf(uri: string): string | undefined {
  try {
    return new URL(uri).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

const ghToken = (host: string) =>
  new Promise<string | undefined>((resolve) =>
    execFile('gh', ['auth', 'token', '--hostname', host], { timeout: 5000, windowsHide: true }, (e, out) => resolve(e ? undefined : out.trim() || undefined)),
  );
