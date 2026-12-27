import type { BackendId } from '../types';
import type { RunUsage } from '../usage';

/** What the user can do about an error, for a button next to it. */
export type Fix = 'login' | 'install';
export const fixFor = (e: unknown): Fix | undefined => (!(e instanceof AgentError) ? undefined : e.code === 'auth' ? 'login' : e.code === 'not-found' ? 'install' : undefined);

export type AgentErrorCode = 'not-found' | 'auth' | 'session-missing' | 'cancelled' | 'bad-output' | 'failed';

export class AgentError extends Error {
  constructor(
    message: string,
    readonly code: AgentErrorCode,
  ) {
    super(message);
  }
}

export interface RunRequest {
  prompt: string;
  cwd: string;
  /** Session to continue. */
  resume?: string;
  /** Branch off `resume` instead of appending to it. Ignored when the backend cannot fork. */
  fork?: boolean;
  /** Ask for JSON matching this schema instead of prose. */
  schema?: object;
  onText?: (delta: string) => void;
  onActivity?: (what: string) => void;
  /** Called once per CLI run that reached the model, also when it failed or was stopped. */
  onUsage?: (u: RunUsage) => void;
  signal?: AbortSignal;
}
export interface RunResult {
  text: string;
  json?: unknown;
  sessionId?: string;
}
export interface ModelInfo {
  id: string;
  label: string;
  /** Only where the agent says so. */
  contextWindow?: number;
  /** The efforts this model takes. Undefined when that is not known. */
  efforts?: string[];
}
/** What every agent that is a program needs to know. */
export interface CliOptions {
  bin: string;
  model?: string;
  effort?: string;
  /** What the agent's model list said about this model, if it has been asked. */
  listedEfforts?: string[];
}
export interface Agent {
  readonly id: BackendId;
  readonly canFork: boolean;
  run(req: RunRequest): Promise<RunResult>;
  models(): Promise<ModelInfo[]>;
}
