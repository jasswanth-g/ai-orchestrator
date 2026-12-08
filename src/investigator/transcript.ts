import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * An agent's conversation, read from its Claude Code session transcript
 * (`~/.claude/projects/<cwd as slug>/<session id>.jsonl`), for the dashboard's
 * chat view. Only the text you and Claude wrote: tool calls, tool output,
 * thinking and system lines are left out. Read-only; the session itself is the
 * iTerm one, and messages typed on the dashboard go to it (iterm.type).
 */

export interface ChatMessage {
  from: 'you' | 'claude';
  text: string;
  at: string;
}

export interface Conversation {
  messages: ChatMessage[];
  /** Claude is still working on the last message (a tool call or your message has no reply yet). */
  busy: boolean;
  /** No transcript found yet (session not started, or another Claude config dir). */
  missing?: boolean;
}

export const PROJECTS_DIR = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
const MAX_MESSAGES = 200;
const MAX_TEXT = 20_000;

/** Claude Code's project folder name for a working directory. */
export const projectSlug = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, '-');

export function transcriptFile(cwd: string, sessionId: string, dir = PROJECTS_DIR): string | undefined {
  if (!/^[\w-]+$/.test(sessionId)) return undefined;
  const direct = join(dir, projectSlug(cwd), `${sessionId}.jsonl`);
  if (existsSync(direct)) return direct;
  // Long paths are shortened by Claude Code — fall back to looking for the session id.
  if (!existsSync(dir)) return undefined;
  for (const d of readdirSync(dir)) {
    const f = join(dir, d, `${sessionId}.jsonl`);
    if (existsSync(f)) return f;
  }
  return undefined;
}

/** Lines that are Claude Code's own plumbing, not something a person wrote. */
const plumbing = (t: string) => /^\s*<(command-|local-command|system-reminder|bash-|task-notification|user-prompt-submit-hook)/.test(t);

const cache = new Map<string, { size: number; mtime: number; value: Conversation }>();

export function readConversation(cwd: string, sessionId: string, dir = PROJECTS_DIR): Conversation {
  const file = transcriptFile(cwd, sessionId, dir);
  if (!file) return { messages: [], busy: false, missing: true };
  const st = statSync(file);
  const hit = cache.get(file);
  if (hit && hit.size === st.size && hit.mtime === st.mtimeMs) return hit.value;

  const messages: ChatMessage[] = [];
  let busy = false;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue; // a line still being written
    }
    if ((e.type !== 'user' && e.type !== 'assistant') || e.isMeta || e.isCompactSummary || e.isSidechain) continue;
    const content = e.message?.content;
    const blocks: any[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    for (const b of blocks) {
      if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim() && !plumbing(b.text)) {
        const from = e.type === 'user' ? 'you' : 'claude';
        messages.push({ from, text: b.text.trim().slice(0, MAX_TEXT), at: e.timestamp ?? '' });
        busy = from === 'you';
      } else if (b?.type === 'tool_use' || b?.type === 'tool_result') {
        busy = true;
      }
    }
  }
  const value = { messages: messages.slice(-MAX_MESSAGES), busy };
  cache.set(file, { size: st.size, mtime: st.mtimeMs, value });
  return value;
}
