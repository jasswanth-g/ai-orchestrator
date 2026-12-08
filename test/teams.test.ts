import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ActivityLog } from '../src/events/activity.ts';
import { canRead, latestId, type Notification, readNew } from '../src/teams/notifications.ts';
import { chatIdOf, chatLink, teamsReceiver } from '../src/teams/receiver.ts';
import type { ReadResult, Responder } from '../src/teams/responder.ts';
import { Drafts } from '../src/whatsapp/drafts.ts';

const tmp = () => `${process.env.TMPDIR ?? '/tmp'}/teams-${Date.now()}-${Math.random().toString(36).slice(2)}`;

/** A binary plist like the ones macOS stores, via plutil. */
const bplist = (obj: unknown) => {
  const r = Bun.spawnSync(['plutil', '-convert', 'binary1', '-o', '-', '-'], { stdin: Buffer.from(JSON.stringify(obj)) });
  return r.stdout;
};

describe('notification database', () => {
  const makeDb = () => {
    const dir = tmp();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'db');
    const db = new Database(file);
    db.run('CREATE TABLE app (app_id INTEGER PRIMARY KEY, identifier VARCHAR)');
    db.run('CREATE TABLE record (rec_id INTEGER PRIMARY KEY, app_id INTEGER, uuid BLOB, data BLOB, request_date REAL, delivered_date REAL, presented INTEGER)');
    db.run("INSERT INTO app VALUES (1, 'com.microsoft.teams2'), (2, 'com.apple.mail')");
    const add = db.prepare('INSERT INTO record (rec_id, app_id, data, delivered_date) VALUES (?, ?, ?, ?)');
    add.run(5, 1, bplist({ app: 'com.microsoft.teams2', req: { titl: 'Kranthi Lebaka', body: 'what is the status of 21524?' } }), 782_000_000);
    add.run(6, 2, bplist({ app: 'com.apple.mail', req: { titl: 'Mail', body: 'x' } }), 782_000_010);
    add.run(7, 1, bplist({ app: 'com.microsoft.teams2', req: { titl: 'HUL Tech', subt: 'Ravi', body: 'any update?' } }), 782_000_020);
    db.close();
    return file;
  };

  test('reads Teams records after an id, decoding the plist', () => {
    const file = makeDb();
    expect(canRead(file)).toEqual({ ok: true });
    expect(latestId(file)).toBe(7);
    const n = readNew(0, /teams/i, file);
    expect(n.map((x) => [x.id, x.title, x.subtitle, x.body])).toEqual([[5, 'Kranthi Lebaka', '', 'what is the status of 21524?'], [7, 'HUL Tech', 'Ravi', 'any update?']]);
    expect(n[0]!.at).toBe(new Date((782_000_000 + 978_307_200) * 1000).toISOString());
    expect(readNew(5, /teams/i, file).map((x) => x.id)).toEqual([7]);
  });

  test('no access is reported with the fix', () => {
    const a = canRead('/nonexistent/db');
    expect(a.ok).toBe(false);
    expect((a as { reason: string }).reason).toContain('Full Disk Access');
  });
});

describe('Teams receiver', () => {
  const read = (over: Partial<ReadResult> = {}): ReadResult => ({
    chatId: '19:abc@unq.gbl.spaces', chatType: 'oneOnOne', person: 'Kranthi Lebaka', recent: [{ from: 'Kranthi Lebaka', text: 'status of 21524?' }],
    canAnswer: true, confidence: 'high', reply: '21524 is with QA for retest.', why: 'the note on 21524 says so', sources: ['Bug 21524 status'], ...over,
  });
  const setup = (r: ReadResult, opts: { autoReply?: string[]; sendFails?: boolean; access?: boolean } = {}) => {
    const dir = tmp();
    mkdirSync(dir, { recursive: true });
    const sent: Array<[string, string]> = [];
    const responder: Responder = {
      read: async () => r,
      send: async (chatId, text) => (opts.sendFails ? { sent: false, error: 'rate limited' } : (sent.push([chatId, text]), { sent: true, messageId: 'm1' })),
    };
    const drafts = new Drafts(join(dir, 'd.json'));
    const activity = new ActivityLog(join(dir, 'a'));
    let rows: Notification[] = [];
    const rec = teamsReceiver({
      activity, drafts, responder, autoReply: () => opts.autoReply ?? ['kranthi lebaka'], stateFile: join(dir, 'last'), statsFile: join(dir, 'st'), watch: false, debounceMs: 10,
      source: { canRead: () => (opts.access === false ? { ok: false, reason: 'macOS blocks the notification database — give … Full Disk Access' } : { ok: true }), latestId: () => 100, readNew: (after) => rows.filter((x) => x.id > after) },
    });
    const n: Notification = { id: 101, app: 'com.microsoft.teams2', title: 'Kranthi Lebaka', subtitle: '', body: 'status of 21524?', at: '2026-10-16T10:00:00Z' };
    return { rec, drafts, activity, sent, n, push: (x: Notification[]) => (rows = x) };
  };

  test('on the list + answerable with high confidence → sent as you, no draft', async () => {
    const t = setup(read());
    await t.rec.process([t.n]);
    expect(t.sent).toEqual([['19:abc@unq.gbl.spaces', '21524 is with QA for retest.']]);
    expect(t.drafts.list()).toEqual([]);
    expect(t.activity.recent(1)[0]).toMatchObject({ kind: 'auto-reply', action: 'done' });
  });

  test('on the list but not confident → a draft with the conversation (no task), nothing sent', async () => {
    const t = setup(read({ confidence: 'medium' }));
    await t.rec.process([t.n]);
    expect(t.sent).toEqual([]);
    expect(t.drafts.get('19:abc@unq.gbl.spaces')).toMatchObject({ chatName: 'Kranthi Lebaka', text: '21524 is with QA for retest.', link: chatLink('19:abc@unq.gbl.spaces'), recent: [{ from: 'Kranthi Lebaka', text: 'status of 21524?' }] });
  });

  test('not on the list → draft only; a failed send also falls back to a draft', async () => {
    const off = setup(read(), { autoReply: [] });
    await off.rec.process([off.n]);
    expect(off.sent).toEqual([]);
    expect(off.drafts.list()).toHaveLength(1);
    const fail = setup(read(), { sendFails: true });
    await fail.rec.process([fail.n]);
    expect(fail.drafts.list()[0]?.note).toContain('auto-reply failed (rate limited)');
  });

  test('group chats and notes-to-self are ignored; never sent', async () => {
    for (const r of [read({ chatType: 'group', chatId: '19:g@thread.v2' }), read({ chatId: '48:notes' })]) {
      const t = setup(r);
      await t.rec.process([t.n]);
      expect(t.sent).toEqual([]);
      expect(t.drafts.list()).toEqual([]);
    }
  });

  test('first check starts from now (no replay); later notifications are picked up; no access is surfaced', async () => {
    const t = setup(read({ confidence: 'low' }));
    t.push([{ ...t.n, id: 50 }]);
    expect(await t.rec.catchUp()).toBe('0 new notification(s)'); // starts at latest (100); id 50 is old
    t.push([{ ...t.n, id: 101 }, { ...t.n, id: 102, body: 'and 21582?' }]);
    expect(await t.rec.catchUp()).toBe('2 new notification(s)');
    await new Promise((r) => setTimeout(r, 60));
    expect(t.drafts.list()).toHaveLength(1); // a burst from one person → one read, one draft
    const blocked = setup(read(), { access: false });
    expect(await blocked.rec.catchUp()).toContain('Full Disk Access');
  });

  test('Send from the dashboard: sends your edited draft and clears it; a failure keeps the draft', async () => {
    const t = setup(read({ confidence: 'low' }));
    await t.rec.process([t.n]);
    expect(t.sent).toEqual([]);
    expect(await t.rec.sendDraft('19:abc@unq.gbl.spaces', '  21524 is in QA; retest today.  ')).toEqual({ sent: true });
    expect(t.sent).toEqual([['19:abc@unq.gbl.spaces', '21524 is in QA; retest today.']]);
    expect(t.drafts.get('19:abc@unq.gbl.spaces')).toBeUndefined();
    expect(await t.rec.sendDraft('19:abc@unq.gbl.spaces')).toEqual({ sent: false, error: 'no draft for this chat' });

    const fail = setup(read({ confidence: 'low' }), { sendFails: true });
    await fail.rec.process([fail.n]);
    expect(await fail.rec.sendDraft('19:abc@unq.gbl.spaces')).toEqual({ sent: false, error: 'rate limited' });
    expect(fail.drafts.get('19:abc@unq.gbl.spaces')?.text).toBe('21524 is with QA for retest.');
  });

  test('chat links round-trip', () => {
    expect(chatIdOf(chatLink('19:abc@unq.gbl.spaces'))).toBe('19:abc@unq.gbl.spaces');
  });

  test('groups cost one read, then are skipped without a Claude call; subtitles and @mentions are skipped outright', async () => {
    const dir = tmp();
    mkdirSync(dir, { recursive: true });
    let reads = 0;
    let rows: Notification[] = [];
    const rec = teamsReceiver({
      activity: new ActivityLog(join(dir, 'a')), drafts: new Drafts(join(dir, 'd')),
      responder: { read: async () => (reads++, read({ chatType: 'group', chatId: '19:g@thread.v2' })), send: async () => ({ sent: false }) },
      autoReply: () => [], stateFile: join(dir, 'last'), statsFile: join(dir, 'st'), kindsFile: join(dir, 'kinds.json'), watch: false, debounceMs: 5,
      source: { canRead: () => ({ ok: true }), latestId: () => 1, readNew: (after) => rows.filter((x) => x.id > after) },
    });
    const n = (id: number, title: string, subtitle = ''): Notification => ({ id, app: 'com.microsoft.teams2', title, subtitle, body: 'hi', at: '2026-10-16T10:00:00Z' });
    await rec.catchUp(); // starts at 1
    rows = [n(2, 'FURY'), n(3, 'Chandrahas @mentioned Everyone', 'Qwipo Team'), n(4, 'HUL GO live !', 'Ravi')];
    expect(await rec.catchUp()).toBe('1 new notification(s)');
    await new Promise((r) => setTimeout(r, 40));
    expect(reads).toBe(1);
    rows = [n(5, 'FURY')];
    expect(await rec.catchUp()).toBe('0 new notification(s)');
    expect(reads).toBe(1);
    expect(((await rec.status()) as any).knownGroups).toEqual(['FURY']);
  });

  test('a real XML plist with a date and data fields parses', async () => {
    const { parsePlistXml } = await import('../src/teams/notifications.ts');
    const xml = `<?xml version="1.0"?><plist version="1.0"><dict><key>app</key><string>com.microsoft.teams2</string><key>date</key><date>2026-10-16T06:13:00Z</date><key>req</key><dict><key>titl</key><string>Akshith &amp; co</string><key>body</key><string>is 21524 fixed?</string><key>iden</key><data>AAEC
AwQ=</data><key>n</key><integer>3</integer><key>ok</key><true/></dict><key>list</key><array><string>a</string><real>1.5</real></array></dict></plist>`;
    expect(parsePlistXml(xml)).toEqual({ app: 'com.microsoft.teams2', date: '2026-10-16T06:13:00Z', req: { titl: 'Akshith & co', body: 'is 21524 fixed?', iden: 'AAECAwQ=', n: 3, ok: true }, list: ['a', 1.5] });
  });
});
