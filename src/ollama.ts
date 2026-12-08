/**
 * Local models through Ollama (https://ollama.com): one structured call — a
 * system prompt and a user prompt in, JSON matching a schema out. Used by the
 * Messenger so WhatsApp triage, drafts and Teams replies run on this Mac.
 *
 * Env: OLLAMA_HOST (http://127.0.0.1:11434), OLLAMA_MODEL (DEFAULT_OLLAMA_MODEL).
 */

export const DEFAULT_OLLAMA_MODEL = 'qwen3:14b';
export const ollamaHost = () => (process.env.OLLAMA_HOST ?? 'http://127.0.0.1:11434').replace(/\/$/, '');

/** Ollama's grammar follows the schema's shape but not every limit: clip strings and arrays to fit. */
export function fitSchema(value: unknown, schema: Record<string, any>): unknown {
  if (schema.type === 'string' && typeof value === 'string') return schema.maxLength ? value.slice(0, schema.maxLength) : value;
  if (schema.type === 'array' && Array.isArray(value)) {
    const items = schema.maxItems ? value.slice(0, schema.maxItems) : value;
    return schema.items ? items.map((v) => fitSchema(v, schema.items)) : items;
  }
  if (schema.type === 'object' && value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = schema.properties?.[k] ? fitSchema(v, schema.properties[k]) : v;
    for (const k of schema.required ?? []) if (!(k in out)) throw new Error(`ollama: answer is missing "${k}"`);
    return out;
  }
  return value;
}

/** One structured call to a local model. `think: false` — these are short judgements, speed matters more. */
export function ollamaJson<T>(schema: object, opts: { model?: () => string | undefined; timeoutMs?: number } = {}): (system: string, prompt: string) => Promise<T> {
  return async (system, prompt) => {
    const model = opts.model?.() || process.env.OLLAMA_MODEL || DEFAULT_OLLAMA_MODEL;
    let res: Response;
    try {
      res = await fetch(`${ollamaHost()}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
        body: JSON.stringify({
          model,
          stream: false,
          think: false,
          format: schema,
          keep_alive: '30m',
          options: { temperature: 0.2 },
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: prompt },
          ],
        }),
      });
    } catch (err) {
      throw new Error(`ollama not reachable at ${ollamaHost()} — start it with \`ollama serve\` (${err instanceof Error ? err.message : err})`);
    }
    const body = (await res.json().catch(() => ({}))) as { error?: string; message?: { content?: string } };
    if (!res.ok || body.error) throw new Error(`ollama ${model}: ${body.error ?? `HTTP ${res.status}`}${res.status === 404 ? ` — run \`ollama pull ${model}\`` : ''}`);
    try {
      return fitSchema(JSON.parse(body.message?.content ?? ''), schema as Record<string, any>) as T;
    } catch (err) {
      throw new Error(`ollama ${model}: not valid JSON — ${err instanceof Error ? err.message : err}`);
    }
  };
}

/** Models pulled into Ollama, for the Settings picker; empty when Ollama isn't running. */
export async function ollamaModels(): Promise<string[]> {
  try {
    const r = await fetch(`${ollamaHost()}/api/tags`, { signal: AbortSignal.timeout(2000) });
    const j = (await r.json()) as { models?: Array<{ name: string }> };
    return (j.models ?? []).map((m) => m.name).sort();
  } catch {
    return [];
  }
}

/** Claude Code model names (aliases or ids) — not Ollama models. */
export const CLAUDE_ALIASES = /^(opus|sonnet|haiku|default|claude-.*)(\[1m\])?$/i;
