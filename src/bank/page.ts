/**
 * One topic = one markdown page. This file is the page format: parse, edit, render.
 * Pure text in, text out; nothing here touches the disk.
 *
 *   # TCPL – DMS integration
 *
 *   - Status: active
 *   - Updated: 2026-12-07
 *   - People: Nethravathy (TCPL), Kranthi
 *   - Tags: tcpl, dms
 *
 *   ## What this is          prose, for someone who has never seen the topic
 *   ## Where it stands now   prose, rewritten each time (never appended)
 *   ## Open                  - [ ] things still to do or waiting on someone
 *   ## Key facts             - things that stay true and are worth knowing
 *   ## Decisions             - **2026-10-26** — what was decided and why
 *   ## Log                   - **2026-12-02** — what happened, newest first
 *   ## Files                 - `path` — what it is
 *
 * A section's body is kept as the text a person would type, so hand edits and
 * extra sections survive a round trip.
 */

export const STATUSES = ['active', 'paused', 'done'] as const;
export type Status = (typeof STATUSES)[number];

export const SECTIONS = {
  what: 'What this is',
  state: 'Where it stands now',
  open: 'Open',
  facts: 'Key facts',
  decisions: 'Decisions',
  log: 'Log',
  files: 'Files',
} as const;
export type SectionKey = keyof typeof SECTIONS;
const SECTION_ORDER = Object.values(SECTIONS) as string[];

export interface Page {
  title: string;
  status: Status;
  /** YYYY-MM-DD of the last change made through the tools. */
  updated: string;
  people: string[];
  tags: string[];
  /** Header lines we don't own (a person's own notes under the title). */
  preamble: string;
  /** In page order; includes sections we don't know about. */
  sections: { heading: string; body: string }[];
}

export interface OpenPoint {
  text: string;
  /** YYYY-MM-DD */
  due?: string;
  notes?: string;
}

export const newPage = (title: string, today: string): Page => ({
  title,
  status: 'active',
  updated: today,
  people: [],
  tags: [],
  preamble: '',
  sections: [],
});

/** "TCPL – DMS integration" → "tcpl-dms-integration". Also the file name. */
export const slugify = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

const csv = (s: string) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

const META = /^- (Status|Updated|People|Tags):\s*(.*)$/i;
const FENCE = /^(```|~~~)/;

export function parsePage(text: string, fallbackTitle = 'Untitled'): Page {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const page = newPage(fallbackTitle, '');
  const preamble: string[] = [];
  let current: { heading: string; lines: string[] } | undefined;
  let titled = false;
  let fenced = false;

  const flush = () => {
    if (current) page.sections.push({ heading: current.heading, body: current.lines.join('\n').trim() });
  };

  for (const line of lines) {
    if (FENCE.test(line)) fenced = !fenced;
    const h2 = !fenced && /^## +(.+?)\s*$/.exec(line);
    if (h2) {
      flush();
      current = { heading: h2[1]!, lines: [] };
      continue;
    }
    if (current) {
      current.lines.push(line);
      continue;
    }
    const h1 = !titled && /^# +(.+?)\s*$/.exec(line);
    if (h1) {
      page.title = h1[1]!;
      titled = true;
      continue;
    }
    const meta = META.exec(line);
    if (!meta) {
      preamble.push(line);
      continue;
    }
    const value = meta[2]!.trim();
    switch (meta[1]!.toLowerCase()) {
      case 'status':
        page.status = (STATUSES as readonly string[]).includes(value.toLowerCase()) ? (value.toLowerCase() as Status) : 'active';
        break;
      case 'updated':
        page.updated = value;
        break;
      case 'people':
        page.people = csv(value);
        break;
      case 'tags':
        page.tags = csv(value);
        break;
    }
  }
  flush();
  page.preamble = preamble.join('\n').trim();
  return page;
}

export function renderPage(page: Page): string {
  const out = [`# ${page.title}`, ''];
  out.push(`- Status: ${page.status}`, `- Updated: ${page.updated}`);
  if (page.people.length) out.push(`- People: ${page.people.join(', ')}`);
  if (page.tags.length) out.push(`- Tags: ${page.tags.join(', ')}`);
  if (page.preamble) out.push('', page.preamble);

  // Our sections first, in a fixed order; a person's own sections keep their place after them.
  const rank = (h: string) => {
    const i = SECTION_ORDER.indexOf(h);
    return i === -1 ? SECTION_ORDER.length : i;
  };
  const ordered = page.sections
    .map((s, i) => ({ s, i }))
    .sort((a, b) => rank(a.s.heading) - rank(b.s.heading) || a.i - b.i);
  for (const { s } of ordered) {
    if (!s.body.trim()) continue;
    out.push('', `## ${s.heading}`, '', s.body.trim());
  }
  return `${out.join('\n')}\n`;
}

export const section = (page: Page, key: SectionKey): string =>
  page.sections.find((s) => s.heading === SECTIONS[key])?.body ?? '';

export function setSection(page: Page, key: SectionKey, body: string): void {
  const found = page.sections.find((s) => s.heading === SECTIONS[key]);
  if (found) found.body = body.trim();
  else page.sections.push({ heading: SECTIONS[key], body: body.trim() });
}

/**
 * A list section as blocks: each `- ` line plus the lines under it until the
 * next one. Text before the first bullet is the lead and is kept.
 */
export function splitEntries(body: string): { lead: string; entries: string[] } {
  const lead: string[] = [];
  const entries: string[][] = [];
  for (const line of body.split('\n')) {
    if (/^[-*] /.test(line)) entries.push([line]);
    else if (entries.length) entries[entries.length - 1]!.push(line);
    else lead.push(line);
  }
  return { lead: lead.join('\n').trim(), entries: entries.map((e) => e.join('\n').trimEnd()) };
}

const joinEntries = (lead: string, entries: string[]) => [lead, entries.join('\n')].filter(Boolean).join('\n\n');

/** "- first line" with every further line indented under the bullet. */
const bullet = (text: string) =>
  `- ${text
    .trim()
    .split('\n')
    .map((l, i) => (i === 0 ? l : `  ${l.trim()}`))
    .join('\n')}`;

export function addEntry(page: Page, key: SectionKey, text: string, where: 'top' | 'bottom'): void {
  const { lead, entries } = splitEntries(section(page, key));
  if (where === 'top') entries.unshift(bullet(text));
  else entries.push(bullet(text));
  setSection(page, key, joinEntries(lead, entries));
}

/** Dated entries (log, decisions) go newest first. */
export const addDated = (page: Page, key: SectionKey, date: string, text: string) =>
  addEntry(page, key, `**${date}** — ${text}`, 'top');

const OPEN_LINE = /^[-*] \[( |x|X)\] (.*)$/;
const DUE = /\s*\(due (\d{4}-\d{2}-\d{2})\)\s*$/;

/** Unticked points in the Open section. A person may tick one by hand; ticked ones no longer count. */
export function openPoints(page: Page): OpenPoint[] {
  return splitEntries(section(page, 'open'))
    .entries.map(readOpen)
    .filter((p): p is OpenPoint => p !== undefined);
}

function readOpen(entry: string): OpenPoint | undefined {
  const [first = '', ...rest] = entry.split('\n');
  // A plain "- text" someone typed by hand counts as open too.
  const m = OPEN_LINE.exec(first);
  if (m && m[1] !== ' ') return undefined;
  const line = m ? m[2]! : first.replace(/^[-*] /, '');
  const due = DUE.exec(line)?.[1];
  const notes = rest.map((l) => l.trim()).join('\n').trim();
  return { text: line.replace(DUE, '').trim(), ...(due ? { due } : {}), ...(notes ? { notes } : {}) };
}

export function addOpen(page: Page, point: OpenPoint): void {
  const head = `[ ] ${point.text.trim()}${point.due ? ` (due ${point.due})` : ''}`;
  addEntry(page, 'open', point.notes ? `${head}\n${point.notes}` : head, 'bottom');
}

export class NoSuchPoint extends Error {}

/**
 * Takes the one open point whose text contains every word of `match` out of
 * the Open section and returns it. Zero or several matches is an error that
 * lists what is there, so the caller can be more specific.
 */
export function takeOpen(page: Page, match: string): OpenPoint {
  const { lead, entries } = splitEntries(section(page, 'open'));
  const words = match.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = entries
    .map((entry, i) => ({ i, point: readOpen(entry) }))
    .filter((e): e is { i: number; point: OpenPoint } => e.point !== undefined)
    .filter(({ point }) => words.every((w) => point.text.toLowerCase().includes(w)));
  if (hits.length !== 1) {
    const listed = (hits.length ? hits.map((h) => h.point) : openPoints(page)).map((p) => `  - ${p.text}`).join('\n');
    throw new NoSuchPoint(
      hits.length
        ? `"${match}" matches ${hits.length} open points; use more of the text:\n${listed}`
        : `No open point matches "${match}". Open points:\n${listed || '  (none)'}`,
    );
  }
  const hit = hits[0]!;
  entries.splice(hit.i, 1);
  setSection(page, 'open', joinEntries(lead, entries));
  return hit.point;
}

/** First sentence of "What this is", for the index. */
export function summary(page: Page, max = 160): string {
  const text = section(page, 'what').replace(/\s+/g, ' ').trim();
  const first = /^.*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text;
  return first.length > max ? `${first.slice(0, max - 1).trimEnd()}…` : first;
}
