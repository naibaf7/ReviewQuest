import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Tokens } from '../usage';
import { emptyFolder, fromOutside, withTemp } from './folder';
import { insistOnJson, inSchema, tryJson } from './json';
import { classify, stream } from './process';
import type { Agent, CliOptions, ModelInfo, RunRequest, RunResult } from './types';

const ENV = { COPILOT_AUTO_UPDATE: 'false', COPILOT_ALLOW_ALL: 'false', NO_COLOR: '1' };

export class CopilotAgent implements Agent {
  readonly id = 'copilot' as const;
  readonly canFork = false;
  constructor(private readonly o: CliOptions) {}

  args(req: RunRequest, usageFile: string): string[] {
    const a = [
      '--output-format', 'json', '--stream', 'on', '--no-color', '--no-auto-update', '--no-ask-user',
      // Read-only tools, in the repository only. Everything else is not even offered to the model.
      '--available-tools', 'view', 'grep', 'glob', '--add-dir', req.cwd, '--disallow-temp-dir',
      '--disable-builtin-mcps', '--no-custom-instructions', '--usage-output-file', usageFile,
    ];
    if (this.o.model) a.push('--model', this.o.model);
    if (this.o.effort) a.push('--reasoning-effort', this.o.effort);
    if (req.resume) a.push(`--resume=${req.resume}`);
    return a;
  }

  run(req: RunRequest): Promise<RunResult> {
    const prompt = req.schema ? `${req.prompt}\n\nAnswer with ${inSchema(req.schema)}` : req.prompt;
    return insistOnJson({ ...req, prompt: fromOutside(req.cwd, prompt) }, (r) => this.once(r), 'GitHub Copilot');
  }

  private once(req: RunRequest): Promise<RunResult> {
    return withTemp(async (_, dir) => {
      const usageFile = path.join(dir, 'usage.json');
      let sessionId: string | undefined;
      let said = '';
      let failure = '';
      let started = false;
      let speaking = '';
      let result: any;
      const { code, stderr } = await stream(this.o.bin, this.args(req, usageFile), {
        cwd: await emptyFolder(),
        stdin: req.prompt,
        env: ENV,
        signal: req.signal,
        onLine: (line) => {
          let m: any;
          try {
            m = JSON.parse(line);
          } catch {
            return;
          }
          const d = m.data ?? {};
          if (m.type === 'session.start' || m.type === 'session.resume') sessionId = d.sessionId ?? sessionId;
          else if (m.type === 'result') result = m;
          else if (m.type === 'session.error') failure = d.message || failure;
          else if (m.type === 'model.call_start') started = true;
          else if (m.type === 'tool.execution_start') req.onActivity?.(describe(d.toolName, d.arguments));
          else if (m.type === 'assistant.message' && d.content) said = d.content;
          else if (m.type === 'assistant.message_delta' && d.deltaContent) {
            req.onText?.((speaking && speaking !== d.messageId ? '\n\n' : '') + d.deltaContent);
            speaking = d.messageId;
          }
        },
      }).finally(async () => {
        if (!started) return;
        const u = await fs.readFile(usageFile, 'utf8').then(JSON.parse).catch(() => undefined);
        req.onUsage?.({ sessionId: result?.sessionId ?? sessionId, model: u?.currentModel ?? this.o.model, sessionTokens: u && total(u.modelMetrics) });
      });
      if (code !== 0 || result?.exitCode || (!said && failure)) throw classify(failure || withoutWarnings(stderr) || `GitHub Copilot exited with code ${code}`);
      return { text: said, sessionId: result?.sessionId ?? sessionId, json: req.schema && tryJson(said) };
    });
  }

  async models(): Promise<ModelInfo[]> {
    const lines: string[] = [];
    await stream(this.o.bin, ['help', 'config'], { cwd: os.homedir(), env: ENV, onLine: (l) => lines.push(l), idleMs: 30_000 });
    return parseCopilotModels(lines);
  }
}

/** The CLI only lists its models in the help for the `model` setting. Which of them an account may use is not said. */
export function parseCopilotModels(lines: string[]): ModelInfo[] {
  const models: ModelInfo[] = [{ id: '', label: 'Default (whatever Copilot is set to)' }, { id: 'auto', label: 'Auto (Copilot picks)' }];
  const start = lines.findIndex((l) => /^\s*`model`:/.test(l));
  for (const l of start < 0 ? [] : lines.slice(start + 1)) {
    const id = /^\s*-\s+"([^"]+)"\s*$/.exec(l)?.[1];
    if (id) models.push({ id, label: id });
    else if (/^\s*`/.test(l)) break;
  }
  return models;
}

function total(metrics: Record<string, any> = {}): Tokens {
  const sum: Tokens = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  for (const { usage: u } of Object.values(metrics)) {
    const [read, written] = [u?.cacheReadTokens ?? 0, u?.cacheWriteTokens ?? 0];
    sum.input += Math.max(0, (u?.inputTokens ?? 0) - read - written);
    sum.cacheRead += read;
    sum.cacheWrite += written;
    sum.output += u?.outputTokens ?? 0;
  }
  return sum;
}

const withoutWarnings = (stderr: string) => stderr.split('\n').filter((l) => l.trim() && !/^warning:/i.test(l)).join('\n');

function describe(tool: string, input: any): string {
  if (tool === 'view') return `Reading ${String(input?.path ?? '').split(/[\\/]/).pop()}`;
  if (tool === 'grep' || tool === 'glob') return `Searching for ${String(input?.pattern ?? '').slice(0, 40)}`;
  return 'Working';
}
