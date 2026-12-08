import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Page, newPage, openPoints, parsePage, renderPage, slugify, summary } from './page.ts';

export const INDEX_FILE = 'INDEX.md';

export class NoSuchTopic extends Error {}

/**
 * The memory bank on disk: a folder of topic pages plus INDEX.md.
 * Every change is read → edit → write of one page, then the index is rebuilt,
 * so the folder is always readable on its own, with or without this server.
 */
export class MemoryBank {
  /** The folder is created on the first write, so a server that only reads never leaves an empty one behind. */
  constructor(readonly dir: string) {}

  /** Topic slugs, i.e. page file names without ".md". */
  slugs(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith('.md') && f !== INDEX_FILE && !f.startsWith('_') && !f.startsWith('.'))
      .map((f) => f.slice(0, -3))
      .sort();
  }

  all(): { slug: string; page: Page }[] {
    return this.slugs().map((slug) => ({ slug, page: this.read(slug) }));
  }

  has(topic: string): boolean {
    return existsSync(this.file(slugify(topic)));
  }

  /** Accepts the slug or the title as typed. */
  read(topic: string): Page {
    const slug = slugify(topic);
    if (!slug || !existsSync(this.file(slug))) {
      const known = this.slugs();
      throw new NoSuchTopic(
        `No topic "${topic}". ${known.length ? `Topics: ${known.join(', ')}.` : 'The bank is empty.'} Create one with write_topic.`,
      );
    }
    return parsePage(readFileSync(this.file(slug), 'utf8'), slug);
  }

  raw(topic: string): string {
    this.read(topic);
    return readFileSync(this.file(slugify(topic)), 'utf8');
  }

  /** Reads the page, applies `edit`, stamps the date, writes it back and refreshes the index. */
  change(topic: string, today: string, edit: (page: Page) => void): Page {
    const page = this.read(topic);
    edit(page);
    page.updated = today;
    this.write(slugify(topic), page);
    return page;
  }

  create(title: string, today: string, edit: (page: Page) => void = () => {}): { slug: string; page: Page } {
    const slug = slugify(title);
    if (!slug) throw new Error(`"${title}" has no letters or digits to name the page file with`);
    if (existsSync(this.file(slug))) throw new Error(`Topic "${slug}" already exists`);
    const page = newPage(title.trim(), today);
    edit(page);
    this.write(slug, page);
    return { slug, page };
  }

  /** Rebuilds INDEX.md from the pages. Safe to call any time, e.g. after hand edits. */
  reindex(): void {
    const rows = this.all();
    const line = ({ slug, page }: (typeof rows)[number]) => {
      const open = openPoints(page).length;
      const bits = [summary(page), open ? `${open} open` : '', page.updated ? `updated ${page.updated}` : ''].filter(Boolean);
      return `- [${page.title}](${slug}.md)${bits.length ? ` — ${bits.join(' · ')}` : ''}`;
    };
    const out = [
      '# Memory bank',
      '',
      'One page per topic: what it is, where it stands now, what is open, what was decided and what happened.',
      'This index is rebuilt automatically; edit the topic pages, not this file.',
    ];
    for (const [heading, status] of [
      ['Active', 'active'],
      ['Paused', 'paused'],
      ['Done', 'done'],
    ] as const) {
      const group = rows.filter((r) => r.page.status === status);
      if (group.length) out.push('', `## ${heading}`, '', ...group.map(line));
    }
    this.atomicWrite(join(this.dir, INDEX_FILE), `${out.join('\n')}\n`);
  }

  private write(slug: string, page: Page): void {
    this.atomicWrite(this.file(slug), renderPage(page));
    this.reindex();
  }

  private file(slug: string): string {
    return join(this.dir, `${slug}.md`);
  }

  /** Write to a temp file and rename, so a reader never sees half a page. */
  private atomicWrite(path: string, text: string): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  }
}
