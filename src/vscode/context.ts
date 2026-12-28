import { execFile } from 'node:child_process';
import * as vscode from 'vscode';
import { AntigravityAgent } from '../core/agents/antigravity';
import { AGENT_LABEL, BACKENDS, toBackend } from '../core/agents/backends';
import { ClaudeAgent } from '../core/agents/claude';
import { CodexAgent } from '../core/agents/codex';
import { CopilotAgent } from '../core/agents/copilot';
import { CursorAgent } from '../core/agents/cursor';
import { discover } from '../core/agents/discover';
import { cheapModel, EFFORT_LABEL, EFFORTS, validModel } from '../core/agents/effort';
import { GrokAgent } from '../core/agents/grok';
import { cleanUrl, EndpointAgent } from '../core/agents/openai';
import { AgentError, type Agent, type CliOptions, type ModelInfo } from '../core/agents/types';
import { findProgram } from '../core/find';
import { GitHub, GitHubError } from '../core/github';
import type { BackendId, RepoRef } from '../core/types';
import { place } from './place';
import { isGrokBuild } from './ui';

const CLI: Record<Exclude<BackendId, 'openai'>, new (o: CliOptions) => Agent> = { claude: ClaudeAgent, codex: CodexAgent, copilot: CopilotAgent, antigravity: AntigravityAgent, grok: GrokAgent, cursor: CursorAgent };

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
    return toBackend(config().get<string>('agent', 'claude'));
  }
  model(id = this.backend) {
    return config().get<string>(`${id}.model`, '').trim();
  }
  effort(id = this.backend) {
    return config().get<string>(`${id}.effort`, '').trim();
  }
  /** Where the agent is: a program, or the address of an endpoint. Undefined when it still has to be set up. */
  find(id = this.backend): string | undefined {
    if (id === 'openai') return this.endpoint;
    return discover(id, {
      configured: config().get<string>(`${id}.path`, '').trim() || undefined,
      claudeExtension: vscode.extensions.getExtension('anthropic.claude-code')?.extensionPath,
      codexExtension: vscode.extensions.getExtension('openai.chatgpt')?.extensionPath,
    });
  }
  /** Only from the user's own settings, so a repository cannot send code or the API key anywhere. */
  get endpoint(): string | undefined {
    const s = config().inspect<string>('openai.url');
    return cleanUrl(s?.globalValue ?? '');
  }
  private keyName(url: string) {
    return `openai.key:${new URL(url).origin}`;
  }
  /** Each server only ever gets the key that was entered for it. */
  async endpointKey(url: string): Promise<string | undefined> {
    return (await this.ctx.secrets.get(this.keyName(url))) || (new URL(url).origin === 'https://api.openai.com' ? process.env.OPENAI_API_KEY : undefined);
  }
  async setEndpoint(url: string) {
    await config().update('openai.url', url, vscode.ConfigurationTarget.Global);
  }
  async setEndpointKey(url: string, key: string) {
    await (key ? this.ctx.secrets.store(this.keyName(url), key) : this.ctx.secrets.delete(this.keyName(url)));
  }

  private createEndpoint(listing: boolean): Agent {
    const url = this.endpoint;
    const model = this.model('openai');
    const effort = this.effort('openai');
    if (!url) throw new AgentError('No endpoint is set up yet. ReviewQuest needs its address, and an API key if the server asks for one.', 'not-found');
    if (!model && !listing) throw new AgentError('Choose a model for the endpoint first, behind the ReviewQuest icon on the left.', 'failed');
    if (effort && !EFFORTS.openai.includes(effort)) throw new AgentError(`"${effort}" is not a valid effort.`, 'failed');
    return new EndpointAgent({ url, model, effort: effort || undefined, contextWindow: this.about('openai')?.contextWindow, key: () => this.endpointKey(url) });
  }

  create(id = this.backend, listing = false): Agent {
    if (id === 'openai') return this.createEndpoint(listing);
    const bin = this.find(id);
    if (!bin) {
      const wrong = config().get<string>(`${id}.path`, '').trim();
      if (wrong) throw new AgentError(`The setting "reviewquest.${id}.path" points to ${wrong}, where there is no program ${place()}. Correct it, or clear it to search the usual places.`, 'failed');
      throw new AgentError(notFound(id), 'not-found');
    }
    const model = this.model(id);
    const effort = this.effort(id);
    if (model && !validModel(model)) throw new AgentError(`"${model}" is not a valid model name.`, 'failed');
    if (effort && !EFFORTS[id].includes(effort)) throw new AgentError(`"${effort}" is not a valid effort.`, 'failed');
    return new CLI[id]({ bin, model, effort: effort || undefined, listedEfforts: this.about(id)?.efforts });
  }

  /** Models the CLI offers, asked once per window. The last answer is kept so the list shows right away. */
  models(id = this.backend, refresh = false): Promise<ModelInfo[]> {
    const running = this.lists.get(id);
    if (running && !refresh) return running;
    const list = (async () => {
      const models = await this.create(id, true).models();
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

  /** What the agent said about the chosen model. */
  private about(id = this.backend, model = this.model(id)): ModelInfo | undefined {
    return this.known(id).find((m) => m.id === model);
  }
  efforts(id = this.backend, model = this.model(id)): string[] {
    const only = this.about(id, model)?.efforts;
    return only ? EFFORTS[id].filter((e) => only.includes(e)) : EFFORTS[id];
  }

  /** Not every agent lists context window sizes, and some only tell with a finished run, so remember those. */
  contextWindow(id = this.backend): number | undefined {
    return this.about(id)?.contextWindow ?? this.ctx.globalState.get<number>(`window.${id}.${this.model(id)}`);
  }
  learnContextWindow(tokens: number, id: BackendId, model: string) {
    void this.ctx.globalState.update(`window.${id}.${model}`, tokens);
  }

  async setModel(model: string, id = this.backend) {
    await setConfig(`${id}.model`, model.trim());
    const effort = this.effort(id);
    if (effort && !this.efforts(id, model.trim()).includes(effort)) await setConfig(`${id}.effort`, '');
  }
  async typeModel(id = this.backend): Promise<string | undefined> {
    const name = await vscode.window.showInputBox({ title: `${AGENT_LABEL[id]} model`, prompt: id === 'openai' ? 'Model name, as the server knows it' : 'Model name or alias, as the CLI accepts it', value: this.model(id), ignoreFocusOut: true });
    return name?.trim();
  }

  /** Agent, model and effort, one step at a time. */
  async pick(): Promise<void> {
    type Item = vscode.QuickPickItem & { id: BackendId };
    const backends: Item[] = BACKENDS.map((id) => ({
      id,
      label: AGENT_LABEL[id],
      description: id === this.backend ? 'current' : '',
      detail: this.find(id) ?? (id === 'openai' ? 'Not set up' : 'CLI not found'),
    }));
    const chosen = await vscode.window.showQuickPick(backends, { title: 'Review agent', placeHolder: 'Who should assist the review?' });
    if (!chosen) return;
    const id = chosen.id;
    const models = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Loading models' }, async () => {
      try {
        return await this.models(id);
      } catch (e) {
        void vscode.window.showWarningMessage(`Could not list ${chosen.label} models: ${(e as Error).message}`);
        return id === 'openai' ? [] : [{ id: '', label: 'Default' }];
      }
    });
    const cheap = cheapModel(models);
    const mark = (value: string, current: string) => [value, value === current ? 'current' : ''].filter(Boolean).join(' · ');
    const picked = await vscode.window.showQuickPick(
      [...models.map((m) => ({ label: m.label, description: mark(m.id, this.model(id)), id: m.id as string | undefined })), { label: 'Enter a model name…', description: '', id: undefined }],
      { title: `${chosen.label} model`, placeHolder: `A small, cheap model${cheap ? ` such as ${cheap}` : ''} is usually enough. Reviews can use many tokens.`, matchOnDescription: true },
    );
    if (!picked) return;
    const model = picked.id ?? (await this.typeModel(id));
    if (model === undefined) return;
    await setConfig('agent', id);
    await this.setModel(model, id);
    const effort = await vscode.window.showQuickPick(
      ['', ...this.efforts(id, model)].map((e) => ({ label: EFFORT_LABEL[e], description: e === this.effort(id) ? 'current' : '', id: e })),
      { title: `${chosen.label} effort`, placeHolder: 'How hard the model should think. Low is usually enough; higher is slower and uses more tokens.' },
    );
    if (effort) await setConfig(`${id}.effort`, effort.id);
  }
}

function notFound(id: BackendId): string {
  const editor =
    (id === 'grok' || id === 'cursor') && isGrokBuild
      ? ' The Grok Build editor does not include it.'
      : id === 'antigravity' && /antigravity/i.test(vscode.env.appName)
        ? ' The Antigravity app does not include it.'
        : id === 'copilot'
          ? ' The Copilot in VS Code does not include it.'
          : '';
  return `The ${AGENT_LABEL[id]} CLI was not found ${place()}.${editor} Install it, or set "reviewquest.${id}.path" if it is somewhere unusual.`;
}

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
    execFile(findProgram('gh') ?? 'gh', ['auth', 'token', '--hostname', host], { timeout: 5000, windowsHide: true }, (e, out) => resolve(e ? undefined : out.trim() || undefined)),
  );
