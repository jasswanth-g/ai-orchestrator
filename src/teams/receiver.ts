import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { log } from '../config.ts';
import { type ActivityLog, SourceStats } from '../events/activity.ts';
import { errText, type Receiver } from '../events/receiver.ts';
import type { Drafts } from '../whatsapp/drafts.ts';
import { type Access, canRead, latestId, type Notification, readNew } from './notifications.ts';
import type { ReadResult, Responder } from './responder.ts';

/**
 * Teams 1:1 messages, triggered by macOS notifications (local, no cloud
 * subscription). For each burst from a person:
 *   - the read call finds the chat and decides whether the user's notes answer it;
 *   - a 1:1 from someone on the auto-reply list, answered with high confidence →
 *     sent as the user (guarded: that chat, that exact text);
 *   - anything else 1:1 → a drafted reply per chat on the dashboard (no task),
 *     sent only when you press Send there (same guard: that chat, that text);
 *   - group / meeting chats and the notes-to-self chat → ignored.
 */

export const SOURCE = 'teams';
const TEAMS_APP = /teams/i;
const CHECK_MS = 3000;

export const chatLink = (chatId: string) => `https://teams.microsoft.com/l/chat/${encodeURIComponent(chatId)}/conversations`;
export const chatIdOf = (link?: string) => (link?.includes('/l/chat/') ? decodeURIComponent(link.split('/l/chat/')[1]!.split('/')[0]!) : undefined);

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export interface TeamsDeps {
  activity: ActivityLog;
  drafts: Drafts;
  responder: Responder;
  /** Names whose 1:1 messages may be auto-answered (dashboard setting). */
  autoReply: () => string[];
  /** Where the last handled notification id is kept. */
  stateFile: string;
  /** Notification titles already known to be group / 1:1 chats (skips a Claude call for groups). */
  kindsFile?: string;
  statsFile: string;
  /** Injected in tests. */
  source?: { canRead(): Access; latestId(): number; readNew(after: number): Notification[] };
  debounceMs?: number;
  /** Set false in tests to skip the timer. */
  watch?: boolean;
}

export interface TeamsReceiver extends Receiver {
  /** Handle one burst now (tests, and the dashboard's Refresh path). */
  process(batch: Notification[]): Promise<void>;
  /** Sends a chat's draft as you (dashboard "Send"); `text` is your latest edit. Keeps the draft if it fails. */
  sendDraft(chatId: string, text?: string): Promise<{ sent: boolean; error?: string }>;
  stop(): void;
}

export function teamsReceiver(o: TeamsDeps): TeamsReceiver {
  const src = o.source ?? { canRead, latestId, readNew: (after: number) => readNew(after, TEAMS_APP) };
  const stats = new SourceStats(o.statsFile);
  let access: Access = src.canRead();
  let last = existsSync(o.stateFile) ? Number(readFileSync(o.stateFile, 'utf8')) || 0 : 0;
  const pending = new Map<string, { batch: Notification[]; timer: ReturnType<typeof setTimeout> }>();
  let queue: Promise<unknown> = Promise.resolve();
  // Teams titles a 1:1 notification with the person's name and a group with the chat's name;
  // once a title has been read as a group, later ones skip the read call entirely.
  const kinds: Record<string, 'group' | 'oneOnOne'> = o.kindsFile && existsSync(o.kindsFile) ? JSON.parse(readFileSync(o.kindsFile, 'utf8')) : {};
  const learn = (title: string, kind: 'group' | 'oneOnOne') => {
    if (kinds[title] === kind) return;
    kinds[title] = kind;
    if (o.kindsFile) writeFileSync(o.kindsFile, JSON.stringify(kinds, null, 2));
  };
  /** Clearly not a 1:1 message, without asking Claude. */
  const notOneOnOne = (n: Notification) => !!n.subtitle || /@mentioned/i.test(n.title) || kinds[n.title] === 'group';

  const save = (id: number) => {
    last = Math.max(last, id);
    writeFileSync(o.stateFile, String(last));
  };

  async function handle(batch: Notification[]) {
    const n = batch.at(-1)!;
    const body = batch.map((b) => b.body).join('\n');
    try {
      const r = await o.responder.read({ title: n.title, subtitle: n.subtitle, body, at: n.at });
      if (r.chatType === 'group' || r.chatType === 'meeting') learn(n.title, 'group');
      else if (r.chatType === 'oneOnOne' && r.chatId !== '48:notes') learn(n.title, 'oneOnOne');
      if (r.chatType !== 'oneOnOne' || r.chatId === '48:notes' || !r.chatId) {
        o.activity.add({ source: 'teams', kind: 'skip', subject: n.title, action: 'ignored', reason: r.chatId === '48:notes' ? 'notes-to-self chat' : `${r.chatType} chat — only 1:1 chats are handled` });
        stats.record('ignored');
        return;
      }
      const allowed = o.autoReply().some((name) => same(name, r.person) || same(name, n.title));
      if (allowed && r.canAnswer && r.confidence === 'high') {
        const sent = await o.responder.send(r.chatId, r.reply);
        if (sent.sent) {
          stats.record('annotated');
          o.activity.add({ source: 'teams', kind: 'auto-reply', subject: r.person, action: 'done', reason: `auto-replied: ${r.reply.slice(0, 160)}${r.sources.length ? ` (from: ${r.sources.join(', ')})` : ''}`, link: chatLink(r.chatId) });
          o.drafts.clear(r.chatId); // an older draft for this chat is now stale
          log(`teams: auto-replied to ${r.person}`);
          return;
        }
        // Couldn't send: fall through to a draft so nothing is lost.
        r.why = `auto-reply failed (${sent.error ?? 'unknown'}); ${r.why}`;
        r.canAnswer = false; // so the draft carries the reason
      }
      o.drafts.set({ chatJid: r.chatId, chatName: r.person, text: r.reply, note: r.canAnswer ? undefined : r.why, forMessageId: String(n.id), recent: r.recent, link: chatLink(r.chatId), at: new Date().toISOString() });
      stats.record('created');
      o.activity.add({ source: 'teams', kind: 'draft', subject: r.person, action: 'created', reason: `${allowed ? 'not auto-sent' : 'draft only'}: ${r.why.slice(0, 160)}`, link: chatLink(r.chatId) });
    } catch (err) {
      stats.record('error');
      log(`teams: failed on "${n.title}": ${errText(err)}`);
      o.activity.add({ source: 'teams', kind: 'read', subject: n.title, action: 'error', reason: errText(err).slice(0, 300) });
    }
  }

  async function sendDraft(chatId: string, text?: string) {
    const draft = o.drafts.get(chatId);
    if (!draft) return { sent: false, error: 'no draft for this chat' };
    const body = (text ?? draft.text).trim();
    if (!body) return { sent: false, error: 'the draft is empty' };
    if (body !== draft.text) o.drafts.edit(chatId, body);
    const r = await o.responder.send(chatId, body);
    if (!r.sent) {
      o.activity.add({ source: 'teams', kind: 'send', subject: draft.chatName, action: 'error', reason: `send failed: ${r.error ?? 'unknown'}`, link: chatLink(chatId) });
      return { sent: false, error: r.error ?? 'send failed' };
    }
    o.drafts.clear(chatId);
    o.activity.add({ source: 'teams', kind: 'send', subject: draft.chatName, action: 'done', reason: `sent from dashboard: ${body.slice(0, 160)}`, link: chatLink(chatId) });
    log(`teams: sent the draft to ${draft.chatName} from the dashboard`);
    return { sent: true };
  }

  function enqueue(n: Notification) {
    const key = n.title.trim().toLowerCase();
    const entry = pending.get(key) ?? { batch: [], timer: undefined as never };
    clearTimeout(entry.timer);
    entry.batch.push(n);
    entry.timer = setTimeout(() => {
      pending.delete(key);
      queue = queue.then(() => handle(entry.batch));
    }, o.debounceMs ?? 20_000);
    pending.set(key, entry);
  }

  /** Reads new Teams notifications; first run starts from now (no replay of old ones). */
  function check(): number {
    access = src.canRead();
    if (!access.ok) return 0;
    if (!last) {
      save(src.latestId());
      return 0;
    }
    const all = src.readNew(last);
    const fresh = all.filter((x) => x.title && x.body && !notOneOnOne(x));
    for (const x of fresh) enqueue(x);
    if (all.length) save(all.at(-1)!.id);
    return fresh.length;
  }

  const timer = o.watch === false ? undefined : setInterval(() => {
    try {
      check();
    } catch (err) {
      log(`teams: notification check failed: ${errText(err)}`);
    }
  }, CHECK_MS);

  return {
    name: 'teams',
    path: '/hooks/teams',
    async handle() {
      return new Response('not found', { status: 404 });
    },
    async catchUp() {
      const a = src.canRead();
      if (!a.ok) return `no access — ${a.reason}`;
      return `${check()} new notification(s)`;
    },
    async status() {
      return { access, autoReply: o.autoReply(), knownGroups: Object.entries(kinds).filter(([, k]) => k === 'group').map(([t]) => t), ...stats.toJSON() };
    },
    process: (batch) => (queue = queue.then(() => handle(batch))) as Promise<void>,
    sendDraft,
    stop: () => clearInterval(timer),
  };
}
