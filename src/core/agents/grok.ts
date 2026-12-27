import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { extractJson } from './json';
import { runMessages } from './messages';
import { classify, stream } from './process';
import { AgentError, type Agent, type ModelInfo, type RunRequest, type RunResult } from './types';

export interface GrokOptions {
  bin: string;
  model?: string;
  effort?: string;
}

/**
 * Grok Build also reads the settings other agents keep in a repository. Their hooks and MCP servers are programs,
 * which code under review must not get to start. Its own ones only run in folders the user marked as trusted.
 */
const ENV: Record<string, string> = { GROK_DISABLE_AUTOUPDATER: '1' };
for (const from of ['CURSOR', 'CLAUDE', 'CODEX']) for (const what of ['HOOKS', 'MCPS']) ENV[`GROK_${from}_${what}_ENABLED`] = '0';

export class GrokAgent implements Agent {
  readonly id = 'grok' as const;
  readonly canFork = true;
  constructor(private readonly o: GrokOptions) {}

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
    if (req.schema) a.push('--json-schema', JSON.stringify(req.schema));
    return a;
  }

  async run(req: RunRequest): Promise<RunResult> {
    const first = await this.once(req);
    if (!req.schema) return first;
    if (first.json !== undefined) return first;
    // Not every model it offers can be held to a schema.
    const again = await this.once({
      ...req,
      resume: first.sessionId ?? req.resume,
      fork: false,
      onText: undefined,
      prompt: `Your last reply was not valid JSON. Send the same answer again as one JSON object and nothing else: no prose, no code fence. It must match this JSON Schema:\n${JSON.stringify(req.schema)}`,
    });
    if (again.json === undefined) throw new AgentError('Grok Build did not return valid JSON.', 'bad-output');
    return again;
  }

  private async once(req: RunRequest): Promise<RunResult> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reviewquest-'));
    try {
      const file = path.join(dir, 'prompt.md');
      await fs.writeFile(file, req.prompt, { mode: 0o600 });
      const r = await runMessages({ bin: this.o.bin, args: this.args(req, file), env: ENV, cost: 'run', describe }, req);
      return { text: r.text, sessionId: r.sessionId, json: req.schema && (r.structured ?? tryJson(r.said || r.text)) };
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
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

function tryJson(text: string): unknown {
  try {
    return extractJson(text);
  } catch {
    return undefined;
  }
}

function describe(tool: string, input: any): string {
  if (tool === 'read_file') return `Reading ${String(input?.target_file ?? '').split(/[\\/]/).pop()}`;
  if (tool === 'grep' || tool === 'glob') return `Searching for ${String(input?.pattern ?? input?.glob_pattern ?? '').slice(0, 40)}`;
  if (tool === 'list_dir') return 'Looking through folders';
  return 'Working';
}
