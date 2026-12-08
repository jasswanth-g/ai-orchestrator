#!/usr/bin/env bun
import { dirname, join } from 'node:path';
import { AdoClient, adoConfig } from './ado/client.ts';
import { adoHookSecret, adoReceiver } from './ado/receiver.ts';
import { Developer } from './developer/service.ts';
import { Investigator } from './investigator/service.ts';
import { claudeReadGoogleDoc, References } from './investigator/references.ts';
import { DECISION_SCHEMA as TEAMS_DECISION, type Decision as TeamsDecision, noteSearch, teamsResponder } from './teams/responder.ts';
import { teamsReceiver } from './teams/receiver.ts';
import { agentsDashboard } from './agents-dashboard/routes.ts';
import { Prompts } from './agents-prompts.ts';
import { BugNotes, Settings } from './agents-settings.ts';
import { MemoryBank } from './bank/bank.ts';
import { bankNotes } from './bank/notes.ts';
import { bankDir, dbPath, log, pickStore, reportsPath } from './config.ts';
import { ReportsDb } from './store/reports.ts';
import { ActivityLog } from './events/activity.ts';
import { errText, type Receiver } from './events/receiver.ts';
import { SeenIds } from './events/seen.ts';
import { resolvePath } from './tools/files.ts';
import { BridgeSupervisor, bridgeSecret } from './whatsapp/bridge.ts';
import { listChats, whatsappReceiver } from './whatsapp/receiver.ts';
import { Drafts, DRAFT_SCHEMA, type DraftOut } from './whatsapp/drafts.ts';
import { claudeJson, DECISION_SCHEMA, type Decision } from './whatsapp/triage.ts';
import { CLAUDE_ALIASES, ollamaJson } from './ollama.ts';
import { whatsappUi } from './whatsapp/ui.ts';

/**
 * One process for every agent input: a local event server with a route per
 * source, plus the WhatsApp bridge as a child process.
 *
 *   /hooks/ado        Azure DevOps service hooks (via a tunnel)   — off with ADO=off
 *   /hooks/whatsapp   bridges/whatsapp, spawned here              — off with WHATSAPP_BRIDGE=off
 *   /                 agents dashboard: sources, agent tasks, activity feed
 *   /whatsapp         connection page: status, pairing QR, unlink
 *
 * Env: AGENTS_PORT (4320), ADO (off), ADO_HOOK_SECRET (default: stored secret), ADO_POLL_MINUTES (10; 0 = off),
 * WHATSAPP_WATCH_CHATS / WHATSAPP_KEYWORDS (first-run defaults; then the dashboard), WHATSAPP_STORE_DIR (bridge session + messages.db).
 */

const port = Number(process.env.AGENTS_PORT ?? 4320);

/**
 * The code this process started with. Page files are read from disk on every
 * request but routes load once, so after a pull/commit the two can disagree —
 * the dashboard warns until the server is restarted.
 */
const repoRoot = new URL('..', import.meta.url).pathname;
const headCommit = () => Bun.spawnSync(['git', '-C', repoRoot, 'rev-parse', '--short', 'HEAD']).stdout.toString().trim();
const startedCommit = headCommit();
const codeStatus = () => {
  const current = headCommit();
  return { running: startedCommit, current, stale: !!startedCommit && !!current && current !== startedCommit };
};
const list = (v?: string) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const stateDir = dirname(dbPath);
const store = pickStore();
const bank = new MemoryBank(bankDir);
const receivers: Receiver[] = [];
const activity = new ActivityLog(join(stateDir, 'agents-activity.jsonl'));
// Watched chats, keywords and ignored bugs — edited on the dashboard; env vars only seed the first run.
const settings = new Settings(join(stateDir, 'agents-settings.json'), {
  watch: list(process.env.WHATSAPP_WATCH_CHATS),
  keywords: list(process.env.WHATSAPP_KEYWORDS),
});
const bugNotes = new BugNotes(join(stateDir, 'bug-notes.json'));
// Agent prompts, editable on each agent's page (defaults: prompts/*.md).
const prompts = new Prompts(join(stateDir, 'prompts'));
// Reference documents (links and files) the Investigator and Developer read — added on the Investigator page.
const references = new References(join(stateDir, 'investigator', 'references'), claudeReadGoogleDoc);
const reposRoot = resolvePath(process.env.INVESTIGATOR_REPOS ?? '~/Documents/GitHub');
/**
 * The Messenger's model: local Ollama unless MESSENGER_AI=claude. The model comes from
 * the agent's page, else the env var, else the default (OLLAMA_MODEL / Claude Code's).
 */
const messengerOnClaude = process.env.MESSENGER_AI === 'claude';
const messengerModel = (env?: string) => () => {
  const m = settings.agents.messenger.model || env || undefined;
  // A Claude alias saved before the switch means nothing to Ollama (and the other way round).
  return m && CLAUDE_ALIASES.test(m) !== messengerOnClaude ? undefined : m;
};
const messengerJson = <T>(schema: object, env?: string) =>
  messengerOnClaude ? claudeJson<T>(schema, { model: messengerModel(env) }) : ollamaJson<T>(schema, { model: messengerModel(env) });

// ADO is on unless ADO=off. Without a tunnel it still runs the startup catch-up.
const adoOn = process.env.ADO !== 'off';
let adoError: string | undefined;
if (adoOn) {
  try {
    receivers.push(
      await adoReceiver({
        store,
        secret: adoHookSecret(),
        isIgnored: settings.isIgnored,
        seen: new SeenIds(join(stateDir, 'ado-events-seen.json')),
        activity,
        statsFile: join(stateDir, 'ado-stats.json'),
      }),
    );
  } catch (err) {
    // e.g. `az login` expired — keep WhatsApp running and show the error on the dashboard.
    adoError = errText(err);
    log(`ado: failed to start — ${adoError}`);
  }
} else log('ado: off (ADO=off)');

// One ADO client for the Investigator and the dashboard's Done → ADO state changes.
const adoClient = adoOn && !adoError ? new AdoClient(adoConfig()) : undefined;
const reportsDb = new ReportsDb(reportsPath());

// Investigator: one iTerm + Claude Code session per bug, started from the dashboard.
const investigator =
  adoOn && !adoError
    ? new Investigator({
        stateDir,
        reposRoot: reposRoot,
        repoRemote: process.env.INVESTIGATOR_REPO_REMOTE ?? 'dev.azure.com/xavica',
        store,
        reports: reportsDb,
        reportsPath: reportsPath(),
        bugNotes,
        activity,
        ado: adoClient!,
        config: () => settings.agents.investigator,
        prompts,
        references,
      })
    : undefined;

// Developer: implements an approved report in git worktrees, in its own iTerm session.
const developer = investigator
  ? new Developer({
      stateDir,
      reposRoot: reposRoot,
      repoRemote: process.env.INVESTIGATOR_REPO_REMOTE ?? 'dev.azure.com/xavica',
      store,
      reports: reportsDb,
      reportsPath: reportsPath(),
      investigations: investigator.investigations,
      bugNotes,
      activity,
      ado: adoClient,
      knowledgeDir: dirname(investigator.knowledgeFile),
      config: () => settings.agents.developer,
      prompts,
      references,
    })
  : undefined;

const bridgeOn = process.env.WHATSAPP_BRIDGE !== 'off';
const waDrafts = new Drafts(join(stateDir, 'whatsapp-drafts.json'));
const teamsDrafts = new Drafts(join(stateDir, 'teams-drafts.json'));
const waStoreDir = resolvePath(process.env.WHATSAPP_STORE_DIR ?? '~/Documents/GitHub/whatsapp-mcp/whatsapp-bridge/store');
// Shared with the bridge and the WhatsApp MCP server via <store>/bridge-secret.
const waSecret = bridgeOn ? bridgeSecret(waStoreDir) : '';
if (bridgeOn) {
  if (!settings.whatsapp.watch.length) log('whatsapp: no chats watched yet — pick them on the dashboard');
  receivers.push(
    whatsappReceiver({
      store,
      secret: waSecret,
      storeDir: waStoreDir,
      settings: () => settings.whatsapp,
      seen: new SeenIds(join(stateDir, 'whatsapp-seen.json')),
      checkpointFile: join(stateDir, 'whatsapp-checkpoint.txt'),
      activity,
      skipped: new ActivityLog(join(stateDir, 'whatsapp-skipped.jsonl'), 100),
      statsFile: join(stateDir, 'whatsapp-stats.json'),
      // AI reading of group context (off with WHATSAPP_AI=off; WHATSAPP_AI_MODEL picks the model).
      ai:
        process.env.WHATSAPP_AI === 'off'
          ? undefined
          : { ask: messengerJson<Decision>(DECISION_SCHEMA, process.env.WHATSAPP_AI_MODEL), names: () => settings.whatsapp.keywords, purpose: settings.purposeOf, prompt: () => prompts.text('whatsapp-triage') },
      team: () => settings.team,
      // Draft replies for 1:1 chats — the agents never send WhatsApp messages.
      drafts:
        process.env.WHATSAPP_AI === 'off'
          ? undefined
          : { store: waDrafts, write: messengerJson<DraftOut>(DRAFT_SCHEMA, process.env.WHATSAPP_AI_MODEL), names: () => settings.whatsapp.keywords, prompt: () => prompts.text('whatsapp-draft') },
    }),
  );
} else log('whatsapp: off (WHATSAPP_BRIDGE=off)');

// Teams: 1:1 messages via macOS notifications + the claude.ai Microsoft 365 connector.
// Off with TEAMS=off. Auto-replies only to people on the dashboard's list.
if (process.env.TEAMS !== 'off') {
  receivers.push(
    teamsReceiver({
      activity,
      drafts: teamsDrafts,
      // Claude Code reads and sends through Teams (the M365 connector); the Messenger's model writes the reply.
      responder: teamsResponder({
        claudeModel: () => process.env.TEAMS_CLAUDE_MODEL ?? 'haiku',
        decide: messengerJson<TeamsDecision>(TEAMS_DECISION, process.env.TEAMS_AI_MODEL),
        // What I know lives in the memory bank now (markdown topic pages), not in the store's memory bucket.
        notes: noteSearch(async () => bankNotes(bank)),
        prompt: () => prompts.text('teams-reply'),
      }),
      autoReply: () => settings.teamsAutoReply,
      stateFile: join(stateDir, 'teams-last-notification.txt'),
      kindsFile: join(stateDir, 'teams-chat-kinds.json'),
      statsFile: join(stateDir, 'teams-stats.json'),
    }),
  );
} else log('teams: off (TEAMS=off)');

const bridge = bridgeOn
  ? // The bridge forwards every chat; the intake filters by the (editable) watch list.
    new BridgeSupervisor({ storeDir: waStoreDir, eventUrl: `http://127.0.0.1:${port}/hooks/whatsapp`, secret: waSecret, watch: [] })
  : undefined;
const whatsappPage = whatsappUi({
  bridge,
  port,
  // Watched chats by name for the connection page (stored as JIDs).
  watch: () => {
    const chats = listChats(waStoreDir);
    return settings.whatsapp.watch.map((w) => chats.find((c) => c.jid === w)?.name ?? w);
  },
});
const dashboard = agentsDashboard({
  port,
  store,
  receivers,
  activity,
  bridge,
  adoOn,
  adoError,
  settings,
  bugNotes,
  investigator,
  developer,
  codeStatus,
  drafts: waDrafts,
  teamsDrafts,
  ado: adoClient,
  reports: reportsDb,
  waStoreDir: bridgeOn ? waStoreDir : undefined,
  prompts,
  reposRoot,
  messengerAi: messengerOnClaude ? 'claude' : 'ollama',
  references,
});

Bun.serve({
  hostname: '127.0.0.1',
  port,
  async fetch(req) {
    const url = new URL(req.url);
    const ui = (await dashboard(req)) ?? (await whatsappPage(req));
    if (ui) return ui;
    if (url.pathname === '/health') return Response.json({ ok: true, receivers: receivers.map((r) => r.name) });
    const r = receivers.find((x) => x.path === url.pathname);
    if (!r || req.method !== 'POST') return new Response('not found', { status: 404 });
    return r.handle(req);
  },
});
log(`agents listening on http://127.0.0.1:${port} — ${receivers.map((r) => r.path).join(', ') || 'no receivers'}`);
log(`agents dashboard: http://127.0.0.1:${port}/${bridge ? ` · WhatsApp connection: http://127.0.0.1:${port}/whatsapp` : ''}`);

for (const r of receivers) await r.catchUp().catch((err) => log(`${r.name} catch-up failed: ${errText(err)}`));

// Without a tunnel ADO can't push events, so newly assigned items (any type) would wait
// for a restart or Refresh: re-run its catch-up on a timer. ADO_POLL_MINUTES=0 turns it off.
const adoPoll = Number(process.env.ADO_POLL_MINUTES ?? 10);
const adoReceiverOn = receivers.find((r) => r.name === 'ado');
if (adoReceiverOn && adoPoll > 0) {
  setInterval(() => adoReceiverOn.catchUp().catch((err) => log(`ado poll failed: ${errText(err)}`)), adoPoll * 60_000);
  log(`ado: checking for newly assigned work items every ${adoPoll} min`);
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    bridge?.stop();
    log('agents stopping');
    setTimeout(() => process.exit(0), 1500);
  });
}

if (bridge) void bridge.start();
