import type { BackendId } from './types';

export interface Tokens {
  /** Input that was not served from the cache. */
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}
export interface PlanLimit {
  name: string;
  /** 0 to 1. */
  used: number;
  /** Seconds since 1970. */
  resetsAt?: number;
}
export interface ContextFill {
  used: number;
  window: number;
}

/** What one agent run reports about itself. Only tokens are common to all backends. */
export interface RunUsage {
  /** Undefined when the CLI ran but did not say what it used. */
  tokens?: Tokens;
  /** Instead of `tokens`, from agents that count everything in the session so far, also before a resume or fork. */
  sessionTokens?: Tokens;
  sessionId?: string;
  model?: string;
  /** Running total for the session, including everything before a resume or fork. */
  sessionCostUsd?: number;
  /** Cost of this run alone, for a CLI that does not keep a session total. */
  costUsd?: number;
  contextWindow?: number;
  context?: ContextFill;
  limits?: PlanLimit[];
}

export interface ModelUsage extends Tokens {
  /** A BackendId, or `cursor` in reviews from before Cursor became Grok Build. */
  backend: string;
  runs: number;
  costUsd?: number;
}
/** Usage of a whole review, across rounds. */
export interface UsageLog {
  models: Record<string, ModelUsage>;
  /** Runs whose usage is unknown, such as ones that were stopped. */
  unreported: number;
  /** Last known totals and context fill per agent session. */
  sessions: Record<string, { costUsd?: number; tokens?: Tokens; context?: ContextFill }>;
}

export const newUsage = (): UsageLog => ({ models: {}, unreported: 0, sessions: {} });
export const totalTokens = (t: Tokens) => t.input + t.cacheWrite + t.cacheRead + t.output;

const minus = (a: Tokens, b?: Tokens): Tokens => (b ? { input: Math.max(0, a.input - b.input), cacheWrite: Math.max(0, a.cacheWrite - b.cacheWrite), cacheRead: Math.max(0, a.cacheRead - b.cacheRead), output: Math.max(0, a.output - b.output) } : a);

export function addUsage(log: UsageLog, backend: BackendId, u: RunUsage, resumed?: string) {
  if (u.sessionId) {
    const s = (log.sessions[u.sessionId] ??= {});
    if (u.context) s.context = u.context;
  }
  const tokens = u.tokens ?? (u.sessionTokens && minus(u.sessionTokens, (resumed && log.sessions[resumed]?.tokens) || undefined));
  if (u.sessionTokens && u.sessionId) log.sessions[u.sessionId].tokens = u.sessionTokens;
  if (!tokens) {
    log.unreported++;
    return;
  }
  const name = u.model || 'default model';
  const m = (log.models[`${backend}:${name}`] ??= { backend, runs: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0 });
  m.runs++;
  for (const k of ['input', 'cacheWrite', 'cacheRead', 'output'] as const) m[k] += tokens[k];
  if (u.costUsd !== undefined) m.costUsd = (m.costUsd ?? 0) + u.costUsd;
  if (u.sessionCostUsd !== undefined) {
    // A resumed or forked session starts from its parent's total, which has been counted already.
    const before = (resumed && log.sessions[resumed]?.costUsd) || 0;
    m.costUsd = (m.costUsd ?? 0) + Math.max(0, u.sessionCostUsd - before);
    if (u.sessionId) log.sessions[u.sessionId].costUsd = u.sessionCostUsd;
  }
}
