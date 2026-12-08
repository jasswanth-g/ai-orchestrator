import { beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AdoClient } from '../src/ado/client.ts';
import { BugNotes } from '../src/agents-settings.ts';
import { ActivityLog } from '../src/events/activity.ts';
import { References } from '../src/investigator/references.ts';
import { Investigator, type Terminal } from '../src/investigator/service.ts';
import { InMemoryStore } from '../src/store/in-memory.ts';
import { type ReportBody, ReportsDb } from '../src/store/reports.ts';

const tmp = () => `${process.env.TMPDIR ?? '/tmp'}/inv-${Date.now()}-${Math.random().toString(36).slice(2)}`;

/** Bug 9 → Story 8 → Feature 7, one comment. */
const fakeAdo = {
  bugUrl: (id: number) => `https://ado/${id}`,
  async workItem(id: number) {
    const items: Record<number, any> = {
      9: { fields: { 'System.Title': 'Total wrong', 'System.State': 'Active', 'System.WorkItemType': 'Bug', 'Microsoft.VSTS.TCM.ReproSteps': '<div>1) add to cart</div>', 'System.CreatedBy': 'QA <qa@x.com>', 'System.CreatedDate': '2026-10-14T10:00:00Z', 'System.IterationPath': 'S77' }, relations: [{ rel: 'System.LinkTypes.Hierarchy-Reverse', url: 'https://x/_apis/wit/workItems/8' }, { rel: 'System.LinkTypes.Dependency-Reverse', url: 'https://x/_apis/wit/workItems/10' }] },
      10: { fields: { 'System.Title': 'Add discount field', 'System.WorkItemType': 'Story', 'System.State': 'New', 'System.Description': '<div>Store the scheme discount</div>' }, relations: [] },
      11: { fields: { 'System.Title': 'Show total on invoice', 'System.WorkItemType': 'Task', 'System.State': 'Active' }, relations: [] },
      8: { fields: { 'System.Title': 'Cart story', 'System.WorkItemType': 'Story', 'System.State': 'Active', 'Microsoft.VSTS.Common.AcceptanceCriteria': '<div>AC-1: total = sum</div>' }, relations: [{ rel: 'System.LinkTypes.Hierarchy-Reverse', url: 'https://x/_apis/wit/workItems/7' }, { rel: 'System.LinkTypes.Hierarchy-Forward', url: 'https://x/_apis/wit/workItems/9' }, { rel: 'System.LinkTypes.Hierarchy-Forward', url: 'https://x/_apis/wit/workItems/11' }] },
      7: { fields: { 'System.Title': 'Cart feature', 'System.WorkItemType': 'Feature' }, relations: [] },
    };
    return { id, ...items[id] };
  },
  async commentThread() {
    return [{ by: 'Dev', at: '2026-10-14T11:00:00Z', html: '<div>Looks like rounding</div>' }];
  },
} as unknown as AdoClient;

describe('Investigator', () => {
  let state: string;
  let repos: string;
  let store: InMemoryStore;
  let term: Terminal & { opened: string[]; typed: string[]; focused: string[]; alive: boolean };
  let inv: Investigator;
  let reports: ReportsDb;

  beforeEach(async () => {
    state = tmp();
    repos = join(tmp(), 'GitHub');
    mkdirSync(repos, { recursive: true });
    store = new InMemoryStore();
    term = {
      opened: [],
      typed: [],
      focused: [],
      alive: true,
      openWindow(cmd) {
        this.opened.push(cmd);
        return `iterm-${this.opened.length}`;
      },
      sessionAlive() {
        return this.alive;
      },
      focus(id) {
        this.focused.push(id);
        return true;
      },
      type(_id, line) {
        this.typed.push(line);
        return true;
      },
    };
    const notes = new BugNotes(join(state, 'notes.json'));
    notes.add(9, 'recommendation', 'check rounding in cart total');
    reports = new ReportsDb(':memory:');
    inv = new Investigator({ stateDir: state, reposRoot: repos, repoRemote: 'dev.azure.com/xavica', store, reports, reportsPath: '/tmp/brain.db', bugNotes: notes, activity: new ActivityLog(join(state, 'a.jsonl')), ado: fakeAdo, terminal: term });
    await store.create('work', { title: 'Bug 9: Total wrong', source: 'azure-devops', labels: ['ado-9', 'bug', 'to-investigate'] });
  });

  test('start writes the brief, locked settings and run.sh, and opens one window', async () => {
    const i = await inv.start(9);
    const ws = inv.workspace(9);
    const brief = readFileSync(join(ws, 'BRIEF.md'), 'utf8');
    expect(brief).toContain('# Bug 9: Total wrong');
    expect(brief).toContain('1) add to cart');
    expect(brief).toContain('Looks like rounding');
    expect(brief).toContain('Story 8: Cart story');
    expect(brief).toContain('AC-1: total = sum');
    expect(brief).toContain('Feature 7: Cart feature');
    expect(brief).toContain('check rounding in cart total');
    expect(brief).toContain('## Related work');
    expect(brief).toContain('### Story 10: Add discount field');
    expect(brief).toContain('must be done first (predecessor)');
    expect(brief).toContain('Store the scheme discount');
    expect(brief).toContain('### Task 11: Show total on invoice');
    expect(brief).not.toContain('### Bug 9'); // not itself

    const settings = JSON.parse(readFileSync(join(ws, 'settings.json'), 'utf8')).permissions;
    expect(settings.defaultMode).toBe('dontAsk');
    expect(settings.deny).toContain(`Edit(/${repos}/**)`);
    expect(settings.deny).toContain(`Edit(/${ws}/**)`);
    expect(settings.allow.filter((r: string) => r.startsWith("Edit("))).toEqual([`Edit(/${join(state, "investigator")}/**)`]);
    expect(settings.allow).toContain('mcp__reports__save_report');
    expect(settings.allow.some((r: string) => r.startsWith('mcp__') && !/report/.test(r))).toBe(false);
    const mcp = JSON.parse(readFileSync(join(ws, 'mcp.json'), 'utf8')).mcpServers;
    expect(Object.keys(mcp)).toEqual(['reports']);
    expect(mcp.reports.env).toEqual({ TODO_BRAIN_DB: '/tmp/brain.db', TODO_BRAIN_ONLY: 'save_report,get_report,list_reports' });

    const run = readFileSync(join(ws, 'run.sh'), 'utf8');
    expect(run).toContain(`--session-id ${i.sessionId}`);
    expect(run).toContain('--strict-mcp-config --mcp-config');
    expect(run).toContain(i.sessionId); // the prompt carries the investigation id for save_report
    expect(run.indexOf("claude 'Investigate work item 9")).toBeGreaterThan(0); // prompt before the variadic flags
    expect(term.opened).toHaveLength(1);
    expect(existsSync(inv.knowledgeFile)).toBe(true);
    expect((await store.list('work'))[0]?.labels).toEqual(['ado-9', 'bug', 'investigating']);
  });

  test('starting again reuses the open window instead of a second session', async () => {
    await inv.start(9);
    await inv.start(9);
    expect(term.opened).toHaveLength(1);
    term.alive = false;
    expect(await inv.openTerminal(9)).toBe('resumed');
    expect(term.opened[1]).toContain('resume.sh');
    expect(readFileSync(join(inv.workspace(9), 'resume.sh'), 'utf8')).toContain('--resume ');
  });

  test('services picked for the task: checked first, readable even outside the Settings pick, kept on resume; unknown names refused', async () => {
    for (const name of ['order-service', 'pre-order', 'catalog']) {
      mkdirSync(join(repos, name, '.git'), { recursive: true });
    }
    await expect(inv.start(9, undefined, ['nope'])).rejects.toThrow('no repo named nope');
    const i = await inv.start(9, 'beat-day calculation', ['order-service', 'pre-order']);
    expect(i.repos).toEqual(['order-service', 'pre-order']);
    const run = readFileSync(join(inv.workspace(9), 'run.sh'), 'utf8');
    expect(run).toContain('start there and check them first');
    expect(run).toContain(`order-service (${join(repos, 'order-service')})`);
    expect(run).toContain('focus on: beat-day calculation');
    term.alive = false;
    await inv.openTerminal(9);
    expect(inv.investigations.get(9)?.repos).toEqual(['order-service', 'pre-order']);
  });

  test('reference documents: attached ones named first, the index always, the library never editable', async () => {
    const lib = new References(join(state, 'investigator', 'references'));
    const spec = lib.addFile('ondc-retail.md', new TextEncoder().encode('# on_confirm\npayment tags'), 'ONDC retail spec', 'on_confirm payment fields');
    lib.addFile('notes.txt', new TextEncoder().encode('x'));
    const i2 = new Investigator({ stateDir: state, reposRoot: repos, repoRemote: 'dev.azure.com/xavica', store, reports, reportsPath: '/tmp/brain.db', bugNotes: new BugNotes(join(state, 'n3.json')), activity: new ActivityLog(join(state, 'a3.jsonl')), ado: fakeAdo, terminal: term, references: lib });
    await expect(i2.start(9, undefined, [], ['99'])).rejects.toThrow('no reference 99');
    const i = await i2.start(9, undefined, [], [spec.id]);
    expect(i.references).toEqual([spec.id]);
    const run = readFileSync(join(i2.workspace(9), 'run.sh'), 'utf8');
    expect(run).toContain(`ONDC retail spec (${lib.path(spec)})`);
    expect(run).toContain(lib.indexFile);
    const settings = JSON.parse(readFileSync(join(i2.workspace(9), 'settings.json'), 'utf8'));
    expect(settings.permissions.deny).toContain(`Edit(/${lib.dir}/**)`);
  });

  test('close hides it (closedAt) and drops the flow label; starting again reopens it', async () => {
    await inv.start(9);
    const closed = await inv.close(9);
    expect(closed?.closedAt).toBeString();
    const task = (await store.list('work')).find((t) => t.labels.includes('ado-9'));
    if (task) expect(task.labels).not.toContain('investigating');
    await inv.start(9);
    expect(inv.investigations.get(9)?.closedAt).toBeUndefined();
  });

  const body = (extra: Partial<ReportBody> = {}): ReportBody => ({
    verdict: 'bug',
    confidence: 'high',
    summary: 'Rounding drops paise.',
    requirement: { covered: 'yes', note: 'AC-1: total = sum' },
    rootCause: 'Math.floor in cart total',
    services: [{ service: 'r', change: 'Round the cart total instead of flooring it' }],
    fix: { approach: 'Use round' },
    tests: ['total 10.5'],
    openQuestions: [],
    ...extra,
  });

  test('a saved report makes it report-ready; a review goes to todo-brain and the live session', async () => {
    const started = await inv.start(9);
    reports.save(9, body(), started.sessionId);
    const [i] = await inv.refresh();
    expect(i?.status).toBe('report-ready');
    expect(i?.reportVersion).toBe(1);
    expect((await store.list('work'))[0]?.labels).toContain('report-ready');
    expect(inv.report(9).report?.verdict).toBe('bug');

    await inv.review(9, 'changes', 'also cover the\nzero-quantity case');
    expect(reports.reviews(9)).toMatchObject([{ version: 1, decision: 'changes', feedback: 'also cover the\nzero-quantity case' }]);
    // The feedback itself goes into the session, on one line.
    expect(term.typed[0]).toBe('Changes requested on report v1: also cover the\nzero-quantity case — revise and save_report a new version.'); // iterm.type joins lines
    expect(term.focused).toEqual([]); // sent from the dashboard: iTerm doesn't jump to the front
    expect(inv.investigations.get(9)?.status).toBe('changes-requested');

    reports.save(9, body({ confidence: 'medium' }), started.sessionId);
    expect((await inv.refresh())[0]?.status).toBe('report-ready');
    const approved = await inv.review(9, 'approve');
    expect(approved.status).toBe('approved');
    expect(reports.reviews(9).at(-1)).toMatchObject({ version: 2, decision: 'approve' });
    expect((await store.list('work'))[0]?.labels).toContain('approved');
  });

  test('changes need feedback; reviewing before any report fails', async () => {
    await inv.start(9);
    await expect(inv.review(9, 'approve')).rejects.toThrow(/no report/);
    reports.save(9, body());
    await expect(inv.review(9, 'changes', ' ')).rejects.toThrow();
  });

  test('a report.json left by the first version is imported into todo-brain once', async () => {
    await inv.start(9);
    writeFileSync(join(inv.workspace(9), 'report.json'), JSON.stringify({ verdict: 'requirement-gap', confidence: 'medium', summary: 's', requirement: { covered: 'no', evidence: 'e' }, files: [{ repo: 'r', path: 'p', why: 'w' }], fix: { approach: 'a', changes: [] }, risks: ['x'] }));
    await inv.refresh();
    await inv.refresh();
    expect(reports.list(9)).toHaveLength(1);
    expect(reports.get(9)).toMatchObject({ verdict: 'requirement-gap', requirement: { covered: 'no', note: 'e' }, version: 1 });
    expect(inv.investigations.get(9)?.status).toBe('report-ready');
  });

  test('a chat task is investigated under minus its task id, with its conversation and what to look into', async () => {
    const chat = await store.create('work', { title: 'WhatsApp · EB2b tech group: orders auto-rejected', source: 'whatsapp', labels: ['whatsapp', 'needs-reply'], notes: 'Ravi: orders are being rejected', link: 'g@g.us' });
    await store.comment(chat.id, "Ravi: qwipo sends 'payment' (singular)");
    const sid = -Number(chat.id);
    await expect(inv.start(sid)).rejects.toThrow(/look into/);
    const i = await inv.start(sid, 'Check the payments tag in on_confirm');
    expect(i.bugId).toBe(sid);
    expect(inv.workspace(sid)).toEndWith(`task-${chat.id}`);
    const brief = readFileSync(join(inv.workspace(sid), 'BRIEF.md'), 'utf8');
    expect(brief).toContain(`# Task #${chat.id} (from WhatsApp)`);
    expect(brief).toContain('Check the payments tag in on_confirm');
    expect(brief).toContain("qwipo sends 'payment' (singular)");
    expect(readFileSync(join(inv.workspace(sid), 'run.sh'), 'utf8')).toContain(`save_report bugId ${sid}`);
    expect((await store.list('work')).find((t) => t.id === chat.id)?.labels).toContain('investigating');
    expect(inv.bugUrl(sid)).toBeUndefined();
  });

  test('a Story gets a brief that asks for a plan, with its own acceptance criteria', async () => {
    const storyAdo = {
      ...fakeAdo,
      async workItem(id: number) {
        if (id === 8) return { id, fields: { 'System.Title': 'Cart story', 'System.WorkItemType': 'Story', 'System.State': 'Active', 'System.Description': '<div>Show beat day</div>', 'Microsoft.VSTS.Common.AcceptanceCriteria': '<div>AC-1: beat day visible</div>', 'System.CreatedBy': 'PM <pm@x.com>', 'System.CreatedDate': '2026-10-10T00:00:00Z', 'System.IterationPath': 'S77' }, relations: [] };
        return (fakeAdo as any).workItem(id);
      },
    } as any;
    const i2 = new Investigator({ stateDir: state + '-s', reposRoot: repos, repoRemote: 'dev.azure.com/xavica', store, reports, reportsPath: '/tmp/b.db', bugNotes: new BugNotes(join(state, 'n2.json')), activity: new ActivityLog(join(state, 'a2.jsonl')), ado: storyAdo, terminal: term });
    await i2.start(8);
    const brief = readFileSync(join(i2.workspace(8), 'BRIEF.md'), 'utf8');
    expect(brief).toContain('# Story 8: Cart story');
    expect(brief).toContain('verdict `plan`');
    expect(brief).toContain('AC-1: beat day visible');
    expect(brief).not.toContain('## Repro steps');
  });
});
