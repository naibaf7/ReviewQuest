import { runMessages } from './messages';
import { AgentError, type Agent, type ModelInfo, type RunRequest, type RunResult } from './types';

export interface ClaudeOptions {
  bin: string;
  model?: string;
  effort?: string;
}

export class ClaudeAgent implements Agent {
  readonly id = 'claude' as const;
  readonly canFork = true;
  constructor(private readonly o: ClaudeOptions) {}

  args(req: RunRequest): string[] {
    const a = [
      '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      // The checked-out PR is untrusted: read-only tools, and none of its settings, hooks or MCP servers.
      '--tools', 'Read,Grep,Glob', '--setting-sources', 'user', '--strict-mcp-config',
    ];
    if (this.o.model) a.push('--model', this.o.model);
    if (this.o.effort) a.push('--effort', this.o.effort);
    if (req.resume) a.push('--resume', req.resume);
    if (req.resume && req.fork) a.push('--fork-session');
    if (req.schema) a.push('--json-schema', JSON.stringify(req.schema));
    return a;
  }

  async run(req: RunRequest): Promise<RunResult> {
    const r = await runMessages({ bin: this.o.bin, args: this.args(req), stdin: req.prompt, cost: 'session', describe }, req);
    if (req.schema && r.structured === undefined) throw new AgentError('Claude did not return structured output.', 'bad-output');
    return { text: r.text, json: r.structured, sessionId: r.sessionId };
  }

  async models(): Promise<ModelInfo[]> {
    // Aliases always point at the newest model of each family, so this list does not go stale.
    return [
      { id: '', label: 'Default (whatever Claude Code is set to)' },
      { id: 'fable', label: 'Fable (latest)' },
      { id: 'opus', label: 'Opus (latest)' },
      { id: 'sonnet', label: 'Sonnet (latest)' },
      { id: 'haiku', label: 'Haiku (latest, fastest)' },
    ];
  }
}

function describe(tool: string, input: any): string {
  const file = String(input?.file_path ?? '').split(/[\\/]/).pop();
  if (tool === 'Read') return `Reading ${file}`;
  if (tool === 'Grep' || tool === 'Glob') return `Searching for ${String(input?.pattern ?? '').slice(0, 40)}`;
  if (tool === 'StructuredOutput') return 'Writing it up';
  return tool;
}
