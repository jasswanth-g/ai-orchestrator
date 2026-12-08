import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * New Teams (later Outlook) messages, from the macOS notification database.
 * Teams posts a notification per new message; reading them is a local,
 * event-like trigger with no cloud subscription. Needs Full Disk Access for
 * the app running the agents (macOS protects this database).
 *
 * Layout (macOS 13+): `app(app_id, identifier)` and `record(rec_id, app_id,
 * data, delivered_date, …)`; `data` is a binary plist whose `req` holds
 * `titl` (title), `subt` (subtitle), `body`. Dates are seconds since 2001.
 */

export const NOTIFICATION_DB = join(homedir(), 'Library/Group Containers/group.com.apple.usernoted/db2/db');
const MAC_EPOCH = 978_307_200;

export interface Notification {
  id: number;
  app: string;
  title: string;
  subtitle: string;
  body: string;
  at: string;
}

/**
 * Binary plist → JS via macOS `plutil` (no dependency). Real notification
 * records hold dates and binary data, which plutil can't express as JSON, so
 * this reads its XML form: dict, array, string, integer, real, true/false,
 * date (→ ISO string) and data (→ base64 string).
 */
export function parsePlist(blob: Uint8Array): any {
  const r = Bun.spawnSync(['plutil', '-convert', 'xml1', '-o', '-', '-'], { stdin: blob, stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`plutil: ${r.stderr.toString().trim()}`);
  return parsePlistXml(r.stdout.toString());
}

const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** Minimal XML plist reader for plutil's output. */
export function parsePlistXml(xml: string): any {
  const tokens = [...xml.matchAll(/<(\/?)(dict|array|key|string|integer|real|date|data|true|false)(\s*\/)?>|([^<]+)/g)];
  let i = 0;
  const text = () => {
    const t = tokens[i];
    if (t && t[4] !== undefined) {
      i++;
      return unescape(t[4]);
    }
    return '';
  };
  const close = (tag: string) => {
    while (i < tokens.length && !(tokens[i]![1] === '/' && tokens[i]![2] === tag)) i++;
    i++;
  };
  const value = (): any => {
    while (i < tokens.length && tokens[i]![4] !== undefined) i++; // skip whitespace between tags
    const t = tokens[i++];
    if (!t) return undefined;
    const tag = t[2];
    const selfClosing = !!t[3];
    switch (tag) {
      case 'true':
        return true;
      case 'false':
        return false;
      case 'dict': {
        const out: Record<string, any> = {};
        if (selfClosing) return out;
        for (;;) {
          while (i < tokens.length && tokens[i]![4] !== undefined) i++;
          const k = tokens[i];
          if (!k || (k[1] === '/' && k[2] === 'dict')) {
            i++;
            return out;
          }
          i++; // <key>
          const name = text();
          close('key');
          out[name] = value();
        }
      }
      case 'array': {
        const out: any[] = [];
        if (selfClosing) return out;
        for (;;) {
          while (i < tokens.length && tokens[i]![4] !== undefined) i++;
          const k = tokens[i];
          if (!k || (k[1] === '/' && k[2] === 'array')) {
            i++;
            return out;
          }
          out.push(value());
        }
      }
      default: {
        if (selfClosing) return tag === 'string' ? '' : undefined;
        const v = text();
        close(tag!);
        if (tag === 'integer' || tag === 'real') return Number(v);
        if (tag === 'data') return v.replace(/\s+/g, '');
        return v;
      }
    }
  };
  const start = xml.indexOf('<plist');
  i = tokens.findIndex((t) => t.index! > start && t[4] === undefined);
  return value();
}

export type Access = { ok: true } | { ok: false; reason: string };

export function canRead(file = NOTIFICATION_DB): Access {
  if (!existsSync(file)) {
    // existsSync is false both when missing and when macOS hides it.
    return { ok: false, reason: 'macOS blocks the notification database — give the app running the agents (iTerm) Full Disk Access, then restart it' };
  }
  try {
    new Database(file, { readonly: true }).close();
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `cannot open the notification database (${err instanceof Error ? err.message : err}) — check Full Disk Access` };
  }
}

/** Notifications after `afterId` from apps whose bundle id matches `appMatch`, oldest first. */
export function readNew(afterId: number, appMatch: RegExp, file = NOTIFICATION_DB): Notification[] {
  const db = new Database(file, { readonly: true, strict: true });
  try {
    const rows = db
      .query<{ rec_id: number; identifier: string; data: Uint8Array; delivered_date: number | null }, { after: number }>(
        `SELECT r.rec_id, a.identifier, r.data, r.delivered_date
         FROM record r JOIN app a ON a.app_id = r.app_id
         WHERE r.rec_id > $after ORDER BY r.rec_id`,
      )
      .all({ after: afterId });
    const out: Notification[] = [];
    for (const r of rows) {
      if (!appMatch.test(r.identifier)) continue;
      try {
        const plist = parsePlist(r.data);
        const req = plist.req ?? {};
        out.push({
          id: r.rec_id,
          app: r.identifier,
          title: String(req.titl ?? ''),
          subtitle: String(req.subt ?? ''),
          body: String(req.body ?? ''),
          at: new Date(((r.delivered_date ?? 0) + MAC_EPOCH) * 1000).toISOString(),
        });
      } catch {
        // an undecodable record: skip it, keep going
      }
    }
    return out;
  } finally {
    db.close();
  }
}

/** The highest record id now — where to start on first run, so old notifications aren't replayed. */
export function latestId(file = NOTIFICATION_DB): number {
  const db = new Database(file, { readonly: true });
  try {
    return db.query<{ m: number | null }, []>('SELECT MAX(rec_id) AS m FROM record').get()?.m ?? 0;
  } finally {
    db.close();
  }
}
