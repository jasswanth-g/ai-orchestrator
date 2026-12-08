import type { AdoClient } from '../ado/client.ts';
import type { AdoReceiver } from '../ado/receiver.ts';
import { doneLabel, planTransition } from '../ado/transitions.ts';
import { isPromptName, type Prompts } from '../agents-prompts.ts';
import { DEFAULT_OLLAMA_MODEL, ollamaModels } from '../ollama.ts';
import type { References } from '../investigator/references.ts';
import { type AgentConfigs, AGENT_DEFAULTS, type BugNotes, MODELS, type NoteType, PERMISSION_MODES, type Settings } from '../agents-settings.ts';
import { allRepos } from '../investigator/repos.ts';
import type { ActivityLog } from '../events/activity.ts';
import type { Receiver } from '../events/receiver.ts';
import type { ReportsDb } from '../store/reports.ts';
import type { Store } from '../store/store.ts';
import type { Item } from '../types.ts';
import type { Developer } from '../developer/service.ts';
import type { Investigator } from '../investigator/service.ts';
import { chatSubject } from '../investigator/subject.ts';
import type { BridgeSupervisor } from '../whatsapp/bridge.ts';
import type { Drafts } from '../whatsapp/drafts.ts';
import { chatLink, type TeamsReceiver } from '../teams/receiver.ts';
import type { WhatsAppReceiver } from '../whatsapp/receiver.ts';
import { listChats } from '../whatsapp/receiver.ts';
import { listSenders, loadPeople } from '../whatsapp/people.ts';

/**
 * Agents dashboard: source status, open agent tasks, the activity feed, and
 * the controls — task actions (done, replied, read, ignore), bug notes for the
 * Investigator, ignored bugs, and the WhatsApp chat picker. Local only:
 * requests need a localhost Host header (no DNS rebinding) and writes must be
 * JSON (no cross-site form posts).
 */

const page = Bun.file(new URL('./page.html', import.meta.url));
/** Shared UI shell (sidebar, top bar, tokens), also used by the WhatsApp page. */
const ASSETS: Record<string, { file: ReturnType<typeof Bun.file>; type: string }> = {
  '/assets/shell.css': { file: Bun.file(new URL('./shell.css', import.meta.url)), type: 'text/css; charset=utf-8' },
  '/assets/shell.js': { file: Bun.file(new URL('./shell.js', import.meta.url)), type: 'text/javascript; charset=utf-8' },
};
const AGENT_SOURCES = ['azure-devops', 'whatsapp', 'teams'];
/** One page, three views: the client shows the sections for its path. */
// /report?id=… is one investigation (report + conversation) in its own tab.
const PAGES = new Set(['/', '/messenger', '/investigator', '/developer', '/activity', '/report', '/settings', '/references']);
const TRACKED_DAYS = 90;
/** Work item type labels the intake adds (toLabel of System.WorkItemType). */
const TYPE_LABELS = ['bug', 'task', 'story', 'issue', 'feature', 'epic'];

/** Services (repo names) picked for one investigation. */
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const servicesOf = (body: Record<string, unknown>) => strings(body.repos);
const referencesOf = (body: Record<string, unknown>) => strings(body.references);

/** Bug id from a task's ado-<id> label. */
const bugIdOf = (t: Pick<Item, 'labels'>) => {
  const l = t.labels.find((x) => /^ado-\d+$/.test(x));
  return l ? Number(l.slice(4)) : undefined;
};

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function agentsDashboard(o: {
  port: number;
  store: Store;
  receivers: Receiver[];
  activity: ActivityLog;
  bridge?: BridgeSupervisor;
  adoOn: boolean;
  adoError?: string;
  settings: Settings;
  bugNotes: BugNotes;
  /** Unset when ADO is off or failed to start. */
  investigator?: Investigator;
  /** Unset when ADO is off. */
  developer?: Developer;
  /** Draft replies for 1:1 WhatsApp chats (never sent). */
  drafts?: Drafts;
  /** Draft replies for Teams 1:1 chats that weren't auto-sent. */
  teamsDrafts?: Drafts;
  /** Which commit the server runs vs. what's on disk (stale = restart needed). */
  codeStatus?: () => { running: string; current: string; stale: boolean };
  /** For Done → Azure DevOps state changes; unset when ADO is off. */
  ado?: AdoClient;
  reports?: ReportsDb;
  /** Bridge store dir, for the chat list; unset when the bridge is off. */
  waStoreDir?: string;
  /** Editable agent prompts. */
  prompts?: Prompts;
  /** Folder of git clones, for the Investigator's repo picker. */
  reposRoot?: string;
  /** Where the Messenger's model runs: local Ollama (default) or Claude Code (MESSENGER_AI=claude). */
  messengerAi?: 'ollama' | 'claude';
  /** Reference documents for the Investigator / Developer. */
  references?: References;
}) {
  const localHosts = new Set([`127.0.0.1:${o.port}`, `localhost:${o.port}`]);

  async function whatsappLink(): Promise<Record<string, unknown>> {
    if (!o.bridge) return { state: 'off' };
    if (o.bridge.state !== 'running') return { state: o.bridge.state };
    try {
      const s = (await (await o.bridge.api('/api/status')).json()) as Record<string, unknown>;
      return { state: s.state, account: s.account, pushName: s.push_name };
    } catch {
      return { state: 'bridge_down' };
    }
  }

  async function agentTask(id: string): Promise<Item> {
    const task = (await o.store.list('work')).find((t) => t.id === id && AGENT_SOURCES.includes(t.source));
    if (!task) throw new HttpError(404, 'no such agent task');
    return task;
  }

  async function overview() {
    const status = async (name: string) => {
      const r = o.receivers.find((x) => x.name === name);
      return r ? { enabled: true, ...(await r.status()) } : { enabled: false };
    };
    const investigations = new Map((await o.investigator?.refresh())?.map((i) => [i.bugId, i]) ?? []);
    const devSessions = new Map((await o.developer?.refresh())?.map((d) => [d.bugId, d]) ?? []);
    const tasks = (await o.store.list('work'))
      .filter((t) => AGENT_SOURCES.includes(t.source))
      .map((t) => {
        const bugId = bugIdOf(t);
        // What an investigation is keyed by: the ADO id, or minus the task id for a chat task.
        const invId = bugId ?? (t.source === 'whatsapp' || t.source === 'teams' ? chatSubject(t.id) : undefined);
        return {
          id: t.id,
          title: t.title,
          source: t.source,
          labels: t.labels,
          priority: t.priority,
          status: t.status,
          link: t.link?.startsWith('http') ? t.link : undefined,
          createdAt: t.createdAt,
          bugId,
          notes: bugId ? o.bugNotes.for(bugId) : undefined,
          // What Done does in Azure DevOps (undefined = nothing is sent).
          donePlan: bugId && o.ado ? doneLabel(TYPE_LABELS.find((l) => t.labels.includes(l)), o.reports?.get(bugId)?.verdict) : undefined,
          invId,
          investigation: invId ? investigations.get(invId) : undefined,
          development: invId ? devSessions.get(invId) : undefined,
          ...(t.source === 'whatsapp' && t.link ? waDraft(t.link) : {}),
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return {
      now: new Date().toISOString(),
      sources: {
        ado: { ...(await status('ado')), error: o.adoError, hint: o.adoOn ? undefined : 'Started with ADO=off' },
        whatsapp: { ...(await status('whatsapp')), link: await whatsappLink() },
        teams: await status('teams'),
      },
      tasks,
      // Teams 1:1 replies waiting for you: drafts only, no task.
      teamsDrafts: o.teamsDrafts?.list().map((d) => ({ source: 'teams', chatJid: d.chatJid, teamsLink: d.link ?? chatLink(d.chatJid), draft: d })) ?? [],
      investigatorOn: !!o.investigator,
      developerOn: !!o.developer,
      code: o.codeStatus?.(),
      developments: [...devSessions.values()].map((d) => {
        const r = o.reports?.devResult(d.bugId);
        return {
          ...d,
          link: o.investigator?.bugUrl(d.bugId),
          result: r ? { version: r.version, passed: r.tests.filter((t) => t.result === 'passed').length, failed: r.tests.filter((t) => t.result === 'failed').length, files: r.changes.reduce((n, c) => n + c.files.length, 0) } : undefined,
        };
      }),
      knowledgeFile: o.investigator?.knowledgeFile,
      /** Prefix for a work item link (+ id), for ids named in reports. */
      adoBase: o.investigator?.bugUrl(1)?.replace(/1$/, ''),
      investigations: [...investigations.values()].map((i) => {
        const r = o.investigator!.report(i.bugId).report;
        return { ...i, link: o.investigator!.bugUrl(i.bugId), report: r ? { version: r.version, verdict: r.verdict, confidence: r.confidence } : undefined };
      }),
      ignoredBugs: [...o.settings.ignoredBugs].reverse(),
    };
  }

  function chats() {
    const { watch, keywords } = o.settings.whatsapp;
    const known = o.waStoreDir ? listChats(o.waStoreDir) : [];
    const purpose = o.settings.whatsapp.purpose ?? {};
    const list = known.map((c) => ({ ...c, watched: watch.includes(c.jid) || watch.includes(c.name), purpose: purpose[c.jid] ?? '' }));
    // Watched entries the bridge hasn't seen (e.g. a name from the old env var) stay visible.
    const missing = watch.filter((w) => !known.some((c) => c.jid === w || c.name === w));
    return { chats: list, missing, keywords };
  }

  /**
   * Done on an Azure DevOps task moves the work item per transitions.ts and
   * adds its comment. Returns what happened, or undefined when nothing is sent.
   * Throws (task stays open) if ADO refuses the change.
   */
  async function doneInAdo(task: Item): Promise<string | undefined> {
    const bugId = bugIdOf(task);
    if (!bugId || !o.ado) return undefined;
    const item = await o.ado.workItem(bugId);
    const type = item.fields['System.WorkItemType'];
    const plan = planTransition('done', { type, fields: item.fields }, o.reports?.get(bugId));
    if (!plan) return undefined;
    const target = plan.ops.find((p) => p.path === '/fields/System.State')?.value;
    if (target === item.fields['System.State'] && !plan.comment) return `already ${target}`;
    try {
      await o.ado.updateWorkItem(bugId, plan.ops);
      if (plan.comment) await o.ado.addComment(bugId, plan.comment);
    } catch (err) {
      const why = `Azure DevOps refused ${type} ${bugId} → ${plan.label}: ${err instanceof Error ? err.message.replace(/^ADO \S+ \S+ → /, '') : err}`;
      o.activity.add({ source: 'dashboard', kind: 'done', subject: task.title, action: 'error', reason: why.slice(0, 300), taskId: task.id });
      throw new HttpError(502, why);
    }
    return `${type} ${bugId} → ${plan.label}${plan.comment ? ' + comment' : ''}`;
  }

  /** Activity search: every word must appear in the event (subject, reason, kind, source, task); newest first. */
  function searchActivity(params: URLSearchParams) {
    const words = (params.get('q') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const source = params.get('source');
    const items = o.activity
      .recent(500)
      .filter((a) => !source || source === 'all' || a.source === source)
      .filter((a) => {
        const text = [a.subject, a.reason, a.kind, a.source, a.action, a.detail, a.taskId && `#${a.taskId}`].join(' ').toLowerCase();
        return words.every((w) => text.includes(w));
      });
    return { total: items.length, items: items.slice(0, 200) };
  }

  /** Refresh: run every source's catch-up now. One at a time — a second click waits for the first. */
  let syncing: Promise<unknown> | undefined;
  async function sync() {
    syncing ??= (async () => {
      const results: Array<{ source: string; summary?: string; error?: string }> = [];
      for (const r of o.receivers) {
        try {
          results.push({ source: r.name, summary: (await r.catchUp()) || 'done' });
        } catch (err) {
          results.push({ source: r.name, error: err instanceof Error ? err.message : String(err) });
        }
      }
      o.activity.add({ source: 'dashboard', kind: 'refresh', subject: 'Refresh', action: results.some((x) => x.error) ? 'error' : 'annotated', reason: results.map((x) => `${x.source}: ${x.error ?? x.summary}`).join(' · ') });
      return { results };
    })().finally(() => (syncing = undefined));
    return syncing;
  }

  /** A WhatsApp task's draft and, for a phone-number chat, the number for "Open in WhatsApp". */
  function waDraft(chatJid: string) {
    const draft = o.drafts?.get(chatJid);
    const phone = chatJid.endsWith('@s.whatsapp.net') ? chatJid.split('@')[0]!.split(':')[0] : undefined;
    return { chatJid, phone, draft };
  }

  /** People who posted in my watched groups, with whether I tagged them as my team. */
  function people() {
    if (!o.waStoreDir) return { people: [], team: [] };
    const known = listChats(o.waStoreDir);
    const groups = o.settings.whatsapp.watch.filter((w) => w.endsWith('@g.us') || known.some((c) => c.name === w && c.isGroup)).map((w) => known.find((c) => c.name === w)?.jid ?? w);
    const p = loadPeople(o.waStoreDir);
    const team = o.settings.team;
    const senders = listSenders(o.waStoreDir, groups, p, (j) => known.find((c) => c.jid === j)?.name ?? j).map((s) => {
      const key = p.aliases(s.id).find((a) => a in team);
      return { ...s, team: !!key, teamKey: key, name: (key && team[key]) || s.name };
    });
    // Tagged people who haven't posted in a watched group yet (e.g. added by number).
    const listed = new Set(senders.flatMap((s) => p.aliases(s.id)));
    const extra = Object.entries(team).filter(([id]) => !listed.has(id)).map(([id, name]) => ({ id, name, phone: p.phone(id), messages: 0, chats: [], team: true, teamKey: id }));
    return { people: [...senders, ...extra] };
  }


  /** Writes, by path. Each returns the JSON body to send. */
  async function write(path: string, body: Record<string, unknown>): Promise<unknown> {
    let m: RegExpExecArray | null;

    if (path === '/api/sync') return sync();

    if (path === '/api/workitems') {
      const ado = o.receivers.find((r) => r.name === 'ado') as AdoReceiver | undefined;
      if (!ado?.addWorkItem) throw new HttpError(409, 'Azure DevOps is not connected');
      const id = Number(String(body.id ?? '').replace(/^#/, '').trim());
      if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'enter a work item number, e.g. 21582');
      try {
        return await ado.addWorkItem(id, body.assignToMe === true);
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message.replace(/^ADO \S+ \S+ → /, 'Azure DevOps: ') : String(err));
      }
    }

    if ((m = /^\/api\/teams\/drafts\/(edit|send|discard)$/.exec(path))) {
      const chatId = typeof body.chatJid === 'string' ? body.chatJid : '';
      if (!chatId || !o.teamsDrafts) throw new HttpError(400, 'chatJid required');
      if (m[1] === 'send') {
        const teams = o.receivers.find((r) => r.name === 'teams') as TeamsReceiver | undefined;
        if (!teams) throw new HttpError(409, 'Teams is off');
        const r = await teams.sendDraft(chatId, typeof body.text === 'string' ? body.text : undefined);
        if (!r.sent) throw new HttpError(502, `Not sent: ${r.error}`);
        return r;
      }
      if (m[1] === 'edit') return o.teamsDrafts.edit(chatId, typeof body.text === 'string' ? body.text : '') ?? { ok: false };
      o.teamsDrafts.clear(chatId);
      return { ok: true };
    }

    if (path === '/api/settings/teams-autoreply') {
      const names = Array.isArray(body.names) ? body.names.filter((x): x is string => typeof x === 'string') : [];
      o.settings.setTeamsAutoReply(names);
      o.activity.add({ source: 'dashboard', kind: 'settings', subject: 'Teams', action: 'annotated', reason: `auto-reply list: ${o.settings.teamsAutoReply.join(', ') || 'nobody'}` });
      return { autoReply: o.settings.teamsAutoReply };
    }

    if ((m = /^\/api\/whatsapp\/drafts\/(edit|regenerate|discard)$/.exec(path))) {
      const chatJid = typeof body.chatJid === 'string' ? body.chatJid : '';
      if (!chatJid || !o.drafts) throw new HttpError(400, 'chatJid required');
      if (m[1] === 'edit') {
        const d = o.drafts.edit(chatJid, typeof body.text === 'string' ? body.text : '');
        if (!d) throw new HttpError(404, 'no draft for this chat');
        return d;
      }
      if (m[1] === 'discard') {
        o.drafts.clear(chatJid);
        const task = (await o.store.list('work')).find((t) => t.source === 'whatsapp' && t.link === chatJid);
        if (task) await o.store.update(task.id, { labels: task.labels.filter((l) => l !== 'draft-ready') });
        return { ok: true };
      }
      const wa = o.receivers.find((r) => r.name === 'whatsapp') as WhatsAppReceiver | undefined;
      if (!wa?.redraft) throw new HttpError(409, 'WhatsApp is off');
      try {
        await wa.redraft(chatJid);
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
      return o.drafts.get(chatJid) ?? { ok: false };
    }

    if (path === '/api/settings/whatsapp-team') {
      const id = typeof body.id === 'string' ? body.id.replace(/[\s+()-]/g, '') : '';
      if (!/^\d{6,20}$/.test(id)) throw new HttpError(400, 'a phone number (with country code, e.g. 919876543210) or a WhatsApp id');
      o.settings.setTeamMember(id, typeof body.name === 'string' ? body.name : '', body.member !== false);
      o.activity.add({ source: 'dashboard', kind: 'team', subject: typeof body.name === 'string' && body.name ? body.name : id, action: 'annotated', reason: body.member === false ? 'removed from your team' : 'tagged as your team' });
      return { ok: true };
    }

    if (path === '/api/settings/whatsapp-purpose') {
      if (typeof body.jid !== 'string' || !body.jid) throw new HttpError(400, 'jid required');
      o.settings.setPurpose(body.jid, typeof body.text === 'string' ? body.text : '');
      return { jid: body.jid, purpose: o.settings.purposeOf(body.jid) ?? '' };
    }

    if (path === '/api/settings/whatsapp') {
      const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
      o.settings.setWhatsApp({ watch: strings(body.watch), keywords: strings(body.keywords) });
      const w = o.settings.whatsapp;
      o.activity.add({ source: 'dashboard', kind: 'settings', subject: 'WhatsApp', action: 'annotated', reason: `watching ${w.watch.length} chat(s), ${w.keywords.length} keyword(s)` });
      return w;
    }

    if ((m = /^\/api\/tasks\/(\d+)\/(done|replied|read|ignore)$/.exec(path))) {
      const id = m[1]!;
      const action = m[2]!;
      const task = await agentTask(id);
      const link = task.link?.startsWith('http') ? task.link : undefined;
      let adoResult: string | undefined;
      if (action === 'done') {
        // Azure DevOps only changes when the "Also update Azure DevOps" box was ticked.
        if (body.updateAdo === true) adoResult = await doneInAdo(task);
        await o.store.close(id);
      }
      if (action === 'replied') await o.store.update(id, { labels: task.labels.filter((l) => l !== 'needs-reply') });
      if (action === 'read') await o.store.update(id, { labels: task.labels.filter((l) => l !== 'new-comment') });
      if (action === 'ignore') {
        const bugId = bugIdOf(task);
        if (!bugId) throw new HttpError(400, 'only bug tasks can be ignored');
        o.settings.ignoreBug(bugId, task.title.replace(/^Bug \d+: /, ''));
        await o.store.comment(id, 'Ignored from the agents dashboard: not working on this bug.');
        await o.store.close(id);
      }
      o.activity.add({ source: 'dashboard', kind: action, subject: task.title, action: action === 'done' || action === 'ignore' ? 'done' : 'annotated', reason: adoResult ? `marked done by you · Azure DevOps: ${adoResult}` : `marked ${action} by you`, taskId: id, link });
      return { ok: true, ado: adoResult };
    }

    if ((m = /^\/api\/bugs\/(\d+)\/restore$/.exec(path))) {
      const bugId = Number(m[1]);
      if (!o.settings.restoreBug(bugId)) throw new HttpError(404, 'bug is not ignored');
      // Bring back its task if Ignore closed it.
      const since = new Date(Date.now() - TRACKED_DAYS * 86_400_000).toISOString();
      const task = (await o.store.listCompleted('work', since)).find((t) => bugIdOf(t) === bugId);
      if (task) await o.store.reopen(task.id);
      o.activity.add({ source: 'dashboard', kind: 'restore', subject: `Bug ${bugId}`, action: 'reopened', reason: 'restored by you', taskId: task?.id });
      return { ok: true, taskId: task?.id };
    }

    if ((m = /^\/api\/bugs\/(\d+)\/notes$/.exec(path))) {
      const bugId = Number(m[1]);
      const type: NoteType | undefined = body.type === 'recommendation' || body.type === 'comment' ? body.type : undefined;
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!type || !text) throw new HttpError(400, 'type (comment | recommendation) and text required');
      const note = o.bugNotes.add(bugId, type, text);
      const task = (await o.store.list('work')).find((t) => bugIdOf(t) === bugId);
      if (task) await o.store.comment(task.id, `Your ${type}: ${text}`);
      o.activity.add({ source: 'dashboard', kind: `note:${type}`, subject: `Bug ${bugId}`, action: 'annotated', reason: text.slice(0, 120), taskId: task?.id });
      return note;
    }

    // Reference library: add a link or an uploaded file (base64 in JSON), refresh, edit, remove.
    if (path.startsWith('/api/references')) {
      const lib = o.references;
      if (!lib) throw new HttpError(409, 'reference library is off');
      const text = (k: string) => (typeof body[k] === 'string' ? (body[k] as string) : undefined);
      try {
        let r;
        if (path === '/api/references/link') {
          if (!text('url')?.trim()) throw new HttpError(400, 'url required');
          r = await lib.addLink(text('url')!, text('title'), text('note'));
        } else if (path === '/api/references/file') {
          if (!text('name') || !text('data')) throw new HttpError(400, 'name and data (base64) required');
          r = lib.addFile(text('name')!, Buffer.from(text('data')!, 'base64'), text('title'), text('note'));
        } else if ((m = /^\/api\/references\/(\d+)\/(refresh|update|remove)$/.exec(path))) {
          if (m[2] === 'remove') {
            if (!lib.remove(m[1]!)) throw new HttpError(404, 'no such reference');
            o.activity.add({ source: 'dashboard', kind: 'reference', subject: `Reference ${m[1]}`, action: 'done', reason: 'removed' });
            return { ok: true };
          }
          r = m[2] === 'refresh' ? await lib.refresh(m[1]!) : lib.update(m[1]!, { title: text('title'), note: text('note') });
        } else throw new HttpError(404, 'not found');
        o.activity.add({ source: 'dashboard', kind: 'reference', subject: r.title, action: 'annotated', reason: `reference ${path.split('/').pop()}: ${r.source}`.slice(0, 160) });
        return r;
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
    }

    // Send any agent task to the Investigator: ADO items by their id, chat tasks with what to look into.
    if ((m = /^\/api\/tasks\/(\d+)\/investigate$/.exec(path))) {
      if (!o.investigator) throw new HttpError(409, 'Investigator is off — Azure DevOps is not connected');
      const task = await agentTask(m[1]!);
      const subject = bugIdOf(task) ?? chatSubject(task.id);
      try {
        return await o.investigator.start(subject, typeof body.focus === 'string' ? body.focus : undefined, servicesOf(body), referencesOf(body));
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
    }

    if ((m = /^\/api\/bugs\/(-?\d+)\/(investigate|terminal|review)$/.exec(path))) {
      if (!o.investigator) throw new HttpError(409, 'Investigator is off — Azure DevOps is not connected');
      const bugId = Number(m[1]);
      try {
        if (m[2] === 'investigate') return await o.investigator.start(bugId, typeof body.focus === 'string' ? body.focus : undefined, servicesOf(body), referencesOf(body));
        if (m[2] === 'terminal') return { result: await o.investigator.openTerminal(bugId) };
        const decision = body.decision;
        if (decision !== 'approve' && decision !== 'reject' && decision !== 'changes') throw new HttpError(400, 'decision: approve | reject | changes');
        return await o.investigator.review(bugId, decision, typeof body.feedback === 'string' ? body.feedback : undefined);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
    }

    // Close: finished with an item — hides its investigation and development from the lists.
    if ((m = /^\/api\/bugs\/(-?\d+)\/close$/.exec(path))) {
      if (!o.investigator && !o.developer) throw new HttpError(409, 'agents are off — Azure DevOps is not connected');
      const bugId = Number(m[1]);
      const dev = await o.developer?.close(bugId);
      const inv = await o.investigator?.close(bugId);
      if (!dev?.session && !inv) throw new HttpError(404, 'nothing to close');
      return { ok: true, removed: dev?.removed ?? [], kept: dev?.kept ?? [] };
    }

    if ((m = /^\/api\/bugs\/(-?\d+)\/(develop|dev-terminal|dev-review)$/.exec(path))) {
      if (!o.developer) throw new HttpError(409, 'Developer is off — Azure DevOps is not connected');
      const bugId = Number(m[1]);
      try {
        if (m[2] === 'develop') return await o.developer.start(bugId, { updateAdo: body.updateAdo === true });
        if (m[2] === 'dev-terminal') return { result: await o.developer.openTerminal(bugId) };
        const decision = body.decision;
        if (decision !== 'approve' && decision !== 'changes' && decision !== 'discard') throw new HttpError(400, 'decision: approve | changes | discard');
        return await o.developer.review(bugId, decision, typeof body.feedback === 'string' ? body.feedback : undefined);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
    }

    // Chat with an agent session: typed into its terminal.
    if ((m = /^\/api\/bugs\/(-?\d+)\/message$/.exec(path))) {
      const agent = body.agent === 'developer' ? o.developer : o.investigator;
      if (!agent) throw new HttpError(409, 'agent is off — Azure DevOps is not connected');
      if (typeof body.text !== 'string') throw new HttpError(400, 'text required');
      try {
        return { result: await agent.message(Number(m[1]), body.text) };
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
    }

    // Per-agent settings and prompts.
    if ((m = /^\/api\/agents\/(investigator|developer|messenger)\/settings$/.exec(path))) {
      try {
        const agent = m[1] as keyof AgentConfigs;
        const patch = Object.fromEntries(Object.entries(body).filter(([k]) => Object.hasOwn(AGENT_DEFAULTS[agent], k)));
        o.settings.setAgent(agent, patch);
        o.activity.add({ source: 'dashboard', kind: 'agent-settings', subject: agent, action: 'annotated', reason: `settings changed: ${Object.keys(patch).join(', ')}` });
        return await agentSettings(agent);
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
    }
    if ((m = /^\/api\/prompts\/([\w-]+)(\/reset)?$/.exec(path))) {
      if (!o.prompts || !isPromptName(m[1]!)) throw new HttpError(404, 'no such prompt');
      try {
        if (m[2]) o.prompts.reset(m[1]);
        else if (typeof body.text === 'string') o.prompts.set(m[1], body.text);
        else throw new Error('text required');
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
      o.activity.add({ source: 'dashboard', kind: 'prompt', subject: m[1], action: 'annotated', reason: m[2] ? 'prompt reset to default' : 'prompt edited' });
      return { ok: true, edited: o.prompts.edited(m[1]) };
    }

    if ((m = /^\/api\/bugs\/(\d+)\/notes\/(\d+)\/delete$/.exec(path))) {
      if (!o.bugNotes.remove(Number(m[1]), Number(m[2]))) throw new HttpError(404, 'no such note');
      return { ok: true };
    }

    throw new HttpError(404, 'not found');
  }

  async function agentSettings(agent: keyof AgentConfigs) {
    const config = o.settings.agents[agent];
    const local = agent === 'messenger' && o.messengerAi !== 'claude';
    const picked = new Set(agent === 'investigator' ? o.settings.agents.investigator.repos : []);
    return {
      agent,
      config,
      prompts: o.prompts?.list(agent) ?? [],
      // The Messenger on Ollama picks from the models pulled on this Mac.
      models: local ? ['', ...(await ollamaModels())] : MODELS,
      engine: agent === 'messenger' ? (local ? 'ollama' : 'claude') : undefined,
      defaultModel: local ? (process.env.OLLAMA_MODEL ?? DEFAULT_OLLAMA_MODEL) : undefined,
      permissionModes: agent === 'developer' ? PERMISSION_MODES : undefined,
      repos: agent === 'investigator' && o.reposRoot ? allRepos(o.reposRoot).map((r) => ({ name: r.name, remote: r.remote, picked: picked.has(r.name) })) : undefined,
      reposRoot: agent === 'investigator' ? o.reposRoot : undefined,
    };
  }

  function conversation(bugId: number, agent: string) {
    const a = agent === 'developer' ? o.developer : o.investigator;
    if (!a) throw new HttpError(409, 'agent is off — Azure DevOps is not connected');
    try {
      return a.conversation(bugId);
    } catch (err) {
      throw new HttpError(404, err instanceof Error ? err.message : String(err));
    }
  }

  return async function handle(req: Request): Promise<Response | undefined> {
    const url = new URL(req.url);
    const asset = ASSETS[url.pathname];
    if (asset) return new Response(asset.file, { headers: { 'Content-Type': asset.type, 'Cache-Control': 'no-cache' } });
    if (!PAGES.has(url.pathname) && !url.pathname.startsWith('/api/')) return undefined;
    if (!localHosts.has(req.headers.get('host') ?? '')) return new Response('forbidden', { status: 403 });

    try {
      if (req.method === 'GET') {
        if (PAGES.has(url.pathname)) return new Response(page, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        const as = /^\/api\/agents\/(investigator|developer|messenger)\/settings$/.exec(url.pathname);
        if (as) return Response.json(await agentSettings(as[1] as keyof AgentConfigs), { headers: { 'Cache-Control': 'no-store' } });
        const conv = /^\/api\/bugs\/(-?\d+)\/conversation$/.exec(url.pathname);
        if (conv) return Response.json(conversation(Number(conv[1]), url.searchParams.get('agent') ?? 'investigator'), { headers: { 'Cache-Control': 'no-store' } });
        if (url.pathname === '/api/overview') return Response.json(await overview(), { headers: { 'Cache-Control': 'no-store' } });
        if (url.pathname === '/api/whatsapp/chats') return Response.json(chats(), { headers: { 'Cache-Control': 'no-store' } });
        if (url.pathname === '/api/whatsapp/people') return Response.json(people(), { headers: { 'Cache-Control': 'no-store' } });
        if (url.pathname === '/api/references') return Response.json({ references: o.references?.list() ?? [], index: o.references?.indexFile }, { headers: { 'Cache-Control': 'no-store' } });
        if (url.pathname === '/api/activity') return Response.json(searchActivity(url.searchParams), { headers: { 'Cache-Control': 'no-store' } });
        const dev = /^\/api\/bugs\/(-?\d+)\/dev$/.exec(url.pathname);
        if (dev && o.developer) return Response.json(o.developer.changes(Number(dev[1])), { headers: { 'Cache-Control': 'no-store' } });
        const rep = /^\/api\/bugs\/(-?\d+)\/report$/.exec(url.pathname);
        if (rep && o.investigator) return Response.json(o.investigator.report(Number(rep[1])), { headers: { 'Cache-Control': 'no-store' } });
        throw new HttpError(404, 'not found');
      }
      if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
      if (req.headers.get('content-type') !== 'application/json') throw new HttpError(415, 'JSON request required');
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      return Response.json(await write(url.pathname, body ?? {}));
    } catch (err) {
      if (err instanceof HttpError) return new Response(err.message, { status: err.status });
      throw err;
    }
  };
}
