import type { BackendId } from '../types';
import type { RunUsage } from '../usage';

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
}
export interface Agent {
  readonly id: BackendId;
  readonly canFork: boolean;
  run(req: RunRequest): Promise<RunResult>;
  models(): Promise<ModelInfo[]>;
}
