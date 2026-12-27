import { totalTokens, type PlanLimit, type RunUsage, type Tokens } from '../usage';
import { classify, stream } from './process';
import type { RunRequest } from './types';

export interface MessagesRun {
  bin: string;
  args: string[];
  stdin?: string;
  env?: Record<string, string>;
  /** `session`: the reported cost includes everything before a resume. `run`: it covers this run only. */
  cost: 'session' | 'run';
  /** What to show while a tool runs. */
  describe: (tool: string, input: any) => string;
}
export interface MessagesResult {
  text: string;
  structured?: unknown;
  /** The last thing the agent said, also when the CLI did not accept it as an answer. */
  said: string;
  sessionId?: string;
  /** The run worked, but the reply was not the JSON that was asked for. */
  badJson: boolean;
}

/** Run a CLI that reports in Claude Code's stream-json format, which Grok Build speaks too. */
export async function runMessages(o: MessagesRun, req: RunRequest): Promise<MessagesResult> {
  let result: any;
  let sessionId: string | undefined;
  let streamed = false;
  let said = '';
  let model: string | undefined;
  let limits: PlanLimit[] | undefined;
  let last: Tokens | undefined;
  const calls: Tokens[] = [];
  const report = () => {
    if (!req.onUsage) return;
    const tokens = result?.usage ? toTokens(result.usage) : calls.length ? calls.reduce(add) : undefined;
    if (tokens ? !hasAny(tokens) : !!result || !streamed) return; // never reached the model
    const usage: RunUsage = { tokens, sessionId, model, limits };
    if (o.cost === 'session') usage.sessionCostUsd = result?.total_cost_usd;
    else if (result?.total_cost_usd) usage.costUsd = result.total_cost_usd; // 0 means the price is not known
    const window = result?.modelUsage?.[model ?? '']?.contextWindow;
    if (window) usage.contextWindow = window;
    // The last request held the whole conversation, so together with its reply it is what the context now contains.
    // A run of a single request can stand in for that where requests are not reported one by one.
    const final = last ?? (result?.num_turns === 1 ? tokens : undefined);
    if (window && final) usage.context = { used: totalTokens(final), window };
    req.onUsage(usage);
  };
  const { code, stderr } = await stream(o.bin, o.args, {
    cwd: req.cwd,
    stdin: o.stdin,
    env: o.env,
    signal: req.signal,
    onLine: (line) => {
      let m: any;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      sessionId = m.session_id || sessionId;
      if (m.type === 'result') result = m;
      if (m.type === 'system' && m.subtype === 'init') model = m.model;
      if (m.type === 'rate_limit_event') limits = toLimits(m.rate_limit_info) ?? limits;
      if (m.parent_tool_use_id) return;
      if (m.type === 'stream_event') {
        const d = m.event?.delta;
        if (m.event?.type === 'message_delta' && m.event.usage) {
          const t = toTokens(m.event.usage);
          if (hasAny(t)) calls.push((last = t));
        }
        if (d?.type === 'text_delta') {
          streamed = true;
          req.onText?.(d.text);
        } else if (m.event?.type === 'content_block_start' && m.event.content_block?.type === 'text' && streamed) {
          req.onText?.('\n\n'); // a new text block after a tool call
        }
      } else if (m.type === 'assistant') {
        for (const b of m.message?.content ?? []) {
          if (b.type === 'tool_use') req.onActivity?.(o.describe(b.name, b.input));
          else if (b.type === 'text' && b.text) said = b.text;
        }
      }
    },
  }).finally(report);
  if (!result) throw classify(stderr || `${o.bin} exited with code ${code}`);
  const badJson = result.subtype === 'error_max_structured_output_retries';
  if (!badJson && (result.is_error || result.subtype !== 'success')) throw classify([result.result, ...(result.errors ?? []), stderr].filter(Boolean).join('\n') || result.subtype);
  return { text: result.result ?? '', structured: result.structured_output ?? undefined, said, sessionId, badJson };
}

const toTokens = (u: any): Tokens => ({
  input: u.input_tokens ?? 0,
  cacheWrite: u.cache_creation_input_tokens ?? 0,
  cacheRead: u.cache_read_input_tokens ?? 0,
  output: u.output_tokens ?? 0,
});
const hasAny = (t: Tokens) => Object.values(t).some(Boolean);
const add = (a: Tokens, b: Tokens): Tokens => ({ input: a.input + b.input, cacheWrite: a.cacheWrite + b.cacheWrite, cacheRead: a.cacheRead + b.cacheRead, output: a.output + b.output });

/** Only sent for subscriptions; API keys have no such windows. */
function toLimits(info: any): PlanLimit[] | undefined {
  const names: Record<string, string> = { five_hour: '5-hour limit', seven_day: 'Weekly limit' };
  const found = Object.entries<any>(info?.unifiedWindows ?? {})
    .filter(([k, w]) => names[k] && typeof w?.utilization === 'number')
    .map(([k, w]) => ({ name: names[k], used: w.utilization, resetsAt: w.resetsAt }));
  return found.length ? found : undefined;
}
