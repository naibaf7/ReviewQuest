import * as os from 'node:os';
import * as path from 'node:path';
import { emptyFolder, fromOutside } from './folder';
import { insistOnJson, inSchema, tryJson } from './json';
import { classify, stream } from './process';
import type { Agent, CliOptions, ModelInfo, RunRequest, RunResult } from './types';

/** Cursor's own CLI, from before it became Grok Build. Not every team account has access to the new one. */
export class CursorAgent implements Agent {
  readonly id = 'cursor' as const;
  readonly canFork = false;
  constructor(private readonly o: CliOptions) {}

  /**
   * It starts the hooks of its workspace right away, but not those of added folders, so the repository must stay an
   * added one. It also refuses to run without `--trust`, which covers added folders as well; see `env`.
   */
  args(req: RunRequest, workspace: string): string[] {
    const a = ['-p', '--output-format', 'stream-json', '--stream-partial-output', '--mode', 'ask', '--trust', '--workspace', workspace, '--add-dir', req.cwd];
    const model = cursorModel(this.o);
    if (model) a.push('--model', model);
    if (req.resume) a.push('--resume', req.resume);
    return a;
  }
  /** Trust is remembered here instead of in ~/.cursor, so it does not carry over to when the user runs Cursor there. */
  private get env() {
    return { CURSOR_DATA_DIR: path.join(os.homedir(), '.reviewquest', 'cursor') };
  }

  run(req: RunRequest): Promise<RunResult> {
    const prompt = fromOutside(req.cwd, req.schema ? `${req.prompt}\n\nAnswer with ${inSchema(req.schema)}` : req.prompt);
    return insistOnJson({ ...req, prompt }, (r) => this.once(r), 'Cursor');
  }

  private async once(req: RunRequest): Promise<RunResult> {
    let result: any;
    let sessionId: string | undefined;
    let model: string | undefined;
    let streamed = false;
    let afterTool = false;
    let said = '';
    const workspace = await emptyFolder();
    const { code, stderr } = await stream(this.o.bin, this.args(req, workspace), {
      cwd: workspace,
      stdin: req.prompt,
      env: this.env,
      signal: req.signal,
      onLine: (line) => {
        let m: any;
        try {
          m = JSON.parse(line);
        } catch {
          return;
        }
        sessionId = m.session_id ?? sessionId;
        if (m.type === 'system' && m.subtype === 'init') model = m.model;
        else if (m.type === 'result') result = m;
        // Pieces carry a timestamp and no model_call_id. The other assistant messages repeat text already sent.
        else if (m.type === 'assistant' && m.timestamp_ms && !m.model_call_id) {
          const text = (m.message?.content ?? []).map((c: any) => c.text ?? '').join('');
          if (!text) return;
          req.onText?.(afterTool && streamed ? `\n\n${text}` : text);
          said = afterTool ? text : said + text;
          streamed = true;
          afterTool = false;
        } else if (m.type === 'tool_call' && m.subtype === 'started') {
          afterTool = true;
          req.onActivity?.(describe(m.tool_call));
        }
      },
    }).finally(() => {
      if (!result && !streamed) return; // never reached the model
      const u = result?.usage;
      req.onUsage?.({
        sessionId,
        model: this.o.model || model,
        tokens: u && { input: u.inputTokens ?? 0, cacheWrite: u.cacheWriteTokens ?? 0, cacheRead: u.cacheReadTokens ?? 0, output: u.outputTokens ?? 0 },
      });
    });
    if (!result) throw classify(stderr || `The Cursor CLI exited with code ${code}`);
    if (result.is_error || result.subtype !== 'success') throw classify(result.result || stderr);
    const text: string = result.result ?? '';
    // The result also holds what was said between tool calls, so look at the last part first.
    return { text, sessionId, json: req.schema && (tryJson(said) ?? tryJson(text)) };
  }

  async models(): Promise<ModelInfo[]> {
    const lines: string[] = [];
    const { code, stderr } = await stream(this.o.bin, ['--list-models'], { cwd: os.homedir(), onLine: (l) => lines.push(l), idleMs: 30_000 });
    if (code !== 0) throw classify(stderr || lines.join('\n'));
    return parseCursorModels(lines);
  }
}

/** "max" is left out: some models carry it as part of their name (…-codex-max), so it cannot be read as an effort. */
const SUFFIXES = ['low', 'medium', 'high', 'xhigh'];

/** Some models are listed once per effort: gpt-5, gpt-5-high, and with a speed suffix gpt-5-high-fast. */
const variant = (model: string, effort: string) => (model.endsWith('-fast') ? `${model.slice(0, -5)}-${effort}-fast` : `${model}-${effort}`);

/** Lines look like "gpt-5 - GPT-5 (current)". Variants for an effort are folded into their model. */
export function parseCursorModels(lines: string[]): ModelInfo[] {
  const names = new Map<string, string>();
  for (const raw of lines) {
    const m = /^\s*(?:[*•-]\s+)?([a-z0-9][\w.\-/]*)\s+-\s+(.+?)\s*$/i.exec(raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''));
    if (m) names.set(m[1], m[2].replace(/\s*\((?:current|default)(?:, default)?\)$/, ''));
  }
  const folded = new Set<string>();
  const efforts = new Map<string, string[]>();
  for (const id of names.keys()) {
    const listed = SUFFIXES.filter((e) => names.has(variant(id, e)));
    if (listed.length) efforts.set(id, listed);
    for (const e of listed) folded.add(variant(id, e));
  }
  return [
    { id: '', label: 'Default (whatever Cursor is set to)', efforts: [] }, // effort is part of the model's name
    ...[...names].filter(([id]) => !folded.has(id)).map(([id, label]) => ({ id, label, ...(id === 'auto' ? { efforts: [] } : efforts.has(id) ? { efforts: efforts.get(id) } : {}) })),
  ];
}

/** There is no option for effort; it goes into the model argument. */
export function cursorModel({ model, effort, listedEfforts }: Omit<CliOptions, 'bin'>): string | undefined {
  if (!model || !effort || model === 'auto' || model.includes('[')) return model;
  return listedEfforts?.includes(effort) ? variant(model, effort) : `${model}[effort=${effort}]`;
}

function describe(call: any): string {
  const kind = Object.keys(call ?? {}).find((k) => /ToolCall$/.test(k)) ?? '';
  const args = call?.[kind]?.args ?? {};
  if (/read/i.test(kind)) return `Reading ${String(args.path ?? '').split(/[\\/]/).pop()}`;
  if (/grep|glob|search/i.test(kind)) return `Searching for ${String(args.pattern ?? args.query ?? args.globPattern ?? '').slice(0, 40)}`;
  return 'Working';
}
