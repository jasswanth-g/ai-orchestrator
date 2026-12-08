import type { Reference, References } from './references.ts';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AdoClient } from '../ado/client.ts';
import type { Prompts } from '../agents-prompts.ts';
import type { AgentConfigs, BugNotes } from '../agents-settings.ts';
import type { ActivityLog } from '../events/activity.ts';
import type { ReportBody, ReportsDb } from '../store/reports.ts';
import type { Store } from '../store/store.ts';
import { buildBrief, buildChatBrief } from './brief.ts';
import { chatTaskId, isChat, subjectName, subjectSlug } from './subject.ts';
import * as iterm from './iterm.ts';
import { allRepos, chosenRepos, repoEntry, repoIndexSeed, type WorkRepo } from './repos.ts';
import { type Conversation, readConversation } from './transcript.ts';
import { type Investigation, Investigations, type InvestigationStatus, type Review } from './state.ts';

/**
 * The Investigator: one interactive Claude Code session per bug, in its own
 * iTerm window the developer can watch and talk to. Each bug gets a folder with
 * BRIEF.md (gathered from ADO), a locked-down settings.json, mcp.json and run.sh.
 * The report is not a file: Claude saves it to todo-brain with `save_report`
 * (versioned, tagged to the bug and this investigation) and reads the
 * developer's review with `get_report`. Sessions stay resumable until resolved.
 *
 * Safety: the session runs in `dontAsk` mode — anything not on the allow list
 * is refused without prompting. It can read the work repos and run read-only
 * git; it can edit only the repo knowledge file; its only MCP server is
 * todo-brain, limited to the three report tools; no web.
 */

export interface Terminal {
  openWindow(command: string): string;
  sessionAlive(id: string): boolean;
  focus(id: string): boolean;
  type(id: string, line: string): boolean;
}

const PROMPT_FILE = new URL('../../prompts/investigator.md', import.meta.url).pathname;
export const TODO_BRAIN_ENTRY = new URL('../index.ts', import.meta.url).pathname;
const REPORT_TOOL_NAMES = ['save_report', 'get_report', 'list_reports'];
/**
 * The session's MCP server is todo-brain under another name and with only the
 * report tools: a user-level allow rule like `mcp__todo-brain` would otherwise
 * approve every todo-brain tool (add_task, remember, …) in this session.
 */
const MCP_NAME = 'reports';
const REPORT_TOOLS = REPORT_TOOL_NAMES.map((t) => `mcp__${MCP_NAME}__${t}`);
const STATUS_LABELS: Record<InvestigationStatus, string> = {
  running: 'investigating',
  'report-ready': 'report-ready',
  'changes-requested': 'changes-requested',
  approved: 'approved',
  rejected: 'rejected',
};
const FLOW_LABELS = ['to-investigate', ...Object.values(STATUS_LABELS)];

/** Absolute path in permission-rule form: `//abs/path`. */
export const rulePath = (p: string) => `/${p}`;
/** Single-quoted for zsh. */
export const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export class Investigator {
  readonly investigations: Investigations;
  private readonly root: string;
  readonly knowledgeFile: string;
  private readonly term: Terminal;

  constructor(
    private readonly o: {
      stateDir: string;
      /** Folder holding the git clones. */
      reposRoot: string;
      /** Only clones whose origin contains this are work repos. */
      repoRemote: string;
      store: Store;
      /** Where reports are saved and reviewed; the session's todo-brain uses the same file. */
      reports: ReportsDb;
      reportsPath: string;
      bugNotes: BugNotes;
      activity: ActivityLog;
      ado: AdoClient;
      /** iTerm by default; swapped out in tests. */
      terminal?: Terminal;
      /** Dashboard settings (model, picked repos); read on every start. */
      config?: () => AgentConfigs['investigator'];
      /** Editable prompts; the repo's prompts/investigator.md when unset. */
      prompts?: Prompts;
      /** Claude Code's transcripts folder (tests). */
      projectsDir?: string;
      /** Reference documents (ONDC specs, API docs…) the session may read. */
      references?: References;
    },
  ) {
    this.term = o.terminal ?? iterm;
    this.root = join(o.stateDir, 'investigations');
    this.investigations = new Investigations(join(this.root, 'investigations.json'));
    this.knowledgeFile = join(o.stateDir, 'investigator', 'REPOS.md');
  }

  workspace = (bugId: number) => join(this.root, subjectSlug(bugId));
  /** ADO link, or undefined for a chat task. */
  bugUrl = (bugId: number): string | undefined => (isChat(bugId) ? undefined : this.o.ado.bugUrl(bugId));

  private config = () => this.o.config?.() ?? { model: '', repos: [] };
  /** The repos picked on the Investigator page, else every work repo. */
  repos = (): WorkRepo[] => chosenRepos(this.o.reposRoot, this.o.repoRemote, this.config().repos);

  /** Repos picked for one task, by name; unknown names are an error (a typo shouldn't silently widen the search). */
  private taskRepos(names: string[] = []): WorkRepo[] {
    const wanted = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
    if (!wanted.length) return [];
    const all = allRepos(this.o.reposRoot);
    const unknown = wanted.filter((n) => !all.some((r) => r.name === n));
    if (unknown.length) throw new Error(`no repo named ${unknown.join(', ')} under ${this.o.reposRoot}`);
    return all.filter((r) => wanted.includes(r.name));
  }

  /**
   * REPOS.md is seeded once; after that the Investigator and the developer own
   * it. A repo picked later gets its entry appended; nothing is ever removed.
   */
  private ensureKnowledge(repos: WorkRepo[]): void {
    if (!existsSync(this.knowledgeFile)) {
      mkdirSync(dirname(this.knowledgeFile), { recursive: true });
      writeFileSync(this.knowledgeFile, repoIndexSeed(repos));
      return;
    }
    const text = readFileSync(this.knowledgeFile, 'utf8');
    const missing = repos.filter((r) => !text.includes(`## ${r.name}\n`));
    if (missing.length) appendFileSync(this.knowledgeFile, `\n${missing.map(repoEntry).join('\n')}`);
  }

  private writeSettings(ws: string, taskRepos: string[] = []): string {
    const knowledgeDir = dirname(this.knowledgeFile);
    // Picked repos: read only those. Nothing picked: the whole repos folder, as before.
    // Services picked for this task are always readable (they're where it starts).
    const base = this.config().repos.length ? this.repos().map((r) => r.path) : [this.o.reposRoot];
    const readable = [...new Set([...base, ...(base.includes(this.o.reposRoot) ? [] : this.taskRepos(taskRepos).map((r) => r.path))])];
    // Only `git <subcommand> *`: a wildcard before the subcommand (`git -C * log *`) would
    // also approve `git -c …` / `--exec-path`, which can run arbitrary commands.
    const gitReadOnly = ['log', 'show', 'blame', 'diff', 'grep', 'ls-files'].map((c) => `Bash(git ${c} *)`);
    const settings = {
      // My own hooks (SessionStart briefs etc.) are not for this session.
      disableAllHooks: true,
      permissions: {
        defaultMode: 'dontAsk',
        allow: [
          ...readable.map((p) => `Read(${rulePath(p)}/**)`),
          `Read(${rulePath(ws)}/**)`,
          `Read(${rulePath(knowledgeDir)}/**)`,
          `Edit(${rulePath(knowledgeDir)}/**)`,
          // The reference library is in the knowledge folder: readable, never edited by the session.
          ...REPORT_TOOLS,
          'Grep',
          'Glob',
          ...gitReadOnly,
          // So git can run from inside a repo: `cd <repo>`, then `git log …` as a separate call.
          'Bash(cd *)',
          'Bash(ls *)',
          'Bash(az boards work-item show *)',
        ],
        // No MCP deny here: deny beats allow, and the report tools must stay usable.
        // --strict-mcp-config + mcp.json make the reports-only server the only MCP server.
        deny: [...(this.o.references ? [`Edit(${rulePath(this.o.references.dir)}/**)`] : []), `Edit(${rulePath(this.o.reposRoot)}/**)`, `Edit(${rulePath(ws)}/**)`, 'Bash(git * --output*)', 'WebFetch', 'WebSearch'],
      },
    };
    const file = join(ws, 'settings.json');
    writeFileSync(file, JSON.stringify(settings, null, 2));
    // The only MCP server: this repo's todo-brain, on the same DB the dashboard reads.
    const mcp = {
      mcpServers: {
        [MCP_NAME]: { command: process.execPath, args: ['run', TODO_BRAIN_ENTRY], env: { TODO_BRAIN_DB: this.o.reportsPath, TODO_BRAIN_ONLY: REPORT_TOOL_NAMES.join(',') } },
      },
    };
    writeFileSync(join(ws, 'mcp.json'), JSON.stringify(mcp, null, 2));
    return file;
  }

  /** The claude command line. The prompt goes first: the variadic flags after it would swallow it. */
  private command(ws: string, inv: Investigation, mode: 'new' | 'resume', prompt?: string): string {
    const flags = [
      mode === 'new' ? `--session-id ${inv.sessionId}` : `--resume ${inv.sessionId}`,
      `--name ${sh(subjectName(inv.bugId, 'Item'))}`,
      `--settings ${sh(join(ws, 'settings.json'))}`,
      `--append-system-prompt-file ${sh(this.o.prompts?.file('investigator') ?? PROMPT_FILE)}`,
      `--strict-mcp-config --mcp-config ${sh(join(ws, 'mcp.json'))}`,
      `--add-dir ${sh(this.o.reposRoot)} ${sh(dirname(this.knowledgeFile))}`,
    ];
    const model = this.config().model;
    if (model) flags.push(`--model ${sh(model)}`);
    return `cd ${sh(ws)} && claude ${prompt ? `${sh(prompt)} ` : ''}${flags.join(' ')}`;
  }

  /** Writes run.sh (so the window shows one short command) and opens it in iTerm. */
  private launch(inv: Investigation, mode: 'new' | 'resume', prompt?: string): string {
    const ws = this.workspace(inv.bugId);
    const script = join(ws, mode === 'new' ? 'run.sh' : 'resume.sh');
    writeFileSync(script, `#!/bin/zsh\n# ${subjectName(inv.bugId, 'Item')}: ${inv.title.replace(/\n/g, ' ')}\n${this.command(ws, inv, mode, prompt)}\n`);
    chmodSync(script, 0o755);
    return this.term.openWindow(`clear; ${sh(script)}`);
  }

  private async syncLabels(bugId: number, status: InvestigationStatus): Promise<void> {
    const task = (await this.o.store.list('work')).find((t) => (isChat(bugId) ? t.id === chatTaskId(bugId) : t.labels.includes(`ado-${bugId}`)));
    if (!task) return;
    const labels = [...task.labels.filter((l) => !FLOW_LABELS.includes(l)), STATUS_LABELS[status]];
    await this.o.store.update(task.id, { labels });
  }

  private async setStatus(inv: Investigation, status: InvestigationStatus, extra: Partial<Investigation> = {}): Promise<Investigation> {
    const next = this.investigations.put({ ...inv, ...extra, status });
    if (status !== inv.status) await this.syncLabels(inv.bugId, status);
    return next;
  }

  /**
   * Starts an investigation, or brings its terminal back if one exists. `bugId`
   * is an ADO work item id (any type), or minus a chat task's id — then `focus`
   * (what to look into) is required.
   */
  async start(bugId: number, focus?: string, services: string[] = [], references: string[] = []): Promise<Investigation> {
    const existing = this.investigations.get(bugId);
    if (existing) {
      if (existing.closedAt) {
        this.investigations.put({ ...existing, closedAt: undefined });
        await this.syncLabels(bugId, existing.status);
      }
      await this.openTerminal(bugId);
      return this.investigations.get(bugId)!;
    }
    const picked = this.taskRepos(services);
    const refs = this.o.references?.pick(references) ?? [];
    const repos = this.repos();
    this.ensureKnowledge([...repos, ...picked.filter((p) => !repos.some((r) => r.name === p.name))]);
    const ws = this.workspace(bugId);
    mkdirSync(ws, { recursive: true });
    let brief;
    if (isChat(bugId)) {
      const task = (await this.o.store.list('work')).find((t) => t.id === chatTaskId(bugId));
      if (!task) throw new Error(`task #${chatTaskId(bugId)} not found`);
      if (!focus?.trim()) throw new Error('say what the Investigator should look into');
      const comments = (await this.o.store.listComments?.(task.id)) ?? [];
      brief = buildChatBrief({ subjectId: bugId, task, comments, focus: focus.trim(), notes: this.o.bugNotes.for(bugId) });
    } else {
      brief = await buildBrief(this.o.ado, bugId, this.o.bugNotes.for(bugId));
    }
    writeFileSync(join(ws, 'BRIEF.md'), brief.markdown);
    this.writeSettings(ws, picked.map((r) => r.name));

    const now = new Date().toISOString();
    let inv: Investigation = { bugId, title: brief.title, sessionId: randomUUID(), status: 'running', startedAt: now, updatedAt: now, reviews: [], ...(picked.length ? { repos: picked.map((r) => r.name) } : {}), ...(refs.length ? { references: refs.map((r) => r.id) } : {}) };
    const scope = this.config().repos.length
      ? `Look only in these repos: ${repos.map((r) => `${r.name} (${r.path})`).join(', ')}.`
      : `The work repos are under ${this.o.reposRoot}.`;
    const where = picked.length
      ? `The developer says the issue is most likely in these services — start there and check them first: ${picked.map((r) => `${r.name} (${r.path})`).join(', ')}. Go beyond them only if the trail clearly leads elsewhere, and say so in the report. ${scope}`
      : scope;
    const prompt = `Investigate ${subjectName(bugId, 'work item')} (save_report bugId ${bugId}, investigation ${inv.sessionId}). Read BRIEF.md in this folder first.${!isChat(bugId) && focus?.trim() ? ` The developer asks you to focus on: ${focus.trim()}` : ''} The repo knowledge file is ${this.knowledgeFile}. ${where}${this.referencesLine(refs)} When done, save the report with save_report.`;
    inv = { ...inv, itermSession: this.launch(inv, 'new', prompt) };
    inv = this.investigations.put(inv);
    await this.syncLabels(bugId, 'running');
    this.o.activity.add({ source: 'investigator', kind: 'start', subject: subjectName(bugId), action: 'created', reason: 'investigation started in iTerm', link: this.bugUrl(bugId) });
    return inv;
  }

  /** Where the reference library is, and the documents attached to this task. */
  private referencesLine(refs: Reference[]): string {
    const lib = this.o.references;
    if (!lib?.list().length) return '';
    const attached = refs.length ? ` The developer attached these for this item — read them before the code: ${refs.map((r) => `${r.title} (${lib.path(r)})`).join(', ')}.` : '';
    return `${attached} Other reference documents (ONDC specs, API docs) are listed in ${lib.indexFile}; read any that match this item.`;
  }

  /** Finished with it: hidden from the lists, flow labels off the task. The record and report stay. */
  async close(bugId: number): Promise<Investigation | undefined> {
    const inv = this.investigations.get(bugId);
    if (!inv || inv.closedAt) return inv;
    const next = this.investigations.put({ ...inv, closedAt: new Date().toISOString() });
    const task = (await this.o.store.list('work')).find((t) => (isChat(bugId) ? t.id === chatTaskId(bugId) : t.labels.includes(`ado-${bugId}`)));
    if (task) await this.o.store.update(task.id, { labels: task.labels.filter((l) => !FLOW_LABELS.includes(l)) });
    this.o.activity.add({ source: 'investigator', kind: 'close', subject: subjectName(bugId), action: 'done', reason: `investigation closed (${inv.status})`, link: this.bugUrl(bugId) });
    return next;
  }

  /** Brings the open window forward, or resumes the session in a new one. */
  async openTerminal(bugId: number, prompt?: string, opts: { focus?: boolean } = {}): Promise<'focused' | 'resumed'> {
    const inv = this.investigations.get(bugId);
    if (!inv) throw new Error(`no investigation for ${subjectName(bugId)}`);
    if (inv.itermSession && this.term.sessionAlive(inv.itermSession)) {
      // Same session in two windows would interleave one transcript — reuse the window.
      if (prompt) this.term.type(inv.itermSession, prompt);
      if (opts.focus !== false) this.term.focus(inv.itermSession);
      return 'focused';
    }
    this.writeSettings(this.workspace(bugId), inv.repos);
    this.investigations.put({ ...inv, itermSession: this.launch(inv, 'resume', prompt) });
    return 'resumed';
  }

  /** The session's conversation, for the dashboard chat (read from Claude Code's transcript). */
  conversation(bugId: number): Conversation & { live: boolean } {
    const inv = this.investigations.get(bugId);
    if (!inv) throw new Error(`no investigation for ${subjectName(bugId)}`);
    const live = !!inv.itermSession && this.term.sessionAlive(inv.itermSession);
    return { ...readConversation(this.workspace(bugId), inv.sessionId, this.o.projectsDir), live };
  }

  /** A message from the dashboard chat: typed into the session's terminal (resumed if closed). */
  async message(bugId: number, text: string): Promise<'sent' | 'resumed'> {
    const t = text.trim();
    if (!t) throw new Error('write a message');
    if (t.length > 4000) throw new Error('message too long (max 4000 characters)');
    const how = await this.openTerminal(bugId, t, { focus: false });
    return how === 'focused' ? 'sent' : 'resumed';
  }

  /** The latest report and every review, from todo-brain. */
  report(bugId: number) {
    const report = this.o.reports.get(bugId);
    return { report: report ?? null, reviews: this.o.reports.reviews(bugId) };
  }

  /**
   * Reports written as files by the first version of the Investigator move into
   * todo-brain once, so nothing is lost.
   */
  private importFileReport(inv: Investigation): void {
    const js = join(this.workspace(inv.bugId), 'report.json');
    if (!existsSync(js) || this.o.reports.get(inv.bugId)) return;
    try {
      const j = JSON.parse(readFileSync(js, 'utf8'));
      const body: ReportBody = {
        verdict: j.verdict,
        confidence: j.confidence,
        summary: j.summary ?? '',
        requirement: { covered: j.requirement?.covered ?? 'unclear', note: j.requirement?.note ?? j.requirement?.evidence ?? '' },
        rootCause: j.rootCause ?? '',
        services: [],
        files: (j.files ?? []).map((f: any) => ({ repo: f.repo, path: f.path, lines: f.lines })),
        fix: { approach: j.fix?.approach ?? '', changes: j.fix?.changes ?? [] },
        tests: j.tests ?? [],
        openQuestions: j.openQuestions ?? [],
      };
      this.o.reports.save(inv.bugId, body, inv.sessionId);
    } catch {
      // unreadable: leave it in the folder
    }
  }

  /** Notices new or revised reports; call before showing investigations. */
  async refresh(): Promise<Investigation[]> {
    for (const inv of this.investigations.all()) {
      this.importFileReport(inv);
      const latest = this.o.reports.get(inv.bugId);
      if (!latest || latest.version === inv.reportVersion) continue;
      const fresh = inv.status === 'running' || inv.status === 'changes-requested';
      await this.setStatus(inv, fresh ? 'report-ready' : inv.status, { reportVersion: latest.version, reportAt: latest.createdAt });
      if (fresh) this.o.activity.add({ source: 'investigator', kind: 'report', subject: subjectName(inv.bugId), action: 'annotated', reason: `report v${latest.version} ready for review`, link: this.bugUrl(inv.bugId) });
    }
    return this.investigations.all();
  }

  /** Approve, reject, or ask for changes. The review is stored with the report; changes go to the session. */
  async review(bugId: number, decision: Review['decision'], feedback?: string): Promise<Investigation> {
    const inv = this.investigations.get(bugId);
    if (!inv) throw new Error(`no investigation for ${subjectName(bugId)}`);
    const text = feedback?.trim();
    if (decision === 'changes' && !text) throw new Error('say what should change');
    const stored = this.o.reports.review(bugId, decision, text || undefined);
    const reviews = [...inv.reviews, { at: stored.createdAt, decision, feedback: text || undefined }];

    if (decision === 'changes') {
      const next = await this.setStatus(inv, 'changes-requested', { reviews });
      // The feedback itself goes to the session, as if typed there; the stored review is only the history.
      await this.openTerminal(bugId, `Changes requested on report v${stored.version}: ${text} — revise and save_report a new version.`, { focus: false });
      this.o.activity.add({ source: 'investigator', kind: 'review', subject: subjectName(bugId), action: 'annotated', reason: `changes requested on v${stored.version}: ${text!.slice(0, 100)}` });
      return next;
    }
    const status = decision === 'approve' ? 'approved' : 'rejected';
    const next = await this.setStatus(inv, status, { reviews });
    this.o.activity.add({ source: 'investigator', kind: 'review', subject: subjectName(bugId), action: decision === 'approve' ? 'done' : 'annotated', reason: `report v${stored.version} ${status}${text ? `: ${text.slice(0, 100)}` : ''}` });
    return next;
  }
}
