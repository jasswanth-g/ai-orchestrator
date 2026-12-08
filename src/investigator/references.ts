import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { htmlToText } from '../ado/events.ts';

/**
 * Reference documents the agents read: ONDC protocol specs, API docs, process
 * notes. Added on the dashboard as a link (fetched to text now, refreshable) or
 * an uploaded file. Each is a file in one folder, listed in REFERENCES.md there,
 * so the locked-down Investigator / Developer sessions read them like any local
 * file — they still get no web access of their own.
 *
 * Links: Google Docs / Sheets / Slides are exported as text (the doc must be
 * shared "anyone with the link"; for private ones `readPrivate` — headless Claude
 * Code with the user's Google Docs connector — is tried). GitHub file links are
 * read raw. Any other page is fetched and stripped to text.
 */

export interface Reference {
  id: string;
  title: string;
  kind: 'link' | 'file';
  /** The URL, or the uploaded file's name. */
  source: string;
  /** What it covers / when to use it — shown to the agents in REFERENCES.md. */
  note?: string;
  /** File name inside the folder. */
  file: string;
  bytes: number;
  addedAt: string;
  fetchedAt?: string;
  /** How a link was read, e.g. "Google Doc export". */
  via?: string;
}

const MAX_BYTES = 8 * 1024 * 1024;
/** Kept as they are: Claude Code's Read handles these directly (PDF, images, text). */
const AS_IS = new Set(['.pdf', '.md', '.txt', '.csv', '.json', '.yaml', '.yml', '.xml', '.html', '.png', '.jpg', '.jpeg', '.ts', '.js', '.sql']);
/** Converted to text with macOS textutil. */
const CONVERT = new Set(['.docx', '.doc', '.rtf', '.odt', '.pages', '.webarchive']);

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'doc';

/** Where a link's text can be read from without a login, and what to call it. */
export function exportUrl(raw: string): { url: string; via: string; ext: string } {
  const u = new URL(raw);
  const g = /^\/(document|spreadsheets|presentation)\/d\/([\w-]+)/.exec(u.pathname);
  if (u.hostname === 'docs.google.com' && g) {
    const [, kind, id] = g;
    if (kind === 'document') return { url: `https://docs.google.com/document/d/${id}/export?format=txt`, via: 'Google Doc export', ext: '.txt' };
    if (kind === 'spreadsheets') {
      const gid = /gid=(\d+)/.exec(u.hash + u.search)?.[1];
      return { url: `https://docs.google.com/spreadsheets/d/${id}/export?format=csv${gid ? `&gid=${gid}` : ''}`, via: 'Google Sheet export (one tab)', ext: '.csv' };
    }
    return { url: `https://docs.google.com/presentation/d/${id}/export/txt`, via: 'Google Slides export', ext: '.txt' };
  }
  const gh = /^\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(u.pathname);
  if (u.hostname === 'github.com' && gh) {
    const ext = extname(gh[3]!).toLowerCase();
    return { url: `https://raw.githubusercontent.com/${gh[1]}/${gh[2]}/${gh[3]}`, via: 'GitHub raw file', ext: AS_IS.has(ext) ? ext : '.txt' };
  }
  // A repo's front page (or a folder in it): its README, raw.
  const repo = /^\/([^/]+)\/([^/]+?)(?:\/tree\/(.+?))?\/?$/.exec(u.pathname);
  if (u.hostname === 'github.com' && repo) {
    const [, owner, name, tree] = repo;
    const [ref = 'HEAD', ...dir] = (tree ?? '').split('/').filter(Boolean);
    return { url: `https://raw.githubusercontent.com/${owner}/${name}/${ref}/${[...dir, 'README.md'].join('/')}`, via: 'GitHub README', ext: '.md' };
  }
  return { url: raw, via: 'web page', ext: '' };
}

/** A shared Google file's name, from its page title ("Name - Google Docs"). */
async function googleTitle(url: string): Promise<string | undefined> {
  if (!url.startsWith('https://docs.google.com/')) return undefined;
  try {
    const html = await (await fetch(url, { signal: AbortSignal.timeout(15_000) })).text();
    return /<title>([^<]+?)(?: - Google (?:Docs|Sheets|Slides))?<\/title>/.exec(html)?.[1]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Reads a private Google Doc some other way (the user's own login); undefined = can't. */
export type ReadPrivate = (url: string) => Promise<string | undefined>;

export class References {
  readonly dir: string;
  readonly indexFile: string;
  private readonly db: string;

  constructor(dir: string, private readonly readPrivate?: ReadPrivate) {
    this.dir = dir;
    this.indexFile = join(dir, 'REFERENCES.md');
    this.db = join(dir, 'references.json');
  }

  list(): Reference[] {
    if (!existsSync(this.db)) return [];
    try {
      return JSON.parse(readFileSync(this.db, 'utf8')) as Reference[];
    } catch {
      return [];
    }
  }

  get(id: string): Reference | undefined {
    return this.list().find((r) => r.id === id);
  }

  path(r: Reference): string {
    return join(this.dir, r.file);
  }

  async addLink(url: string, title?: string, note?: string): Promise<Reference> {
    let parsed: URL;
    try {
      parsed = new URL(url.trim());
    } catch {
      throw new Error('not a valid link');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('only http(s) links');
    const id = this.newId();
    const { text, via, ext, pageTitle } = await this.fetchLink(parsed.href);
    const name = title?.trim() || pageTitle || (await googleTitle(parsed.href)) || parsed.hostname + parsed.pathname;
    const file = `${id}-${slug(name)}${ext}`;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, file), text);
    const now = new Date().toISOString();
    return this.save({ id, title: name, kind: 'link', source: parsed.href, note: note?.trim() || undefined, file, bytes: Buffer.byteLength(text), addedAt: now, fetchedAt: now, via });
  }

  /** Saves an uploaded file; Word / RTF / Pages are converted to text so the agents can read them. */
  addFile(name: string, data: Uint8Array, title?: string, note?: string): Reference {
    if (data.byteLength > MAX_BYTES) throw new Error(`file is larger than ${MAX_BYTES / 1024 / 1024} MB`);
    const ext = extname(name).toLowerCase();
    if (!AS_IS.has(ext) && !CONVERT.has(ext)) throw new Error(`can't read ${ext || 'files without an extension'} — use PDF, Word, text, Markdown, CSV, JSON, YAML or an image`);
    const id = this.newId();
    const base = `${id}-${slug(title?.trim() || name.replace(/\.[^.]+$/, ''))}`;
    let file = `${base}${ext}`;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, file), data);
    if (CONVERT.has(ext)) {
      const out = join(this.dir, `${base}.txt`);
      const r = Bun.spawnSync(['textutil', '-convert', 'txt', '-output', out, join(this.dir, file)], { stderr: 'pipe' });
      rmSync(join(this.dir, file), { force: true });
      if (r.exitCode !== 0 || !existsSync(out)) throw new Error(`couldn't convert ${name} to text: ${r.stderr.toString().trim() || `exit ${r.exitCode}`}`);
      file = `${base}.txt`;
    }
    return this.save({ id, title: title?.trim() || name, kind: 'file', source: name, note: note?.trim() || undefined, file, bytes: statSync(join(this.dir, file)).size, addedAt: new Date().toISOString() });
  }

  /** Fetches a link again (the doc changed). */
  async refresh(id: string): Promise<Reference> {
    const r = this.get(id);
    if (!r) throw new Error('no such reference');
    if (r.kind !== 'link') throw new Error('only links can be refreshed — upload the file again');
    const { text, via } = await this.fetchLink(r.source);
    writeFileSync(this.path(r), text);
    return this.save({ ...r, bytes: Buffer.byteLength(text), fetchedAt: new Date().toISOString(), via });
  }

  update(id: string, patch: { title?: string; note?: string }): Reference {
    const r = this.get(id);
    if (!r) throw new Error('no such reference');
    return this.save({ ...r, ...(patch.title?.trim() ? { title: patch.title.trim() } : {}), ...(patch.note !== undefined ? { note: patch.note.trim() || undefined } : {}) });
  }

  remove(id: string): boolean {
    const r = this.get(id);
    if (!r) return false;
    rmSync(this.path(r), { force: true });
    this.write(this.list().filter((x) => x.id !== id));
    return true;
  }

  /** Paths of these references, for an investigation the developer attached them to. */
  pick(ids: string[]): Reference[] {
    const all = this.list();
    return ids.map((id) => {
      const r = all.find((x) => x.id === id);
      if (!r) throw new Error(`no reference ${id}`);
      return r;
    });
  }

  private async fetchLink(url: string): Promise<{ text: string; via: string; ext: string; pageTitle?: string }> {
    const target = exportUrl(url);
    const google = target.via.startsWith('Google');
    let res: Response | undefined;
    try {
      res = await fetch(target.url, { redirect: 'follow', signal: AbortSignal.timeout(30_000), headers: { 'User-Agent': 'Mozilla/5.0 agents-reference-reader' } });
    } catch (err) {
      if (!google) throw new Error(`couldn't fetch the link: ${err instanceof Error ? err.message : err}`);
    }
    // A private Google file redirects to the sign-in page (HTML) instead of the export.
    const signIn = !!res && (new URL(res.url).hostname === 'accounts.google.com' || (google && (res.headers.get('content-type') ?? '').includes('text/html')));
    if (res && (res.status === 404 || res.status === 410)) throw new Error(`that ${google ? 'Google file' : 'page'} doesn't exist any more (HTTP ${res.status}) — check the link`);
    if (!res || !res.ok || signIn) {
      if (google && this.readPrivate) {
        const text = await this.readPrivate(url).catch(() => undefined);
        if (text?.trim()) return { text, via: 'Google Docs connector (your login)', ext: '.md' };
      }
      throw new Error(
        google
          ? 'this Google file is private — share it as "Anyone with the link can view", or download it and upload the file'
          : `couldn't fetch the link: HTTP ${res?.status ?? '?'}`,
      );
    }
    const len = Number(res.headers.get('content-length') ?? 0);
    if (len > MAX_BYTES) throw new Error('the document is too large (over 8 MB)');
    const type = res.headers.get('content-type') ?? '';
    const body = await res.text();
    if (target.ext) return { text: body, via: target.via, ext: target.ext };
    if (type.includes('html')) {
      const pageTitle = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(body)?.[1]?.trim();
      // The page's own content when it marks it (<main> / <article>), not the site's menus.
      const content = /<main[\s\S]*<\/main>/i.exec(body)?.[0] ?? /<article[\s\S]*<\/article>/i.exec(body)?.[0] ?? body;
      const main = content.replace(/<(script|style|nav|header|footer|svg|noscript|aside)[\s\S]*?<\/\1>/gi, '');
      const text = htmlToText(main.replace(/<h[1-6][^>]*>/gi, '\n## '));
      // Pages drawn by JavaScript arrive nearly empty — don't save a useless reference.
      if (text.length < 200) throw new Error('the page has almost no text without a browser (it is built by JavaScript) — save it as PDF (Print → Save as PDF) and upload the file');
      return { text: `Source: ${url}\n\n${text}`, via: target.via, ext: '.md', pageTitle };
    }
    const ext = type.includes('json') ? '.json' : type.includes('yaml') ? '.yaml' : type.includes('csv') ? '.csv' : '.txt';
    return { text: body, via: target.via, ext };
  }

  private newId(): string {
    const ids = this.list().map((r) => Number(r.id)).filter(Number.isFinite);
    return String(Math.max(0, ...ids) + 1);
  }

  private save(r: Reference): Reference {
    const all = this.list().filter((x) => x.id !== r.id);
    this.write([...all, r].sort((a, b) => Number(a.id) - Number(b.id)));
    return r;
  }

  private write(all: Reference[]): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.db, JSON.stringify(all, null, 2));
    writeFileSync(this.indexFile, indexMarkdown(all, this.dir));
  }
}

/** REFERENCES.md: what each document is and where it is, for the agents. */
export function indexMarkdown(all: Reference[], dir: string): string {
  const lines = all.map((r) => `- **${r.title}** — \`${join(dir, r.file)}\`${r.note ? `\n  When to use: ${r.note}` : ''}\n  Source: ${r.source}${r.fetchedAt ? ` (read ${r.fetchedAt.slice(0, 10)})` : ''}`);
  return `# Reference documents

Added by the developer: protocol specs (ONDC etc.), API docs, process notes. Read the ones that
match the item you're working on — open the file at the path shown. Cite what you used.

${lines.join('\n') || '(none yet)'}
`;
}

const READ_DOC = 'mcp__claude_ai_Google_Docs__read_doc';

/* Google Docs API document JSON → Markdown: headings, paragraphs, bullets, tables (all tabs). */
type DocEl = { paragraph?: { elements?: Array<{ textRun?: { content?: string } }>; paragraphStyle?: { namedStyleType?: string }; bullet?: { nestingLevel?: number } }; table?: { tableRows?: Array<{ tableCells?: Array<{ content?: DocEl[] }> }> } };
type DocTab = { documentTab?: { body?: { content?: DocEl[] } }; tabProperties?: { title?: string }; childTabs?: DocTab[] };

export function googleDocToMarkdown(doc: { title?: string; body?: { content?: DocEl[] }; tabs?: DocTab[] }): string {
  const para = (p: NonNullable<DocEl['paragraph']>) => (p.elements ?? []).map((e) => e.textRun?.content ?? '').join('').replace(/\n$/, '');
  const blocks = (content: DocEl[] = []): string[] =>
    content.flatMap((el) => {
      if (el.paragraph) {
        const text = para(el.paragraph).trim();
        if (!text) return [];
        const h = /^HEADING_(\d)$/.exec(el.paragraph.paragraphStyle?.namedStyleType ?? '')?.[1] ?? (el.paragraph.paragraphStyle?.namedStyleType === 'TITLE' ? '1' : undefined);
        if (h) return [`${'#'.repeat(Number(h))} ${text}`];
        if (el.paragraph.bullet) return [`${'  '.repeat(el.paragraph.bullet.nestingLevel ?? 0)}- ${text}`];
        return [text];
      }
      if (el.table) {
        const rows = (el.table.tableRows ?? []).map((r) => `| ${(r.tableCells ?? []).map((c) => blocks(c.content).join(' ').replace(/\|/g, '\\|')).join(' | ')} |`);
        if (rows.length) rows.splice(1, 0, `|${' --- |'.repeat((el.table.tableRows?.[0]?.tableCells ?? []).length)}`);
        return [rows.join('\n')];
      }
      return [];
    });
  const tabs = (list: DocTab[] = []): string[] => list.flatMap((t) => [...(list.length > 1 && t.tabProperties?.title ? [`# ${t.tabProperties.title}`] : []), ...blocks(t.documentTab?.body?.content), ...tabs(t.childTabs)]);
  const out = doc.tabs?.length ? tabs(doc.tabs) : blocks(doc.body?.content);
  return out.join('\n\n');
}

/** The read_doc result in a stream-json transcript: inline, or the file Claude Code saved a large one to. */
export function readDocResult(stream: string): unknown {
  for (const line of stream.split('\n')) {
    if (!line.includes('tool_result')) continue;
    let msg: { type?: string; message?: { content?: Array<{ type?: string; content?: unknown }> } };
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    for (const block of msg.message?.content ?? []) {
      if (block.type !== 'tool_result') continue;
      const text = typeof block.content === 'string' ? block.content : Array.isArray(block.content) ? block.content.map((c: { text?: string }) => c.text ?? '').join('') : '';
      const saved = /(\/[^\s`'"]+\/tool-results\/[^\s`'"]+\.(?:txt|json))/.exec(text)?.[1];
      const raw = saved && existsSync(saved) ? readFileSync(saved, 'utf8') : text;
      try {
        return JSON.parse(raw);
      } catch {
        /* not the document */
      }
    }
  }
  return undefined;
}

/**
 * Private Google Docs: headless Claude Code makes one read_doc call with the
 * user's claude.ai Google Docs connector; the document comes from the tool
 * result itself (not retyped by the model) and is turned into Markdown here.
 * Only that tool is allowed; no hooks, no local servers.
 */
export const claudeReadGoogleDoc: ReadPrivate = async (url) => {
  if (!/docs\.google\.com\/document\//.test(url)) return undefined;
  const settings = { disableAllHooks: true, permissions: { defaultMode: 'dontAsk', allow: [READ_DOC] } };
  const proc = Bun.spawn(
    [
      'claude', '-p',
      `Call ${READ_DOC} once for this document: ${url}\nThen reply only DONE (or CANNOT_READ if the call failed). Don't summarise it.`,
      '--tools', '',
      '--disallowedTools', 'mcp__todo-brain', 'mcp__whatsapp',
      '--settings', JSON.stringify(settings),
      '--no-session-persistence',
      '--output-format', 'stream-json', '--verbose',
      '--model', 'haiku',
    ],
    { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', cwd: process.env.TMPDIR ?? '/tmp' },
  );
  const timer = setTimeout(() => proc.kill(), 180_000);
  const out = await new Response(proc.stdout).text();
  clearTimeout(timer);
  await proc.exited;
  const r = readDocResult(out) as { content?: Parameters<typeof googleDocToMarkdown>[0] } | undefined;
  const doc = r?.content ?? (r as Parameters<typeof googleDocToMarkdown>[0] | undefined);
  const md = doc ? googleDocToMarkdown(doc) : '';
  return md.trim() ? `Source: ${url}\n\n${md}` : undefined;
};
