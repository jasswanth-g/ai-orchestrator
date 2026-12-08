import { readFileSync } from 'node:fs';

/**
 * Handling one Teams notification takes three steps:
 *
 *   1. fetch  — headless Claude Code with the claude.ai Microsoft 365 connector
 *               (the only way in to Teams here): find the chat behind the
 *               notification and read its last few messages. Tool calls only.
 *   2. decide — the user's notes are searched in code, then the Messenger's model
 *               (local Ollama by default) says whether it can answer and writes
 *               the reply or a draft. It sees only the text we pass.
 *   3. send   — only when the code has checked it's a 1:1 with someone on the
 *               auto-reply list and the answer is confident: Claude Code posts
 *               exactly that text. A PreToolUse hook (guard.ts) blocks any other send.
 *
 * Claude runs in `dontAsk` mode with an allow list; the user's local MCP servers
 * (todo-brain, WhatsApp) are removed from the session.
 */

const M365 = 'mcp__claude_ai_Microsoft_365__';
const READ_TOOLS = ['teams_list_chats', 'chat_message_search', 'read_resource', 'get_me'].map((t) => M365 + t);
const SEND_TOOL = `${M365}teams_send_chat_message`;
const GUARD = new URL('./guard.ts', import.meta.url).pathname;
/** The user's own MCP servers: not for these sessions. */
const LOCAL_SERVERS = ['mcp__todo-brain', 'mcp__whatsapp'];

export interface Fetched {
  chatId: string;
  chatType: 'oneOnOne' | 'group' | 'meeting' | 'unknown';
  /** The other person's display name (1:1). */
  person: string;
  /** The last few messages, oldest first, ending with the new one. */
  recent: Array<{ from: string; text: string }>;
}

export interface Decision {
  canAnswer: boolean;
  confidence: 'high' | 'medium' | 'low';
  /** A reply to send when canAnswer, else a draft for the user. Never empty. */
  reply: string;
  /** Why it can / can't answer, one line. */
  why: string;
  /** The notes it used, by title. */
  sources: string[];
}

export type ReadResult = Fetched & Decision;

export const FETCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['chatId', 'chatType', 'person', 'recent'],
  properties: {
    chatId: { type: 'string' },
    chatType: { type: 'string', enum: ['oneOnOne', 'group', 'meeting', 'unknown'] },
    person: { type: 'string' },
    recent: { type: 'array', maxItems: 8, items: { type: 'object', additionalProperties: false, required: ['from', 'text'], properties: { from: { type: 'string' }, text: { type: 'string', maxLength: 500 } } } },
  },
};

export const DECISION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['canAnswer', 'confidence', 'reply', 'why', 'sources'],
  properties: {
    canAnswer: { type: 'boolean' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    reply: { type: 'string', minLength: 1, maxLength: 1500 },
    why: { type: 'string', maxLength: 300 },
    sources: { type: 'array', maxItems: 6, items: { type: 'string' } },
  },
};

const FETCH_PROMPT = `Find the Microsoft Teams chat a notification came from and read it. Don't answer or send anything.
1. teams_list_chats: find the chat (chatId, chatType; for a 1:1, the other person's display name).
2. Only for a 1:1 (oneOnOne): read its last 6 messages with read_resource. For other chats, recent = just the notification text.
recent: oldest first, ending with the new message; "You" for the signed-in user's own messages. Return the JSON only.`;

/** Default decide prompt; the dashboard can edit it (ResponderOptions.prompt). */
const DECIDE_PROMPT = readFileSync(new URL('../../prompts/teams-reply.md', import.meta.url), 'utf8');

interface Spawned {
  structured_output?: unknown;
  is_error?: boolean;
  result?: string;
}

async function run(args: string[], env: Record<string, string> = {}, timeoutMs = 180_000): Promise<Spawned> {
  const proc = Bun.spawn(['claude', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', cwd: process.env.TMPDIR ?? '/tmp', env: { ...process.env, ...env } });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  clearTimeout(timer);
  await proc.exited;
  try {
    return JSON.parse(out) as Spawned;
  } catch {
    throw new Error(`claude -p failed: ${(err || out).trim().slice(0, 300) || `exit ${proc.exitCode}`}`);
  }
}

/** A note from the user's todo-brain memory. */
export interface Note {
  title: string;
  notes?: string;
}

export interface ResponderOptions {
  /** Claude model for the fetch and send calls (tool calls only — a small model is enough). */
  claudeModel?: () => string | undefined;
  /** The decide step: system + prompt in, Decision out (Ollama by default). */
  decide: (system: string, prompt: string) => Promise<Decision>;
  /** The user's notes that may answer this text. */
  notes: (text: string) => Promise<Note[]>;
  /** Read on every call, so dashboard edits apply at once. */
  prompt?: () => string;
}

export interface Responder {
  read(n: { title: string; subtitle: string; body: string; at: string }): Promise<ReadResult>;
  send(chatId: string, text: string): Promise<{ sent: boolean; messageId?: string; error?: string }>;
}

/** The decide step's user prompt: the conversation and the notes that may answer it. */
export function decidePrompt(f: Fetched, notes: Note[]): string {
  return `Teams chat with: ${f.person}

Conversation (oldest first; answer the last message from them):
${f.recent.map((m) => `${m.from}: ${m.text}`).join('\n')}

The user's notes that may be relevant (answer ONLY from these and the conversation):
${notes.length ? notes.map((n) => `- ${n.title}${n.notes ? ` — ${n.notes.replace(/\s+/g, ' ').slice(0, 400)}` : ''}`).join('\n') : '(none found)'}`;
}

/** Real responder: Claude Code reads and sends through Teams; `decide` writes the reply. */
export function teamsResponder(o: ResponderOptions): Responder {
  const modelArgs = () => {
    const m = o.claudeModel?.();
    return m ? ['--model', m] : [];
  };
  return {
    async read(n) {
      const settings = { disableAllHooks: true, permissions: { defaultMode: 'dontAsk', allow: READ_TOOLS, deny: [SEND_TOOL] } };
      const prompt = `New Teams notification (${n.at}):\nTitle: ${n.title}${n.subtitle ? `\nSubtitle: ${n.subtitle}` : ''}\nText: ${n.body}`;
      const r = await run([
        '-p', prompt,
        '--append-system-prompt', FETCH_PROMPT,
        '--tools', '',
        '--disallowedTools', ...LOCAL_SERVERS,
        '--settings', JSON.stringify(settings),
        '--no-session-persistence',
        '--output-format', 'json',
        '--json-schema', JSON.stringify(FETCH_SCHEMA),
        ...modelArgs(),
      ]);
      if (r.is_error || !r.structured_output) throw new Error(`Teams read: ${String(r.result ?? 'no structured output').slice(0, 300)}`);
      const f = r.structured_output as Fetched;
      if (!f.recent?.length) f.recent = [{ from: f.person || n.title, text: n.body }];
      // Only 1:1 chats get a reply or draft; the receiver skips the rest.
      if (f.chatType !== 'oneOnOne' || f.chatId === '48:notes') return { ...f, canAnswer: false, confidence: 'low', reply: '-', why: 'not a 1:1 chat', sources: [] };
      const notes = await o.notes(f.recent.map((m) => m.text).join(' '));
      const d = await o.decide(o.prompt?.() || DECIDE_PROMPT, decidePrompt(f, notes));
      return { ...f, ...d, reply: d.reply.trim() || 'Will check and get back to you.' };
    },

    async send(chatId, text) {
      const settings = {
        permissions: { defaultMode: 'dontAsk', allow: [SEND_TOOL] },
        // Every MCP call goes through the guard (only the approved send passes); Claude's
        // own structured-output step isn't an MCP tool, and dontAsk refuses everything else.
        hooks: { PreToolUse: [{ matcher: 'mcp__.*', hooks: [{ type: 'command', command: `${process.execPath} run ${GUARD}` }] }] },
      };
      const prompt = `Call ${SEND_TOOL} exactly once with chatId ${JSON.stringify(chatId)} and body exactly the text between the markers (no mentions, bodyType text):\n<<<\n${text}\n>>>\nThen return JSON with sent=true and the messageId, or sent=false and the error.`;
      const r = await run(
        [
          '-p', prompt,
          '--tools', '',
          '--disallowedTools', ...LOCAL_SERVERS,
          '--settings', JSON.stringify(settings),
          '--no-session-persistence',
          '--output-format', 'json',
          '--json-schema', JSON.stringify({ type: 'object', additionalProperties: false, required: ['sent'], properties: { sent: { type: 'boolean' }, messageId: { type: 'string' }, error: { type: 'string' } } }),
          ...modelArgs(),
        ],
        { TEAMS_GUARD_CHAT: chatId, TEAMS_GUARD_BODY: Buffer.from(text, 'utf8').toString('base64') },
      );
      if (r.is_error || !r.structured_output) return { sent: false, error: String(r.result ?? 'no structured output').slice(0, 300) };
      return r.structured_output as { sent: boolean; messageId?: string; error?: string };
    },
  };
}


const STOP = new Set(['what', 'when', 'where', 'which', 'with', 'this', 'that', 'there', 'have', 'from', 'your', 'will', 'just', 'please', 'okay', 'thanks', 'about', 'they', 'them', 'then', 'than', 'were', 'been', 'kya', 'hai']);

/** Notes sharing the most words with the text, best first — a plain word match, no model. */
export function noteSearch(all: () => Promise<Array<Note & { labels?: string[] }>>, limit = 8): (text: string) => Promise<Note[]> {
  return async (text) => {
    const words = [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [])].filter((w) => !STOP.has(w));
    if (!words.length) return [];
    return (await all())
      .map((n) => {
        const hay = `${n.title} ${n.notes ?? ''} ${(n.labels ?? []).join(' ')}`.toLowerCase();
        return { n, score: words.filter((w) => hay.includes(w)).length };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ n }) => ({ title: n.title, notes: n.notes }));
  };
}
