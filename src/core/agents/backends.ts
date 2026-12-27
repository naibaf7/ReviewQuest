import type { BackendId } from '../types';
import type { Fix } from './types';

export const BACKENDS: BackendId[] = ['claude', 'codex', 'copilot', 'antigravity', 'grok', 'openai'];
export const AGENT_LABEL: Record<BackendId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  copilot: 'GitHub Copilot',
  antigravity: 'Antigravity',
  grok: 'Grok Build',
  openai: 'OpenAI-compatible endpoint',
};

/** The setting may be from before Cursor became Grok Build, or hold anything at all. */
export const toBackend = (setting: string): BackendId => (setting === 'cursor' ? 'grok' : (BACKENDS.find((b) => b === setting) ?? 'claude'));

/** An endpoint is not a program, so there is nothing to install or log in to. */
export const fixLabel = (fix: Fix, id?: string) => (id === 'openai' ? (fix === 'login' ? 'Enter API key' : 'Set up') : fix === 'login' ? 'Log in' : 'Install');
