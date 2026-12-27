import * as os from 'node:os';
import { withTemp } from './folder';
import { insistOnJson, inSchema, tryJson } from './json';
import { runMessages } from './messages';
import { classify, stream } from './process';
import { AgentError, type Agent, type CliOptions, type ModelInfo, type RunRequest, type RunResult } from './types';

/**
 * Grok Build also reads the settings other agents keep in a repository. Their hooks and MCP servers are programs,
 * which code under review must not get to start. Its own ones only run in folders the user marked as trusted.
 */
const ENV: Record<string, string> = { GROK_DISABLE_AUTOUPDATER: '1' };
for (const from of ['CURSOR', 'CLAUDE', 'CODEX']) for (const what of ['HOOKS', 'MCPS']) ENV[`GROK_${from}_${what}_ENABLED`] = '0';

/**
 * Models for which the CLI turned `--json-schema` down. It does so for everything that runs on Cursor's servers, which
 * depends on the login. Kept for as long as the editor runs, to not fail first every time.
 */
const noSchema = new Set<string>();

export class GrokAgent implements Agent {
  readonly id = 'grok' as const;
  readonly canFork = true;
  constructor(private readonly o: CliOptions) {}

  args(req: RunRequest, promptFile: string): string[] {
    const a = [
      '--prompt-file', promptFile, '--output-format', 'streaming-messages-json', '--include-partial-messages',
      // Read-only, and never `--trust`: that lets the checked-out PR run its own hooks and MCP servers.
      '--tools', 'read_file,grep,glob,list_dir', '--disallowed-tools', 'search_tool,use_tool', '--permission-mode', 'dontAsk',
      '--no-subagents', '--no-plan', '--no-memory', '--disable-web-search',
    ];
    if (this.o.model) a.push('--model', this.o.model);
    if (this.o.effort) a.push('--effort', this.o.effort);
    if (req.resume) a.push('--resume', req.resume);
    if (req.resume && req.fork) a.push('--fork-session');
    if (req.schema && !noSchema.has(this.model)) a.push('--json-schema', JSON.stringify(req.schema));
    return a;
  }

  private get model() {
    return `${this.o.bin} ${this.o.model ?? ''}`;
  }

  run(req: RunRequest): Promise<RunResult> {
    return insistOnJson(req, (r) => this.once(r), 'Grok Build'); // not every model it offers can be held to a schema
  }

  private async once(req: RunRequest): Promise<RunResult> {
    if (!req.schema || noSchema.has(this.model)) return this.start(req);
    try {
      return await this.start(req);
    } catch (e) {
      // It says no before it asks the model anything, so nothing is lost by starting over.
      if (!(e instanceof AgentError) || !/outputSchema|json-schema/i.test(e.message)) throw e;
      noSchema.add(this.model);
      return this.start(req);
    }
  }

  private start(req: RunRequest): Promise<RunResult> {
    return this.launch(req).catch((e) => {
      if (!(e instanceof AgentError) || !/isn.t available for this account/i.test(e.message)) throw e;
      throw new AgentError('You are logged in, but this account has no access to Grok Build yet. If you log in with a Cursor account, the Cursor agent may work instead. An admin of your team or Cursor support can tell you about access.', 'failed');
    });
  }

  private launch(req: RunRequest): Promise<RunResult> {
    return withTemp(async (write) => {
      const prompt = req.schema && noSchema.has(this.model) ? `${req.prompt}\n\nAnswer with ${inSchema(req.schema)}` : req.prompt;
      const args = this.args(req, await write('prompt.md', prompt));
      const r = await runMessages({ bin: this.o.bin, args, env: ENV, cost: 'run', describe }, req);
      return { text: r.text, sessionId: r.sessionId, json: req.schema && (r.structured ?? tryJson(r.said || r.text)) };
    });
  }

  async models(): Promise<ModelInfo[]> {
    const lines: string[] = [];
    const { code, stderr } = await stream(this.o.bin, ['models'], { cwd: os.homedir(), env: ENV, onLine: (l) => lines.push(l), idleMs: 30_000 });
    if (code !== 0) throw classify(stderr || lines.join('\n'));
    if (lines.some((l) => /not (authenticated|signed in)/i.test(l))) throw new AgentError('Not signed in to Grok Build.', 'auth');
    return parseModels(lines);
  }
}

/** The list looks like "  * grok-4.6 (default)" and "  - grok-4.5". */
export function parseModels(lines: string[]): ModelInfo[] {
  const models: ModelInfo[] = [{ id: '', label: 'Default (whatever Grok Build is set to)' }];
  for (const raw of lines) {
    const m = /^\s*[*•-]\s+([a-z0-9][\w.\-/:@]*)(?:\s+(.+?))?\s*$/i.exec(raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''));
    if (!m) continue;
    const note = (m[2] ?? '').replace(/\s*\((?:current|default)(?:, default)?\)\s*$/, '').replace(/^[-–:]\s*/, '');
    models.push({ id: m[1], label: note || m[1] });
  }
  return models;
}

function describe(tool: string, input: any): string {
  if (tool === 'read_file') return `Reading ${String(input?.target_file ?? '').split(/[\\/]/).pop()}`;
  if (tool === 'grep' || tool === 'glob') return `Searching for ${String(input?.pattern ?? input?.glob_pattern ?? '').slice(0, 40)}`;
  if (tool === 'list_dir') return 'Looking through folders';
  return 'Working';
}
