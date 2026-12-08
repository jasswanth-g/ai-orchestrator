import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INDEX_FILE, MemoryBank } from '../src/bank/bank.ts';
import type { ToolContext } from '../src/tools/define.ts';
import { ALL_TOOLS } from '../src/tools/index.ts';

let dir: string;
let ctx: ToolContext;
let day: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bank-'));
  day = '2026-12-07'; // a Monday
  ctx = { bank: new MemoryBank(dir), filesRoot: '/work', today: () => day, exists: (p) => p === '/work/plan.md' };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// biome-ignore lint: test helper, results are checked per test
const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
  const tool = ALL_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  // Parse the way the server does, so defaults apply.
  const { z } = await import('zod');
  return tool.run(ctx, z.object(tool.input).parse(args) as never);
};
const page = (slug: string) => readFileSync(join(dir, `${slug}.md`), 'utf8');
const index = () => readFileSync(join(dir, INDEX_FILE), 'utf8');

const tcpl = () =>
  call('write_topic', {
    topic: 'TCPL DMS integration',
    what: 'Pulls catalog from TCPL. Pushes orders back.',
    state: 'Orders stay in "New".',
    people: ['Nethravathy (TCPL)'],
    tags: ['TCPL', 'dms'],
  });

describe('write_topic', () => {
  test('creates a page a person can read, and lists it in the index', async () => {
    const res = await tcpl();
    expect(res.created).toBe(true);
    expect(res.topic).toBe('tcpl-dms-integration');
    expect(page('tcpl-dms-integration')).toBe(
      '# TCPL DMS integration\n\n- Status: active\n- Updated: 2026-12-07\n- People: Nethravathy (TCPL)\n- Tags: tcpl, dms\n\n' +
        '## What this is\n\nPulls catalog from TCPL. Pushes orders back.\n\n## Where it stands now\n\nOrders stay in "New".\n',
    );
    expect(index()).toContain('- [TCPL DMS integration](tcpl-dms-integration.md) — Pulls catalog from TCPL. · updated 2026-12-07');
  });

  test('a new topic must say what it is', async () => {
    await expect(call('write_topic', { topic: 'Mystery', state: 'unknown' })).rejects.toThrow(/say what it is/);
    expect(readdirSync(dir).filter((f) => f !== INDEX_FILE)).toEqual([]);
  });

  test('state replaces the old text; other fields stay', async () => {
    await tcpl();
    day = '2026-12-09';
    const res = await call('write_topic', { topic: 'tcpl-dms-integration', state: 'Orders now move to Ready To Process.' });
    expect(res.created).toBe(false);
    const text = page('tcpl-dms-integration');
    expect(text).toContain('Orders now move to Ready To Process.');
    expect(text).not.toContain('stay in "New"');
    expect(text).toContain('Pulls catalog from TCPL.');
    expect(text).toContain('- Updated: 2026-12-09');
  });

  test('the title finds the page too, and status moves it in the index', async () => {
    await tcpl();
    await call('write_topic', { topic: 'TCPL DMS integration', status: 'done' });
    expect(index()).toContain('## Done\n\n- [TCPL DMS integration]');
    expect(index()).not.toContain('## Active');
  });
});

describe('log', () => {
  test('log and decisions are dated, newest first; facts carry the date they were noted', async () => {
    await tcpl();
    await call('log', { topic: 'tcpl-dms-integration', text: 'First thing.', kind: 'log', date: '2026-12-01' });
    await call('log', { topic: 'tcpl-dms-integration', text: 'Second thing.', kind: 'log' });
    await call('log', { topic: 'tcpl-dms-integration', text: 'Filter on our linked distributors.', kind: 'decision' });
    await call('log', { topic: 'tcpl-dms-integration', text: 'We do not store beats.', kind: 'fact' });
    const text = page('tcpl-dms-integration');
    expect(text).toContain('## Log\n\n- **2026-12-07** — Second thing.\n- **2026-12-01** — First thing.');
    expect(text).toContain('## Decisions\n\n- **2026-12-07** — Filter on our linked distributors.');
    expect(text).toContain('## Key facts\n\n- We do not store beats. _(2026-12-07)_');
  });

  test('an unknown topic names the ones that exist', async () => {
    await tcpl();
    await expect(call('log', { topic: 'itc', text: 'x', kind: 'log' })).rejects.toThrow(/Topics: tcpl-dms-integration/);
  });
});

describe('open points', () => {
  test('open_point reads due phrases; close_point moves it to the log with the outcome', async () => {
    await tcpl();
    const added = await call('open_point', {
      topic: 'tcpl-dms-integration',
      text: 'Reply to Nethravathy on the beat issue',
      due: 'tomorrow',
      notes: 'Draft is in Outlook.',
    });
    expect(added.due).toBe('2026-12-08');
    await call('open_point', { topic: 'tcpl-dms-integration', text: 'Waiting on TCPL: API limits' });
    expect(index()).toContain('2 open');

    const closed = await call('close_point', { topic: 'tcpl-dms-integration', match: 'beat issue', outcome: 'Sent from Outlook.' });
    expect(closed).toEqual({ topic: 'tcpl-dms-integration', closed: 'Reply to Nethravathy on the beat issue', open: 1 });
    const text = page('tcpl-dms-integration');
    expect(text).toContain('## Open\n\n- [ ] Waiting on TCPL: API limits\n');
    expect(text).toContain(
      '- **2026-12-07** — Closed: Reply to Nethravathy on the beat issue\n  Outcome: Sent from Outlook.\n  Draft is in Outlook.',
    );
  });

  test('a close that matches nothing leaves the page untouched', async () => {
    await tcpl();
    await call('open_point', { topic: 'tcpl-dms-integration', text: 'One thing' });
    const before = page('tcpl-dms-integration');
    await expect(call('close_point', { topic: 'tcpl-dms-integration', match: 'another' })).rejects.toThrow(/One thing/);
    expect(page('tcpl-dms-integration')).toBe(before);
  });
});

describe('brief', () => {
  test('shows active topics with their state and open points, and what is due', async () => {
    await tcpl();
    await call('open_point', { topic: 'tcpl-dms-integration', text: 'Overdue reply', due: '2026-12-02' });
    await call('open_point', { topic: 'tcpl-dms-integration', text: 'Due today', due: 'today' });
    await call('open_point', { topic: 'tcpl-dms-integration', text: 'Later', due: '2026-12-20' });
    await call('write_topic', { topic: 'Old release', what: 'Shipped.', status: 'done' });
    await call('write_topic', { topic: 'On hold', what: 'Waiting.', status: 'paused' });

    const res = await call('brief');
    expect(res.dueTodayOrOverdue).toEqual([
      { topic: 'tcpl-dms-integration', text: 'Overdue reply', due: '2026-12-02', overdueDays: 5 },
      { topic: 'tcpl-dms-integration', text: 'Due today', due: '2026-12-07', overdueDays: 0 },
    ]);
    expect(res.active).toHaveLength(1);
    expect(res.active[0].whereItStands).toBe('Orders stay in "New".');
    expect(res.active[0].open).toHaveLength(3);
    expect(res.paused).toEqual(['on-hold']);
    expect(res.done).toEqual(['old-release']);
  });

  test('an empty bank gives an empty brief', async () => {
    expect(await call('brief')).toMatchObject({ dueTodayOrOverdue: [], active: [], paused: [], done: [] });
  });
});

describe('remember_file', () => {
  test('resolves against the work folder and replaces the same path', async () => {
    await tcpl();
    const first = await call('remember_file', { topic: 'tcpl-dms-integration', path: 'plan.md', description: 'Old words' });
    expect(first).toEqual({ topic: 'tcpl-dms-integration', path: '/work/plan.md', exists: true });
    await call('remember_file', { topic: 'tcpl-dms-integration', path: '/work/plan.md', description: 'Nightly delta pull plan' });
    const missing = await call('remember_file', { topic: 'tcpl-dms-integration', path: '/gone.md', description: 'Gone' });
    expect(missing.exists).toBe(false);
    const text = page('tcpl-dms-integration');
    expect(text).toContain('## Files\n\n- `/work/plan.md` — Nightly delta pull plan\n- `/gone.md` — Gone');
    expect(text).not.toContain('Old words');
  });

  test('a URL is kept as it is', async () => {
    await tcpl();
    const res = await call('remember_file', { topic: 'tcpl-dms-integration', path: 'https://example.com/doc', description: 'Notes' });
    expect(res.path).toBe('https://example.com/doc');
    expect(res.exists).toBeUndefined();
  });
});

describe('search', () => {
  test('finds entries across topics by all words', async () => {
    await tcpl();
    await call('log', { topic: 'tcpl-dms-integration', text: 'The order push reads the beat live.', kind: 'fact' });
    await call('write_topic', { topic: 'ITC', what: 'File-based integration with ITC.' });
    await call('open_point', { topic: 'itc', text: 'Ask ITC to allow 50-character order ids' });

    const res = await call('search', { query: 'order ITC' });
    expect(res.hits).toEqual([{ topic: 'itc', section: 'Open', text: '- [ ] Ask ITC to allow 50-character order ids' }]);
    expect((await call('search', { query: 'beat live' })).hits[0].section).toBe('Key facts');
    expect((await call('search', { query: 'nethravathy' })).hits[0]).toMatchObject({ topic: 'tcpl-dms-integration', section: 'title' });
    expect((await call('search', { query: 'order', topic: 'ITC' })).total).toBe(1);
  });
});

describe('hand edits', () => {
  test('a page edited in an editor keeps its extra content after a tool call', async () => {
    await tcpl();
    const file = join(dir, 'tcpl-dms-integration.md');
    writeFileSync(file, `${page('tcpl-dms-integration')}\n## My notes\n\nCall Kranthi on Friday.\n\n## Open\n\n- ask about limits\n`);
    await call('log', { topic: 'tcpl-dms-integration', text: 'Something happened.', kind: 'log' });
    const text = page('tcpl-dms-integration');
    expect(text).toContain('## My notes\n\nCall Kranthi on Friday.');
    expect(text).toContain('- ask about limits');
    expect((await call('brief')).active[0].open).toEqual([{ text: 'ask about limits' }]);
  });

  test('a page dropped into the folder by hand is picked up', async () => {
    writeFileSync(join(dir, 'handmade.md'), '# Handmade\n\n## What this is\n\nWritten in an editor.\n');
    ctx.bank.reindex();
    expect(index()).toContain('- [Handmade](handmade.md) — Written in an editor.');
    expect((await call('read_topic', { topic: 'handmade' })).markdown).toContain('Written in an editor.');
  });
});
