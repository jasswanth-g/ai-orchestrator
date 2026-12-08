import { describe, expect, test } from 'bun:test';
import {
  NoSuchPoint,
  addDated,
  addEntry,
  addOpen,
  newPage,
  openPoints,
  parsePage,
  renderPage,
  section,
  setSection,
  slugify,
  summary,
  takeOpen,
} from '../src/bank/page.ts';

const SAMPLE = `# TCPL – DMS integration

- Status: paused
- Updated: 2026-12-07
- People: Nethravathy (TCPL), Kranthi
- Tags: tcpl, dms

## What this is

Pulls catalog and outlets from TCPL's Salesforce. Pushes orders back.

## Where it stands now

Orders stay in "New".

## Open

- [ ] Reply to Nethravathy (due 2026-12-07)
  Draft is in Outlook.
- [ ] Waiting on TCPL: API limits
- [x] Ticked by hand

## Log

- **2026-12-02** — Order failed on the Monday beat.
`;

describe('page format', () => {
  test('parses the header, sections and open points', () => {
    const page = parsePage(SAMPLE);
    expect(page.title).toBe('TCPL – DMS integration');
    expect(page.status).toBe('paused');
    expect(page.updated).toBe('2026-12-07');
    expect(page.people).toEqual(['Nethravathy (TCPL)', 'Kranthi']);
    expect(page.tags).toEqual(['tcpl', 'dms']);
    expect(section(page, 'state')).toBe('Orders stay in "New".');
    expect(openPoints(page)).toEqual([
      { text: 'Reply to Nethravathy', due: '2026-12-07', notes: 'Draft is in Outlook.' },
      { text: 'Waiting on TCPL: API limits' },
    ]);
  });

  test('render → parse → render is stable', () => {
    const once = renderPage(parsePage(SAMPLE));
    expect(once).toBe(SAMPLE);
    expect(renderPage(parsePage(once))).toBe(once);
  });

  test('keeps a person\'s own sections and notes under the title', () => {
    const text = `# Topic\n\n- Status: active\n- Updated: 2026-01-01\n\nMy own note.\n\n## Scratch\n\nanything\n\n## Log\n\n- **2026-01-01** — x\n`;
    const page = parsePage(text);
    addDated(page, 'log', '2026-01-02', 'y');
    const out = renderPage(page);
    expect(out).toContain('My own note.');
    expect(out).toContain('## Scratch\n\nanything');
    // Our sections come first, the person's own after them.
    expect(out.indexOf('## Log')).toBeLessThan(out.indexOf('## Scratch'));
    expect(out).toContain('- **2026-01-02** — y\n- **2026-01-01** — x');
  });

  test('a "## " line inside a code fence is not a section', () => {
    const page = parsePage('# T\n\n## Key facts\n\n```\n## not a heading\n```\n');
    expect(page.sections).toHaveLength(1);
    expect(section(page, 'facts')).toContain('## not a heading');
  });

  test('an unknown status reads as active; a missing title falls back', () => {
    const page = parsePage('- Status: whatever\n\n## Log\n\n- x\n', 'from-file-name');
    expect(page.status).toBe('active');
    expect(page.title).toBe('from-file-name');
  });

  test('sections render in a fixed order whatever order they were added in', () => {
    const page = newPage('T', '2026-01-01');
    addDated(page, 'log', '2026-01-01', 'happened');
    addOpen(page, { text: 'do it' });
    setSection(page, 'what', 'A thing.');
    const out = renderPage(page);
    expect(out.indexOf('## What this is')).toBeLessThan(out.indexOf('## Open'));
    expect(out.indexOf('## Open')).toBeLessThan(out.indexOf('## Log'));
  });

  test('multi-line entries are indented under their bullet', () => {
    const page = newPage('T', '2026-01-01');
    addEntry(page, 'facts', 'first line\nsecond line', 'bottom');
    addEntry(page, 'facts', 'another', 'bottom');
    expect(section(page, 'facts')).toBe('- first line\n  second line\n- another');
  });

  test('empty sections are left out of the page', () => {
    const page = newPage('T', '2026-01-01');
    addOpen(page, { text: 'only one' });
    takeOpen(page, 'only');
    expect(renderPage(page)).not.toContain('## Open');
  });
});

describe('open points', () => {
  test('takeOpen removes exactly the matching point', () => {
    const page = parsePage(SAMPLE);
    expect(takeOpen(page, 'api limits')).toEqual({ text: 'Waiting on TCPL: API limits' });
    expect(openPoints(page).map((p) => p.text)).toEqual(['Reply to Nethravathy']);
    expect(section(page, 'open')).toContain('- [x] Ticked by hand');
  });

  test('no match lists what is open', () => {
    const page = parsePage(SAMPLE);
    expect(() => takeOpen(page, 'nothing like this')).toThrow(NoSuchPoint);
    expect(() => takeOpen(page, 'nothing like this')).toThrow(/Reply to Nethravathy/);
  });

  test('several matches asks for more of the text and changes nothing', () => {
    const page = newPage('T', '2026-01-01');
    addOpen(page, { text: 'Reply to Manoj' });
    addOpen(page, { text: 'Reply to Nisha' });
    expect(() => takeOpen(page, 'reply')).toThrow(/matches 2 open points/);
    expect(openPoints(page)).toHaveLength(2);
  });

  test('a ticked point cannot be closed again', () => {
    expect(() => takeOpen(parsePage(SAMPLE), 'ticked')).toThrow(NoSuchPoint);
  });

  test('a plain bullet typed by hand counts as open', () => {
    const page = parsePage('# T\n\n## Open\n\n- call Kranthi\n');
    expect(openPoints(page)).toEqual([{ text: 'call Kranthi' }]);
  });
});

describe('helpers', () => {
  test('slugify', () => {
    expect(slugify('TCPL – DMS integration')).toBe('tcpl-dms-integration');
    expect(slugify('  Release 3.0.7 ')).toBe('release-3-0-7');
  });

  test('summary is the first sentence, cut when long', () => {
    expect(summary(parsePage(SAMPLE))).toBe("Pulls catalog and outlets from TCPL's Salesforce.");
    const page = newPage('T', '');
    setSection(page, 'what', 'word '.repeat(100));
    expect(summary(page, 50).length).toBeLessThanOrEqual(50);
    expect(summary(page, 50).endsWith('…')).toBe(true);
  });
});
