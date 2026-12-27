import * as os from 'node:os';
import { emptyFolder, fromOutside, withTemp } from './folder';
import { insistOnJson, tryJson } from './json';
import { classify, stream } from './process';
import { AgentError, type Agent, type CliOptions, type ModelInfo, type RunRequest, type RunResult } from './types';

const NUDGES = 3;

export class AntigravityAgent implements Agent {
  readonly id = 'antigravity' as const;
  readonly canFork = false;
  constructor(private readonly o: CliOptions) {}

  args(req: RunRequest, schemaFile?: string): string[] {
    const settings = {
      // The default mode. "auto" would read files anywhere on the computer.
      agentMode: '',
      toolPermission: 'request-review',
      permissions: { allow: [`read_file(${req.cwd})`], ask: [], deny: ['command(*)', 'write_file(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)'] },
    };
    const a = ['--no-server', '--disable-slash-commands', '--settings', JSON.stringify(settings), '--input-format', 'stream-json', '--output-format', 'stream-json'];
    if (this.o.model) a.push('--model', this.o.model);
    if (this.o.effort) a.push('--effort', this.o.effort);
    if (schemaFile) a.push('--json-schema', schemaFile);
    if (req.resume) a.push('--conversation', req.resume);
    return a;
  }

  run(req: RunRequest): Promise<RunResult> {
    const prompt = fromOutside(req.cwd, req.prompt, ' You can only open files by name; searching and running commands are switched off.');
    return insistOnJson({ ...req, prompt }, (r) => this.once(r), 'Antigravity');
  }

  private async once(req: RunRequest): Promise<RunResult> {
    for (let nudge = 0; ; nudge++) {
      const { refused, ...result } = await this.turn(req);
      if (!refused) return result;
      if (nudge === NUDGES) throw new AgentError('Antigravity kept trying to use tools that are switched off during a review.', 'failed');
      // The CLI ends the run when a tool is refused, instead of telling the model.
      req = { ...req, resume: result.sessionId, prompt: 'That was refused: only files inside the repository can be opened. Carry on without it and give your full answer.' };
    }
  }

  private turn(req: RunRequest): Promise<RunResult & { refused: boolean }> {
    return withTemp(async (write) => {
      const schema = req.schema && (await write('schema.json', JSON.stringify(req.schema)));
      let result: any;
      let started = false;
      let finished = false;
      let step = -1;
      let said = '';
      const { code, stderr } = await stream(this.o.bin, this.args(req, schema), {
        cwd: await emptyFolder(),
        stdin: JSON.stringify({ event: 'user', message: { content: req.prompt } }) + '\n',
        signal: req.signal,
        onLine: (line) => {
          let m: any;
          try {
            m = JSON.parse(line);
          } catch {
            return;
          }
          if (m.event === 'result') result = m.result;
          const s = m.step_update;
          if (!s) return;
          if (s.step_type === 'user_input') started = true;
          if (s.step_type === 'finish') finished = true;
          if (s.step_type === 'tool' && s.state === 'ACTIVE') req.onActivity?.(describe(s.tool_name, s.tool_info?.parameters));
          if (s.step_type === 'agent_response' && s.text_delta) {
            const next = step !== s.step_index;
            req.onText?.((next && said ? '\n\n' : '') + s.text_delta);
            said = next ? s.text_delta : said + s.text_delta;
            step = s.step_index;
          }
        },
      }).finally(() => {
        if (!started) return;
        const u = result?.usage;
        req.onUsage?.({
          sessionId: result?.conversation_id,
          model: this.o.model,
          sessionTokens: u && { input: u.input_tokens ?? 0, cacheWrite: 0, cacheRead: u.cache_read_tokens ?? 0, output: u.output_tokens ?? 0 },
        });
      });
      if (!result || result.status !== 'SUCCESS') throw classify(result?.error || stderr || `Antigravity exited with code ${code}`);
      // A resumed conversation still carries the structured answer from before, so only believe a new one.
      const json = req.schema && ((finished ? result.structured_output : undefined) ?? tryJson(said));
      return { text: (result.response ?? '').trim(), sessionId: result.conversation_id, json, refused: !!result.denied_actions?.length && !said.trim() && json === undefined };
    });
  }

  async models(): Promise<ModelInfo[]> {
    const lines: string[] = [];
    const { code, stderr } = await stream(this.o.bin, ['models'], { cwd: os.homedir(), onLine: (l) => lines.push(l), idleMs: 30_000 });
    if (code !== 0) throw /sign in/i.test(stderr + lines.join()) ? new AgentError('Not signed in to Antigravity.', 'auth') : classify(stderr || lines.join('\n'));
    return parseAntigravityModels(lines);
  }
}

/** Lines look like "gemini-4-neon-high<tab>Gemini 4 Neon (High)". Model and effort can also be given separately, as elsewhere. */
export function parseAntigravityModels(lines: string[]): ModelInfo[] {
  const models = new Map<string, ModelInfo>();
  for (const l of lines) {
    const [slug, name = slug] = l.split('\t').map((s) => s.trim());
    if (!l.includes('\t') || !slug) continue;
    const m = /^(.+)-(low|medium|high|xhigh|max)$/.exec(slug);
    const id = m && /\([^)]+\)$/.test(name) ? m[1] : slug;
    const known = models.get(id) ?? { id, label: id === slug ? name : name.replace(/\s*\([^)]+\)$/, ''), ...(id === slug ? {} : { efforts: [] }) };
    if (id !== slug) known.efforts!.push(m![2]);
    models.set(id, known);
  }
  return [{ id: '', label: 'Default (whatever Antigravity is set to)' }, ...models.values()];
}

function describe(tool: string, input: any): string {
  return tool === 'read_file' ? `Reading ${String(input?.Path ?? '').split(/[\\/]/).pop()}` : 'Working';
}
