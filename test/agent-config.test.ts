import { describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AdoClient } from '../src/ado/client.ts';
import { agentsDashboard } from '../src/agents-dashboard/routes.ts';
import { Prompts, withMe } from '../src/agents-prompts.ts';
import { BugNotes, Settings } from '../src/agents-settings.ts';
import { ActivityLog } from '../src/events/activity.ts';
import { Investigator, type Terminal } from '../src/investigator/service.ts';
import { projectSlug, readConversation } from '../src/investigator/transcript.ts';
import { InMemoryStore } from '../src/store/in-memory.ts';
import { ReportsDb } from '../src/store/reports.ts';
import { systemPrompt } from '../src/whatsapp/triage.ts';

const tmp = () => `${process.env.TMPDIR ?? '/tmp'}/cfg-${Date.now()}-${Math.random().toString(36).slice(2)}`.replace(/\/\//g, '/');
const git = (cwd: string, ...args: string[]) => Bun.spawnSync(['git', ...args], { cwd });
const clone = (root: string, name: string, remote: string) => {
  mkdirSync(join(root, name), { recursive: true });
  git(join(root, name), 'init', '-q');
  git(join(root, name), 'remote', 'add', 'origin', remote);
};

describe('prompts', () => {
  test('defaults come from prompts/; an edit is an override in the state folder; reset removes it', () => {
    const dir = tmp();
    const p = new Prompts(dir);
    expect(p.file('investigator')).toBe(p.defaultFile('investigator'));
    expect(p.text('investigator')).toContain('# Investigator');

    p.set('investigator', 'Be brief.\r\n');
    expect(p.file('investigator')).toBe(join(dir, 'investigator.md'));
    expect(p.text('investigator')).toBe('Be brief.\n');
    expect(p.list('investigator')).toMatchObject([{ name: 'investigator', edited: true }]);
    expect(readFileSync(p.defaultFile('investigator'), 'utf8')).toContain('# Investigator'); // repo file untouched

    p.reset('investigator');
    expect(p.edited('investigator')).toBe(false);
    expect(() => p.set('developer', '   ')).toThrow(/empty/);
    // Saving the default text unchanged is no edit.
    p.set('developer', readFileSync(p.defaultFile('developer'), 'utf8'));
    expect(p.edited('developer')).toBe(false);
    expect(p.list('messenger').map((x) => x.name)).toEqual(['whatsapp-triage', 'whatsapp-draft', 'teams-reply']);
  });

  test('WhatsApp prompts fill {{me}}; an edited prompt replaces the default', () => {
    expect(withMe('Hi.{{me}} Bye.', ['Jass'])).toBe('Hi. They may be called: Jass. Bye.');
    expect(withMe('Hi.{{me}} Bye.', [])).toBe('Hi. Bye.');
    expect(systemPrompt({ names: ['Jass'] })).toContain('They may be called: Jass.');
    expect(systemPrompt({ names: ['Jass'] })).not.toContain('{{me}}');
    expect(systemPrompt({ names: [] }, 'Only bugs.{{me}}')).toBe('Only bugs.');
  });
});

describe('agent settings', () => {
  test('defaults: Developer starts in auto; invalid values are refused; saved to disk', () => {
    const file = join(tmp(), 's.json');
    const s = new Settings(file, { watch: [], keywords: [] });
    expect(s.agents.developer).toEqual({ model: '', permissionMode: 'auto' });
    expect(s.agents.investigator.repos).toEqual([]);
    expect(() => s.setAgent('developer', { permissionMode: 'bypassPermissions' as never })).toThrow(/permissionMode/);
    expect(() => s.setAgent('investigator', { repos: ['../etc'] })).toThrow(/repos/);
    expect(() => s.setAgent('investigator', { model: 'opus; rm -rf /' })).toThrow(/model/);
    expect(() => s.setAgent('messenger', { repos: [] } as never)).toThrow(/unknown setting/);
    s.setAgent('investigator', { repos: ['b', 'a', 'a'], model: 'sonnet' });
    expect(new Settings(file, { watch: [], keywords: [] }).agents.investigator).toEqual({ model: 'sonnet', repos: ['a', 'b'] });
  });
});

describe('conversation from the transcript', () => {
  test('only what you and Claude wrote; busy while a tool runs or your message has no reply', () => {
    const projects = tmp();
    const cwd = '/x/.todo-brain/investigations/bug-9';
    mkdirSync(join(projects, projectSlug(cwd)), { recursive: true });
    const lines = [
      { type: 'user', timestamp: 't1', message: { content: 'Investigate bug 9' } },
      { type: 'user', isMeta: true, message: { content: 'meta' } },
      { type: 'assistant', timestamp: 't2', message: { content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Looking at cart.ts' }, { type: 'tool_use', name: 'Read' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'file' }] } },
      { type: 'assistant', timestamp: 't3', message: { content: [{ type: 'text', text: 'Saved v1.' }] } },
      { type: 'user', message: { content: '<command-name>/clear</command-name>' } },
      { type: 'system', content: 'x' },
    ];
    const file = join(projects, projectSlug(cwd), 'sess-1.jsonl');
    writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n{"type":"user","mess`);
    expect(readConversation(cwd, 'sess-1', projects)).toEqual({
      messages: [
        { from: 'you', text: 'Investigate bug 9', at: 't1' },
        { from: 'claude', text: 'Looking at cart.ts', at: 't2' },
        { from: 'claude', text: 'Saved v1.', at: 't3' },
      ],
      busy: false,
    });
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n${JSON.stringify({ type: 'user', timestamp: 't4', message: { content: 'why?' } })}\n`);
    expect(readConversation(cwd, 'sess-1', projects)).toMatchObject({ busy: true, messages: { length: 4 } });
    expect(readConversation(cwd, 'nope', projects)).toEqual({ messages: [], busy: false, missing: true });
    expect(readConversation(cwd, '../../etc/passwd', projects).missing).toBe(true);
  });
});

describe('Investigator with dashboard settings', () => {
  const fakeAdo = {
    bugUrl: (id: number) => `https://ado/${id}`,
    workItem: async (id: number) => ({ id, fields: { 'System.Title': 'Total wrong', 'System.WorkItemType': 'Bug', 'System.State': 'Active' }, relations: [] }),
    commentThread: async () => [],
  } as unknown as AdoClient;

  const make = (config: { model: string; repos: string[] }) => {
    const state = tmp();
    const repos = join(tmp(), 'GitHub');
    clone(repos, 'bms-order-service', 'https://dev.azure.com/xavica/p/_git/bms-order-service');
    clone(repos, 'pre-order-service', 'https://dev.azure.com/xavica/p/_git/pre-order-service');
    clone(repos, 'my-tool', 'https://github.com/me/my-tool.git');
    const term: Terminal & { typed: string[]; focused: string[]; opened: string[]; alive: boolean } = {
      typed: [], focused: [], opened: [], alive: true,
      openWindow(c) { this.opened.push(c); return `it-${this.opened.length}`; },
      sessionAlive() { return this.alive; },
      focus(id) { this.focused.push(id); return true; },
      type(_id, l) { this.typed.push(l); return true; },
    };
    const prompts = new Prompts(join(state, 'prompts'));
    const store = new InMemoryStore();
    const inv = new Investigator({ stateDir: state, reposRoot: repos, repoRemote: 'dev.azure.com/xavica', store, reports: new ReportsDb(':memory:'), reportsPath: '/tmp/b.db', bugNotes: new BugNotes(join(state, 'n.json')), activity: new ActivityLog(join(state, 'a.jsonl')), ado: fakeAdo, terminal: term, config: () => config, prompts, projectsDir: join(state, 'projects') });
    return { inv, term, repos, prompts, state, store };
  };

  test('picked repos: reads only those (a GitHub one too), the first message names them, REPOS.md gains them', async () => {
    const { inv, repos, state } = make({ model: 'opus', repos: ['pre-order-service', 'my-tool'] });
    await inv.start(9);
    const ws = inv.workspace(9);
    const allow: string[] = JSON.parse(readFileSync(join(ws, 'settings.json'), 'utf8')).permissions.allow;
    expect(allow.filter((r) => r.startsWith('Read(') && r.includes('GitHub'))).toEqual([`Read(/${repos}/my-tool/**)`, `Read(/${repos}/pre-order-service/**)`]);
    const run = readFileSync(join(ws, 'run.sh'), 'utf8');
    expect(run).toContain(`Look only in these repos: my-tool (${repos}/my-tool), pre-order-service (${repos}/pre-order-service).`);
    expect(run).toContain("--model 'opus'");
    const known = readFileSync(join(state, 'investigator', 'REPOS.md'), 'utf8');
    expect(known).toContain('## my-tool\n');
    expect(known).not.toContain('## bms-order-service\n');
  });

  test('nothing picked: every work repo, the whole folder readable (as before); edited prompt is used', async () => {
    const { inv, repos, prompts, state } = make({ model: '', repos: [] });
    prompts.set('investigator', 'Custom investigator prompt');
    await inv.start(9);
    const ws = inv.workspace(9);
    const allow: string[] = JSON.parse(readFileSync(join(ws, 'settings.json'), 'utf8')).permissions.allow;
    expect(allow).toContain(`Read(/${repos}/**)`);
    const run = readFileSync(join(ws, 'run.sh'), 'utf8');
    expect(run).toContain(`--append-system-prompt-file '${join(state, 'prompts', 'investigator.md')}'`);
    expect(run).not.toContain('--model');
    const known = readFileSync(join(state, 'investigator', 'REPOS.md'), 'utf8');
    expect(known).toContain('## bms-order-service\n');
    expect(known).not.toContain('## my-tool\n');
  });

  test('chat: a message is typed into the live session without stealing focus; resumes a closed one', async () => {
    const { inv, term } = make({ model: '', repos: [] });
    const started = await inv.start(9);
    expect(await inv.message(9, 'why not pre-order-service?')).toBe('sent');
    expect(term.typed).toEqual(['why not pre-order-service?']);
    expect(term.focused).toEqual([]);
    await expect(inv.message(9, '  ')).rejects.toThrow(/write a message/);
    term.alive = false;
    expect(await inv.message(9, 'still there?')).toBe('resumed');
    expect(readFileSync(join(inv.workspace(9), 'resume.sh'), 'utf8')).toContain(`'still there?' --resume ${started.sessionId}`);
    expect(inv.conversation(9)).toMatchObject({ messages: [], missing: true, live: false });
  });
});

describe('dashboard routes for settings, prompts and chat', () => {
  const setup = () => {
    const state = tmp();
    const repos = join(state, 'GitHub');
    clone(repos, 'shop', 'https://github.com/me/shop.git');
    const settings = new Settings(join(state, 's.json'), { watch: [], keywords: [] });
    const prompts = new Prompts(join(state, 'prompts'));
    const messages: any[] = [];
    const investigator = { message: async (id: number, text: string) => (messages.push({ id, text }), 'sent'), conversation: () => ({ messages: [{ from: 'claude', text: 'hi', at: '' }], busy: false, live: true }) } as any;
    const handle = agentsDashboard({ port: 4320, store: new InMemoryStore(), receivers: [], activity: new ActivityLog(join(state, 'a')), adoOn: true, settings, bugNotes: new BugNotes(join(state, 'n')), prompts, reposRoot: repos, investigator });
    const req = (path: string, body?: unknown) =>
      handle(new Request(`http://127.0.0.1:4320${path}`, body === undefined ? { headers: { host: '127.0.0.1:4320' } } : { method: 'POST', headers: { host: '127.0.0.1:4320', 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    return { req, settings, prompts, messages };
  };

  test('settings: read and save per agent; repos listed from the folder', async () => {
    const { req, settings } = setup();
    const inv: any = await (await req("/api/agents/investigator/settings"))!.json();
    expect(inv.repos).toEqual([{ name: 'shop', remote: 'https://github.com/me/shop.git', picked: false }]);
    expect(inv.prompts.map((p: any) => p.name)).toEqual(['investigator']);
    const dev: any = await (await req("/api/agents/developer/settings", { permissionMode: "acceptEdits", model: "sonnet", ignored: 1 }))!.json();
    expect(dev.config).toEqual({ model: 'sonnet', permissionMode: 'acceptEdits' });
    expect(settings.agents.developer.permissionMode).toBe('acceptEdits');
    expect((await req('/api/agents/developer/settings', { permissionMode: 'yolo' }))!.status).toBe(400);
    expect((await req('/api/agents/nobody/settings'))!.status).toBe(404);
  });

  test('prompts: edit and reset; unknown names refused', async () => {
    const { req, prompts } = setup();
    expect(await (await req('/api/prompts/teams-reply', { text: 'Short replies only.' }))!.json()).toEqual({ ok: true, edited: true });
    expect(prompts.text('teams-reply')).toBe('Short replies only.\n');
    expect(await (await req('/api/prompts/teams-reply/reset', {}))!.json()).toEqual({ ok: true, edited: false });
    expect((await req('/api/prompts/..%2Fsecrets', { text: 'x' }))!.status).toBe(404);
    expect((await req('/api/prompts/developer', { text: '' }))!.status).toBe(400);
  });

  test('chat: GET the conversation, POST a message; /report is a page', async () => {
    const { req, messages } = setup();
    expect(await (await req('/api/bugs/-5/conversation?agent=investigator'))!.json()).toMatchObject({ messages: [{ text: 'hi' }], live: true });
    expect(await (await req('/api/bugs/-5/message', { text: 'go on', agent: 'investigator' }))!.json()).toEqual({ result: 'sent' });
    expect(messages).toEqual([{ id: -5, text: 'go on' }]);
    expect((await req('/api/bugs/9/message', { text: 'x', agent: 'developer' }))!.status).toBe(409); // Developer off
    const page = await req('/report?id=9');
    expect(page!.headers.get('content-type')).toContain('text/html');
  });
});
