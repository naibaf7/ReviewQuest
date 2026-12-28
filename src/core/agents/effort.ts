import type { BackendId } from '../types';
import type { ModelInfo } from './types';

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

/** Cheap models that are good enough for reviews, best first. */
const CHEAP = [/muse[ -]ember/i, /gpt-[\d.]+[ -]luna/i, /haiku/i, /flash[ -]lite/i];
/** One of the models an agent offers, so that nothing is suggested that the user cannot choose. */
export function cheapModel(models: ModelInfo[]): string | undefined {
  const plain = models.filter((m) => m.id && !/[:~]|\b(pro|image|preview)\b/i.test(m.id));
  for (const kind of CHEAP) {
    const newest = plain.filter((m) => kind.test(m.id) || kind.test(m.label)).sort((a, b) => b.id.localeCompare(a.id, 'en', { numeric: true }))[0];
    if (newest) return newest.label.replace(/\s*\(.*\)$/, '');
  }
  return undefined;
}

/** Model names can come from a repository's settings, so allow nothing that could pass for an option or a command. */
export const validModel = (name: string) => /^[\w][\w.\-/:@]*(\[[\w.\-=, ]*\])?$/.test(name);
