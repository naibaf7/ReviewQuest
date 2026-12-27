import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import { withTemp } from './folder';
import { insistOnJson, tryJson } from './json';
import { classify, stream } from './process';
import type { Agent, CliOptions, ModelInfo, RunRequest, RunResult } from './types';

const toml = (s: string) => JSON.stringify(s); // the same escapes as in a TOML string

export class CodexAgent implements Agent {
  readonly id = 'codex' as const;
  readonly canFork = true;
  constructor(private readonly o: CliOptions) {}

  /** `roots`: every spelling of the repository's path. `servers`: MCP servers in the user's own settings. */
  args(req: RunRequest, roots: string[], servers: string[], schemaFile?: string): string[] {
    const table = (name: string, keys: string[], value: string) => ['-c', `${name}={${keys.map((k) => `${toml(k)}={${value}}`).join(',')}}`];
    const a = [
      'exec', '--json',
      // Commands run without write access or network, and never get to ask for more.
      '--sandbox', 'read-only', '-c', 'approval_policy="never"',
      // In a folder the user once trusted, the checked-out PR could start its own hooks and MCP servers.
      ...table('projects', roots, 'trust_level="untrusted"'), '-c', 'project_doc_max_bytes=0',
      ...(servers.length ? table('mcp_servers', servers, 'enabled=false') : []),
      '--disable', 'hooks', '--disable', 'plugins', '--disable', 'apps', '--web-search', 'disabled',
      // The flag is only accepted for a new conversation, the switch for all of them.
      ...(req.resume ? [] : ['--no-subagents']), '--disable', 'multi_agent',
    ];
    if (this.o.model) a.push('--model', this.o.model);
    if (this.o.effort) a.push('--effort', this.o.effort);
    if (schemaFile) a.push('--output-schema', schemaFile);
    if (req.resume) a.push(req.fork ? 'fork' : 'resume', req.resume);
    a.push('-');
    return a;
  }

  run(req: RunRequest): Promise<RunResult> {
    return insistOnJson(req, (r) => this.once(r), 'Codex');
  }

  private once(req: RunRequest): Promise<RunResult> {
    return withTemp(async (write) => {
      const roots = [...new Set([req.cwd, await fs.realpath(req.cwd).catch(() => req.cwd)])];
      const schema = req.schema && (await write('schema.json', JSON.stringify(req.schema)));
      const args = this.args(req, roots, await this.servers(), schema);
      let sessionId: string | undefined;
      let said = '';
      let failure = '';
      let started = false;
      let usage: any;
      const { code, stderr } = await stream(this.o.bin, args, {
        cwd: req.cwd,
        stdin: req.prompt,
        signal: req.signal,
        onLine: (line) => {
          const m = parse(line);
          const item = m?.item;
          if (m?.type === 'thread.started') sessionId = m.thread_id;
          else if (m?.type === 'turn.started') started = true;
          else if (m?.type === 'turn.completed') usage = m.usage;
          else if (m?.type === 'turn.failed') failure = m.error?.message || failure;
          else if (m?.type === 'error') failure = m.message || failure;
          else if (m?.type === 'item.started' && item?.type === 'command_execution') req.onActivity?.(`Running ${bare(item.command)}`);
          else if (m?.type === 'item.completed' && item?.type === 'agent_message' && item.text) {
            req.onText?.((said ? '\n\n' : '') + item.text);
            said = item.text;
          }
        },
      }).finally(() => {
        if (!started) return;
        const cached = usage?.cached_input_tokens ?? 0;
        const written = usage?.cache_write_input_tokens ?? 0;
        req.onUsage?.({
          sessionId,
          model: this.o.model,
          sessionTokens: usage && { input: Math.max(0, usage.input_tokens - cached - written), cacheWrite: written, cacheRead: cached, output: usage.output_tokens },
        });
      });
      if (code !== 0 || !usage) throw classify(failure || errorLine(stderr) || `Codex exited with code ${code}`);
      return { text: said, sessionId, json: req.schema && tryJson(said) };
    });
  }

  /** The user's own MCP servers could act on what code under review tells the model, so they stay off. */
  private async servers(): Promise<string[]> {
    const { out } = await this.ask(['mcp', 'list', '--json']);
    const list = parse(out);
    return Array.isArray(list) ? list.map((s) => String(s.name)) : [];
  }
  private async ask(args: string[]) {
    const lines: string[] = [];
    // Not in the repository, whose settings would be read too.
    const { code, stderr } = await stream(this.o.bin, args, { cwd: os.homedir(), onLine: (l) => lines.push(l), idleMs: 30_000 });
    return { code, stderr, out: lines.join('\n') };
  }

  async models(): Promise<ModelInfo[]> {
    const [login, list] = await Promise.all([this.ask(['login', 'status']), this.ask(['debug', 'models'])]);
    if (login.code !== 0) throw classify(errorLine(login.stderr) || login.out || 'Not logged in');
    const known: any[] = parse(list.out)?.models ?? [];
    const label = 'Default (whatever Codex is set to)';
    return [
      { id: '', label },
      ...known.filter((m) => m.visibility === 'list').map((m) => ({
        id: String(m.slug),
        label: String(m.display_name ?? m.slug),
        contextWindow: m.context_window || undefined,
        efforts: m.supported_reasoning_levels?.map((l: any) => String(l.effort)),
      })),
    ];
  }
}

function parse(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The line that says what went wrong, without the warnings around it. */
const errorLine = (stderr: string) => stderr.split('\n').filter((l) => /^error:/i.test(l)).pop() ?? stderr.split('\n').filter((l) => l.trim() && !/^warning:/i.test(l)).join('\n');

/** What Codex runs is wrapped in a shell: /bin/bash -lc 'cat a.txt' */
const bare = (command = '') => (/-l?c (['"]?)([\s\S]+)\1$/.exec(command)?.[2] ?? command).replace(/\s+/g, ' ').slice(0, 60);
