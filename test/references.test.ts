import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { exportUrl, References } from '../src/investigator/references.ts';

const tmp = () => `${process.env.TMPDIR ?? '/tmp'}/refs-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const bytes = (s: string) => new TextEncoder().encode(s);

describe('exportUrl', () => {
  test('Google Docs, Sheets and Slides export as text', () => {
    expect(exportUrl('https://docs.google.com/document/d/abc_1-2/edit?tab=t.0').url).toBe('https://docs.google.com/document/d/abc_1-2/export?format=txt');
    const sheet = exportUrl('https://docs.google.com/spreadsheets/d/XYZ/edit#gid=42');
    expect(sheet.url).toBe('https://docs.google.com/spreadsheets/d/XYZ/export?format=csv&gid=42');
    expect(sheet.ext).toBe('.csv');
    expect(exportUrl('https://docs.google.com/presentation/d/P1/edit').url).toBe('https://docs.google.com/presentation/d/P1/export/txt');
  });

  test('GitHub file links read raw; other pages as they are', () => {
    const gh = exportUrl('https://github.com/ONDC-Official/ONDC-RET-Specifications/blob/release-1.2.0/api/components/index.yaml');
    expect(gh.url).toBe('https://raw.githubusercontent.com/ONDC-Official/ONDC-RET-Specifications/release-1.2.0/api/components/index.yaml');
    expect(gh.ext).toBe('.yaml');
    expect(exportUrl('https://ondc.org/docs').via).toBe('web page');
  });
});

describe('References', () => {
  let server: ReturnType<typeof Bun.serve>;
  let hits = 0;
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === '/page') return new Response(`<html><head><title>Retail API</title><script>x()</script></head><body><h2>on_confirm</h2><p>payment &amp; tags v${++hits}</p><p>${'The buyer app sends on_confirm with the payment object. '.repeat(5)}</p></body></html>`, { headers: { 'Content-Type': 'text/html' } });
        if (path === '/spec.json') return Response.json({ a: 1 });
        return new Response('gone', { status: 404 });
      },
    });
  });
  afterAll(() => server.stop());

  test('adds a link as text, refreshes it, lists it in REFERENCES.md, removes it', async () => {
    const lib = new References(tmp());
    const r = await lib.addLink(`http://127.0.0.1:${server.port}/page`, '', 'ONDC on_confirm');
    expect(r.title).toBe('Retail API');
    const text = readFileSync(lib.path(r), 'utf8');
    expect(text).toContain('## on_confirm');
    expect(text).toContain('payment & tags v1');
    expect(text).not.toContain('x()');
    const index = readFileSync(lib.indexFile, 'utf8');
    expect(index).toContain('**Retail API**');
    expect(index).toContain('When to use: ONDC on_confirm');
    await lib.refresh(r.id);
    expect(readFileSync(lib.path(r), 'utf8')).toContain('v2');
    const json = await lib.addLink(`http://127.0.0.1:${server.port}/spec.json`, 'Spec');
    expect(json.file.endsWith('.json')).toBe(true);
    await expect(lib.addLink(`http://127.0.0.1:${server.port}/missing`)).rejects.toThrow("doesn't exist any more (HTTP 404)");
    await expect(lib.addLink('ftp://x')).rejects.toThrow('only http(s)');
    expect(lib.remove(r.id)).toBe(true);
    expect(existsSync(lib.path(r))).toBe(false);
    expect(lib.list().map((x) => x.title)).toEqual(['Spec']);
  });

  test('files: kept as they are, Word converted to text, unknown types refused', () => {
    const lib = new References(tmp());
    const md = lib.addFile('Retail Flow.md', bytes('# flow'), undefined, 'search → confirm');
    expect(md.title).toBe('Retail Flow.md');
    expect(readFileSync(lib.path(md), 'utf8')).toBe('# flow');
    const rtf = lib.addFile('notes.rtf', bytes('{\\rtf1\\ansi Hello ONDC}'), 'Notes');
    expect(rtf.file.endsWith('.txt')).toBe(true);
    expect(readFileSync(lib.path(rtf), 'utf8')).toContain('Hello ONDC');
    expect(() => lib.addFile('tool.exe', bytes('x'))).toThrow("can't read .exe");
    expect(lib.update(md.id, { note: '' }).note).toBeUndefined();
    expect(lib.pick([rtf.id]).map((r) => r.title)).toEqual(['Notes']);
  });

  test('a private Google file: the connector reader is tried, else a clear message', async () => {
    const signIn = Bun.serve({ port: 0, fetch: () => new Response('<html>sign in</html>', { headers: { 'Content-Type': 'text/html' } }) });
    const realFetch = globalThis.fetch;
    // Point the Google export at a server that answers like the sign-in page.
    globalThis.fetch = ((url: string, init?: RequestInit) => realFetch(String(url).startsWith('https://docs.google.com') ? `http://127.0.0.1:${signIn.port}/` : url, init)) as typeof fetch;
    try {
      const doc = 'https://docs.google.com/document/d/PRIVATE/edit';
      await expect(new References(tmp()).addLink(doc)).rejects.toThrow('Anyone with the link');
      const lib = new References(tmp(), async () => '# Private spec');
      const r = await lib.addLink(doc, 'Private');
      expect(r.via).toContain('connector');
      expect(readFileSync(lib.path(r), 'utf8')).toBe('# Private spec');
    } finally {
      globalThis.fetch = realFetch;
      signIn.stop();
    }
  });
});

test('GitHub repo and folder links read the README', () => {
  expect(exportUrl('https://github.com/ONDC-Official/developer-docs').url).toBe('https://raw.githubusercontent.com/ONDC-Official/developer-docs/HEAD/README.md');
  expect(exportUrl('https://github.com/ONDC-Official/v1.2.0-logs/tree/main/Retail/docs').url).toBe('https://raw.githubusercontent.com/ONDC-Official/v1.2.0-logs/main/Retail/docs/README.md');
});

test('Google Docs API JSON → Markdown, taken from the stream (inline or the saved file)', async () => {
  const { googleDocToMarkdown, readDocResult } = await import('../src/investigator/references.ts');
  const run = (t: string) => ({ elements: [{ textRun: { content: `${t}\n` } }] });
  const doc = {
    tabs: [{ documentTab: { body: { content: [
      { paragraph: { ...run('ONDC Auth'), paragraphStyle: { namedStyleType: 'HEADING_2' } } },
      { paragraph: run('Sign with ed25519') },
      { paragraph: { ...run('Blake2b digest'), bullet: { nestingLevel: 1 } } },
      { table: { tableRows: [{ tableCells: [{ content: [{ paragraph: run('Field') }] }, { content: [{ paragraph: run('Type') }] }] }, { tableCells: [{ content: [{ paragraph: run('a|b') }] }, { content: [{ paragraph: run('string') }] }] }] } },
    ] } } }],
  };
  expect(googleDocToMarkdown(doc)).toBe('## ONDC Auth\n\nSign with ed25519\n\n  - Blake2b digest\n\n| Field | Type |\n| --- | --- |\n| a\\|b | string |');
  const line = (content: unknown) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content }] } });
  expect(readDocResult(`{"type":"system"}\n${line(JSON.stringify({ content: doc }))}`)).toEqual({ content: doc });
  const dir = `${process.env.TMPDIR ?? '/tmp'}/tr-${Date.now()}/tool-results`;
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/read_doc-1.txt`, JSON.stringify({ content: doc }));
  expect(readDocResult(line([{ type: 'text', text: `Output too large. Saved to: ${dir}/read_doc-1.txt` }]))).toEqual({ content: doc });
  expect(readDocResult('nothing here')).toBeUndefined();
});
