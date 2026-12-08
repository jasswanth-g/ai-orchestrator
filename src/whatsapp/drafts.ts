import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { withMe } from '../agents-prompts.ts';
import type { ChatLine } from './triage.ts';

/**
 * Draft replies for 1:1 WhatsApp chats. The agents never send WhatsApp
 * messages: a draft waits on the dashboard, where you edit it, copy it, or open
 * the chat in WhatsApp with it typed into the box — sending is always you.
 */

export interface Draft {
  chatJid: string;
  chatName: string;
  text: string;
  /** What to check before sending (missing facts, promises it avoided), if anything. */
  note?: string;
  /** The message it answers. */
  forMessageId: string;
  /** The last few messages, oldest first (Teams: shown with the draft, since there's no task). */
  recent?: Array<{ from: string; text: string }>;
  /** Link to open the chat (Teams). */
  link?: string;
  at: string;
}

export interface DraftOut {
  reply: string;
  note: string;
}

export const DRAFT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['reply', 'note'],
  properties: {
    reply: { type: 'string', maxLength: 600, description: 'The message to send, in their voice' },
    note: { type: 'string', maxLength: 200, description: 'For them, not the recipient: what to check before sending; empty if nothing' },
  },
};

export type Write = (system: string, prompt: string) => Promise<DraftOut>;

const DEFAULT_PROMPT = readFileSync(new URL('../../prompts/whatsapp-draft.md', import.meta.url), 'utf8');

/** The draft system prompt: `prompts/whatsapp-draft.md`, or the user's edit of it. */
export function draftSystem(me: { names: string[] }, text = DEFAULT_PROMPT) {
  return withMe(text, me.names).trim();
}

/** Drafts a reply from the recent conversation (oldest first, ends with the message to answer). */
export async function draftReply(o: { chat: string; conversation: ChatLine[]; write: Write; me: { names: string[] }; prompt?: string }): Promise<DraftOut> {
  const prompt = `Chat with: ${o.chat}

Conversation (oldest first; reply to the last message from them):
${o.conversation.map((l) => `[${l.at.slice(11, 16)}] ${l.from}: ${l.text}`).join('\n')}`;
  return o.write(draftSystem(o.me, o.prompt), prompt);
}

/** Drafts on disk (whatsapp-drafts.json), one per chat. */
export class Drafts {
  private items: Record<string, Draft>;
  constructor(private readonly file: string) {
    try {
      this.items = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    } catch {
      this.items = {};
    }
  }
  /** Every draft, newest first. */
  list(): Draft[] {
    return Object.values(this.items).sort((a, b) => b.at.localeCompare(a.at));
  }
  get(chatJid: string): Draft | undefined {
    return this.items[chatJid];
  }
  set(d: Draft): void {
    this.items[d.chatJid] = d;
    this.save();
  }
  /** Your edits on the dashboard. */
  edit(chatJid: string, text: string): Draft | undefined {
    const d = this.items[chatJid];
    if (!d) return undefined;
    this.items[chatJid] = { ...d, text: text.slice(0, 2000), at: new Date().toISOString() };
    this.save();
    return this.items[chatJid];
  }
  clear(chatJid: string): void {
    if (!this.items[chatJid]) return;
    delete this.items[chatJid];
    this.save();
  }
  private save() {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.items, null, 2));
  }
}
