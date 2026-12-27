import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Tokens } from '../usage';
import { insistOnJson, inSchema, tryJson } from './json';
import { describeTool, TOOLS, useTool } from './repo-tools';
import { AgentError, type Agent, type ModelInfo, type RunRequest, type RunResult } from './types';

export interface EndpointOptions {
  /** Up to and including the version, such as https://api.openai.com/v1 */
  url: string;
  model: string;
  effort?: string;
  contextWindow?: number;
  key: () => Promise<string | undefined>;
  /** Where conversations are kept. The server remembers nothing. */
  sessions?: string;
}

interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
interface Message {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
}
interface Reply {
  text: string;
  reasoning: string;
  calls: ToolCall[];
  usage?: any;
  cutOff: boolean;
}

const STEPS = 40;
const IDLE_MS = 15 * 60_000; // a model on the user's own computer can take minutes to read a large change
const KEEP_MS = 60 * 24 * 3600_000;
type Optional = 'stream_options' | 'response_format' | 'tools';
/** What servers turned out not to accept, so it is only tried once. */
const refused = new Map<string, Set<Optional>>();

/** People paste all sorts of forms of the address. Undefined when it is not one. */
export function cleanUrl(text: string): string | undefined {
  try {
    const u = new URL(text.trim());
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return undefined;
    return (u.origin + u.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|completions|responses|models)$/, '')) + u.search;
  } catch {
    return undefined;
  }
}

/** The review agent for servers that speak OpenAI's chat completions and have no program of their own. */
export class EndpointAgent implements Agent {
  readonly id = 'openai' as const;
  readonly canFork = true;
  private readonly dir: string;
  private readonly refused: Set<Optional>;
  constructor(private readonly o: EndpointOptions) {
    this.dir = o.sessions ?? path.join(os.homedir(), '.reviewquest', 'sessions');
    const key = `${o.url} ${o.model}`;
    this.refused = refused.get(key) ?? new Set();
    refused.set(key, this.refused);
  }

  run(req: RunRequest): Promise<RunResult> {
    return insistOnJson(req, (r) => this.once(r, r !== req), 'The model');
  }

  private async once(req: RunRequest, repair: boolean): Promise<RunResult> {
    const past = req.resume ? await this.load(req.resume) : [];
    const sessionId = req.resume && !req.fork ? req.resume : randomUUID();
    const prompt = req.schema && !repair ? `${req.prompt}\n\nLook up what you need with the tools first. Then answer with ${inSchema(req.schema)}` : req.prompt;
    const messages: Message[] = [...past, { role: 'user', content: prompt }];
    const calls: Tokens[] = [];
    let cost: number | undefined;
    let text = '';
    let reached = false;
    try {
      for (let step = 0; ; step++) {
        const reply = await this.ask(messages, { req, final: step >= STEPS, repair, quiet: !!req.schema, separate: step > 0 });
        reached = true;
        if (reply.usage) calls.push(toTokens(reply.usage));
        if (typeof reply.usage?.cost === 'number') cost = (cost ?? 0) + reply.usage.cost;
        this.checkRead(messages, reply.usage);
        if (!reply.calls.length || step >= STEPS) {
          text = reply.text.trim();
          if (reply.cutOff && (req.schema || !text)) throw new AgentError('The reply was cut off, because the model reached its limit for output or context. Try a model or server setting with a larger one.', 'failed');
          break;
        }
        messages.push({ role: 'assistant', content: reply.text, tool_calls: reply.calls, ...(reply.reasoning && { reasoning_content: reply.reasoning }) });
        for (const c of reply.calls) {
          const a = tryJson(c.function.arguments || '{}');
          req.onActivity?.(describeTool(c.function.name, a));
          messages.push({ role: 'tool', tool_call_id: c.id, content: await useTool(req.cwd, c.function.name, a) });
        }
        if (req.signal?.aborted) throw new AgentError('Cancelled', 'cancelled');
      }
    } finally {
      if (reached) {
        const last = calls.at(-1);
        const used = last && last.input + last.cacheRead + last.output;
        const window = this.o.contextWindow;
        req.onUsage?.({ sessionId, model: this.o.model, tokens: calls.length ? calls.reduce(add) : undefined, costUsd: cost, contextWindow: window, context: used && window ? { used, window } : undefined });
      }
    }
    if (!text) throw new AgentError('The model sent an empty reply.', 'failed');
    // Files it looked at are left out. It can open them again, and they would fill up the context.
    await this.save(sessionId, [...past, { role: 'user', content: prompt }, { role: 'assistant', content: text }]);
    return { text, sessionId, json: req.schema && tryJson(text) };
  }

  /** One request. Leaves out what the server does not accept and tries again. */
  private async ask(messages: Message[], o: { req: RunRequest; final: boolean; repair: boolean; quiet: boolean; separate: boolean }): Promise<Reply> {
    for (let attempt = 0; ; attempt++) {
      const tools = !o.repair && !this.refused.has('tools');
      const body: Record<string, unknown> = { model: this.o.model, messages, stream: true };
      if (!this.refused.has('stream_options')) body.stream_options = { include_usage: true };
      if (this.o.effort) body.reasoning_effort = this.o.effort;
      if (tools) Object.assign(body, { tools: TOOLS, tool_choice: o.final ? 'none' : 'auto' });
      // Many servers cannot combine a fixed format with tools, so it is only asked for when plain words were not enough.
      const format = o.repair && !!o.req.schema && !this.refused.has('response_format');
      if (format) body.response_format = { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: o.req.schema } };
      const reply: Reply = { text: '', reasoning: '', calls: [], cutOff: false };
      let begun = false;
      const res = await this.http('POST', '/chat/completions', body, o.req.signal, (event) => {
        if (event.error) throw new AgentError(messageOf(event.error) || 'The server reported an error.', 'failed');
        if (event.usage) reply.usage = event.usage;
        const choice = event.choices?.[0];
        const d = choice?.delta ?? choice?.message;
        if (choice?.finish_reason === 'length') reply.cutOff = true;
        if (typeof d?.reasoning_content === 'string') reply.reasoning += d.reasoning_content;
        if (typeof d?.content === 'string' && d.content) {
          reply.text += d.content;
          if (!o.quiet) o.req.onText?.((o.separate && !begun ? '\n\n' : '') + d.content);
          begun = true;
        }
        (d?.tool_calls ?? []).forEach((c: any, i: number) => {
          const at = c.index ?? (c.id ? reply.calls.length : i);
          const call = (reply.calls[at] ??= { id: c.id || `call_${randomUUID().slice(0, 8)}`, type: 'function', function: { name: '', arguments: '' } });
          if (c.function?.name) call.function.name = c.function.name;
          const args = c.function?.arguments;
          call.function.arguments += typeof args === 'string' ? args : args ? JSON.stringify(args) : '';
        });
      });
      if (res.ok) {
        reply.calls = reply.calls.filter(Boolean);
        return reply;
      }
      if (res.status === 400 || res.status === 422 || res.status === 500) {
        const drop = ([['stream_options', /stream_options/i, 'stream_options' in body], ['response_format', /response_format|json_schema|schema|grammar/i, format], ['tools', /\btools?\b|tool[_ -]?choice|function.?call/i, tools]] as const).find(([, about, sent]) => sent && about.test(res.error));
        if (drop) {
          this.refused.add(drop[0]);
          continue;
        }
      }
      if ([429, 502, 503].includes(res.status) && attempt < 2) {
        await pause(Math.min(30, res.retryAfter ?? 2 * (attempt + 1)) * 1000, o.req.signal);
        continue;
      }
      throw this.problem(res.status, res.error);
    }
  }

  /** Ollama drops the start of a prompt that does not fit and answers anyway. Text is about 3 to 6 characters per token, never 12. */
  private checkRead(messages: Message[], usage: any) {
    const sent = messages.reduce((n, m) => n + m.content.length, 0);
    const read = usage?.prompt_tokens;
    if (!read || sent < 20_000 || sent / read < 12) return;
    throw new AgentError(`The server only read part of the request (${read} tokens of roughly ${Math.round(sent / 4000)}k), because its context is too small. Raise the context length on the server (for Ollama, OLLAMA_CONTEXT_LENGTH), or lower "reviewquest.diffBudget" in the settings.`, 'failed');
  }

  private problem(status: number, error: string): AgentError {
    const said = error ? `: ${error}` : '';
    if (status === 401 || status === 403) return new AgentError(`The server did not accept the API key${said}`, 'auth');
    if (status === 404) return new AgentError(`The server does not know this address or model (${this.o.url}, ${this.o.model || 'no model'})${said}`, 'failed');
    return new AgentError(`The server answered with an error (${status})${said}`, 'failed');
  }

  /** Not fetch: that gives up after five minutes without an answer. Redirects are not followed, so the key stays with its server. */
  private async http(method: string, route: string, body: unknown, signal: AbortSignal | undefined, onEvent: (e: any) => void, idleMs = IDLE_MS): Promise<{ ok: boolean; status: number; error: string; retryAfter?: number }> {
    if (signal?.aborted) throw new AgentError('Cancelled', 'cancelled');
    const url = new URL(this.o.url);
    url.pathname = url.pathname.replace(/\/$/, '') + route;
    const key = await this.o.key();
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const fail = (e: unknown) => {
        r.destroy();
        reject(e instanceof AgentError ? e : signal?.aborted ? new AgentError('Cancelled', 'cancelled') : new AgentError(`Could not reach ${url.host}: ${(e as Error).message || (e as NodeJS.ErrnoException).code}`, 'failed'));
      };
      const r = (url.protocol === 'https:' ? https : http).request(url, {
        method,
        signal,
        headers: { accept: 'text/event-stream, application/json', ...(payload && { 'content-type': 'application/json', 'content-length': payload.length }), ...(key && { authorization: `Bearer ${key}` }) },
      });
      r.setTimeout(idleMs, () => fail(new AgentError('The server stopped responding.', 'failed')));
      r.on('error', fail);
      r.on('response', (res) => {
        const status = res.statusCode ?? 0;
        const ok = status >= 200 && status < 300;
        const live = ok && /event-stream/i.test(res.headers['content-type'] ?? '');
        let buffer = '';
        const take = (line: string) => {
          const data = /^data:\s?(.*)$/.exec(line.trimEnd())?.[1];
          if (!data || data === '[DONE]') return;
          let event: any;
          try {
            event = JSON.parse(data);
          } catch {
            return;
          }
          onEvent(event);
        };
        res.setEncoding('utf8');
        res.on('error', fail);
        res.on('data', (d: string) => {
          buffer += d;
          if (!live) return;
          const lines = buffer.split('\n');
          buffer = lines.pop()!;
          try {
            lines.forEach(take);
          } catch (e) {
            fail(e);
          }
        });
        res.on('end', () => {
          try {
            if (live) take(buffer);
            else if (ok) onEvent(JSON.parse(buffer)); // a server that does not stream
          } catch (e) {
            return fail(e instanceof AgentError ? e : new AgentError('The server did not answer like an OpenAI-compatible API. Check the address; it usually ends in /v1.', 'failed'));
          }
          resolve({ ok, status, error: ok ? '' : messageOf(parse(buffer)?.error ?? parse(buffer)) || buffer.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300), retryAfter: Number(res.headers['retry-after']) || undefined });
        });
      });
      r.end(payload);
    });
  }

  async models(): Promise<ModelInfo[]> {
    let list: any;
    const res = await this.http('GET', '/models', undefined, undefined, (e) => (list = e), 30_000);
    if (!res.ok) throw this.problem(res.status, res.error);
    const all: any[] = Array.isArray(list) ? list : (list?.data ?? list?.models ?? []);
    return all
      .filter((m) => typeof m?.id === 'string')
      .map((m) => ({ id: m.id as string, label: m.id as string, contextWindow: Number(m.context_length ?? m.context_window ?? m.max_model_len ?? m.max_context_length) || undefined }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  private file(id: string) {
    if (!/^[\w-]+$/.test(id)) throw new AgentError('Unknown session', 'session-missing');
    return path.join(this.dir, `${id}.json`);
  }
  private async load(id: string): Promise<Message[]> {
    try {
      return JSON.parse(await fs.readFile(this.file(id), 'utf8'));
    } catch {
      throw new AgentError('Unknown session', 'session-missing');
    }
  }
  private async save(id: string, messages: Message[]) {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const file = this.file(id);
    await fs.writeFile(`${file}.tmp`, JSON.stringify(messages), { mode: 0o600 });
    await fs.rename(`${file}.tmp`, file);
    for (const n of await fs.readdir(this.dir)) {
      const old = path.join(this.dir, n);
      const age = await fs.stat(old).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > KEEP_MS) await fs.rm(old, { force: true });
    }
  }
}

const messageOf = (e: any): string => (typeof e === 'string' ? e : typeof e?.message === 'string' ? e.message : typeof e?.detail === 'string' ? e.detail : '');
function parse(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
function toTokens(u: any): Tokens {
  const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
  return { input: Math.max(0, (u.prompt_tokens ?? 0) - cached), cacheWrite: 0, cacheRead: cached, output: u.completion_tokens ?? 0 };
}
const add = (a: Tokens, b: Tokens): Tokens => ({ input: a.input + b.input, cacheWrite: 0, cacheRead: a.cacheRead + b.cacheRead, output: a.output + b.output });
const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), reject(new AgentError('Cancelled', 'cancelled'))), { once: true });
  });
