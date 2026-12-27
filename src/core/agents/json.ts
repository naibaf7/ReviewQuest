import { AgentError, type RunRequest, type RunResult } from './types';

/** Pull the first complete JSON object out of a model reply that may wrap it in prose or a code fence. */
export function extractJson(text: string): unknown {
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inString) {
        if (c === '\\') i++;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          break;
        }
      }
    }
  }
  throw new Error('No JSON object found');
}

export function tryJson(text: string): unknown {
  try {
    return extractJson(text);
  } catch {
    return undefined;
  }
}

/** Whether a value has what the top level of a schema asks for. Servers that do not enforce schemas leave things out. */
function fits(value: unknown, schema: object): boolean {
  const { required = [], properties = {} } = schema as { required?: string[]; properties?: Record<string, { type?: string }> };
  if (typeof value !== 'object' || !value) return false;
  return required.every((k) => k in value && (properties[k]?.type !== 'array' || Array.isArray((value as Record<string, unknown>)[k])));
}

export const inSchema = (schema: object) => `one JSON object and nothing else: no prose, no code fence. It must match this JSON Schema:\n${JSON.stringify(schema)}`;

/** For agents that cannot be held to a schema, or not always: ask once more in the same session if the reply does not fit. */
export async function insistOnJson(req: RunRequest, once: (r: RunRequest) => Promise<RunResult>, name: string): Promise<RunResult> {
  const first = await once(req);
  if (!req.schema || fits(first.json, req.schema)) return first;
  const again = await once({ ...req, resume: first.sessionId ?? req.resume, fork: false, onText: undefined, prompt: `Your last reply was not in the right form. Send the same answer again as ${inSchema(req.schema)}` });
  if (!fits(again.json, req.schema)) throw new AgentError(`${name} did not return valid JSON.`, 'bad-output');
  return again;
}
