import type { BackendId } from '../types';

export const EFFORT_LABEL: Record<string, string> = { '': 'Default', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
export const EFFORTS: Record<BackendId, string[]> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh', 'max'],
  copilot: ['low', 'medium', 'high', 'xhigh', 'max'],
  antigravity: ['low', 'medium', 'high', 'xhigh', 'max'],
  grok: ['low', 'medium', 'high', 'xhigh'],
  cursor: ['low', 'medium', 'high', 'xhigh', 'max'],
  openai: ['low', 'medium', 'high', 'xhigh', 'max'],
};

/** Model names can come from a repository's settings, so allow nothing that could pass for an option or a command. */
export const validModel = (name: string) => /^[\w][\w.\-/:@]*(\[[\w.\-=, ]*\])?$/.test(name);
