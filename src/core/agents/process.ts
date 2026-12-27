import { spawn } from 'node:child_process';
import { AgentError } from './types';

const IDLE_MS = 5 * 60_000;

export interface StreamOptions {
  cwd: string;
  stdin?: string;
  env?: Record<string, string>;
  signal?: AbortSignal;
  onLine: (line: string) => void;
  idleMs?: number;
}

/**
 * Quote one argument for cmd.exe, which Node leaves to the caller. Inside double quotes only these characters
 * keep a special meaning, and none of them can be escaped reliably, so refuse them.
 */
export function cmdQuote(arg: string): string {
  if (/["%!\r\n]/.test(arg)) throw new AgentError(`Windows cannot pass this safely to the agent: ${arg.slice(0, 80)}`, 'failed');
  // A trailing backslash would escape the closing quote.
  return `"${arg.replace(/\\+$/, '$&$&')}"`;
}

/** Run a CLI and hand over stdout line by line. Resolves with the exit code and stderr. */
export function stream(bin: string, args: string[], o: StreamOptions): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(new AgentError('Cancelled', 'cancelled'));
    const env = { ...process.env, ...o.env };
    // Set when the editor itself was launched from a Claude Code shell; it makes the CLI refuse to nest.
    delete env.CLAUDECODE;
    const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
    const child = spawn(shell ? cmdQuote(bin) : bin, shell ? args.map(cmdQuote) : args, { cwd: o.cwd, env, shell, windowsHide: true });

    let stderr = '';
    let buffer = '';
    let settled = false;
    let idle: NodeJS.Timeout;
    const kill = () => {
      child.kill('SIGTERM');
      setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), 3000).unref();
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(idle);
      o.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => {
      kill();
      finish(() => reject(new AgentError('Cancelled', 'cancelled')));
    };
    const touch = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        kill();
        finish(() => reject(new AgentError('The agent stopped responding.', 'failed')));
      }, o.idleMs ?? IDLE_MS);
    };
    o.signal?.addEventListener('abort', onAbort);
    touch();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      if (settled) return;
      touch();
      buffer += d;
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const l of lines) if (l.trim()) o.onLine(l);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => (stderr = (stderr + d).slice(-8000)));
    child.on('error', (e: NodeJS.ErrnoException) =>
      finish(() => reject(new AgentError(e.code === 'ENOENT' ? `Could not start ${bin}` : e.message, e.code === 'ENOENT' ? 'not-found' : 'failed'))),
    );
    child.on('close', (code) => {
      if (!settled && buffer.trim()) o.onLine(buffer);
      finish(() => resolve({ code, stderr }));
    });
    child.stdin.on('error', () => {}); // the CLI may exit before reading everything; the exit code tells the story
    child.stdin.end(o.stdin ?? '');
  });
}

export function classify(message: string): AgentError {
  const m = message.trim().replace(/^Error:\s*/, '') || 'The agent failed without an error message.';
  if (/no (conversation|session|rollout) found|no session, task, or name matched|(session|conversation|chat) .*not found|unknown (chat|session)/i.test(m)) return new AgentError(m, 'session-missing');
  if (/not logged in|no authentication information|authentication failed|not signed in|not authenticated|authentication required|please run \/login|invalid api key|oauth token|unauthenticated|\b401\b/i.test(m)) return new AgentError(m, 'auth');
  if (/unexpected argument|unknown option|flag provided but not defined/i.test(m)) return new AgentError(`${m.split('\n')[0]}\nThis version of the agent may be too old for ReviewQuest. Update it and try again.`, 'failed');
  return new AgentError(m, 'failed');
}
