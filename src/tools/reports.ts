import { z } from 'zod';
import { CONFIDENCE, COVERED, type ReportsDb, VERDICTS } from '../store/reports.ts';
import { defineTool, type ToolContext } from './define.ts';

/**
 * Investigation reports: the Investigator saves them here (each save is a new
 * version tagged to the bug and its investigation), the developer reviews them
 * on the agents dashboard, and any Claude session can read them back.
 *
 * The limits are the point: a report is a decision aid, not a dump of context.
 */

const short = (max: number, what: string) => z.string().trim().min(1).max(max).describe(`${what} (max ${max} characters)`);

export const reportInput = {
  bugId: z.number().int().refine((n) => n !== 0, 'not 0').describe('Azure DevOps work item id, or the negative id given for a chat task'),
  investigationId: z.string().optional().describe('Investigation (Claude Code session) id, if known'),
  verdict: z.enum(VERDICTS),
  confidence: z.enum(CONFIDENCE),
  summary: short(300, 'What is wrong and what to do, in 1-2 plain sentences'),
  requirement: z.object({
    covered: z.enum(COVERED).describe('Is the expected behaviour in the Story / acceptance criteria?'),
    note: short(250, 'The deciding line from the requirement, or why it is unclear'),
  }),
  rootCause: short(350, 'The condition that produces the wrong result, and where'),
  services: z
    .array(
      z.object({
        service: z.string().trim().min(1).max(80).describe('The repo folder name, e.g. bms-order-service'),
        change: short(250, 'What changes in this service, in plain words — no code'),
      }),
    )
    .max(8)
    .describe('The services (repos) the change touches, one line each (max 8). No code, no file-by-file diff.'),
  fix: z.object({
    approach: short(300, 'The change in plain words, 1-2 sentences'),
  }),
  tests: z.array(short(160, 'One check')).max(4).describe('How to verify the fix (max 4)'),
  openQuestions: z.array(short(200, 'One question')).max(4).default([]).describe('Only questions that block or change the fix (max 4)'),
  related: z
    .array(z.object({ id: z.number().int().describe('Work item id'), how: short(160, 'How it relates: must be done first / blocked by this / same change covers both / overlaps') }))
    .max(6)
    .default([])
    .describe('Other work items (from BRIEF.md "Related work") this one depends on, blocks, or shares a change with — only when it matters (max 6)'),
};

const reportsOf = (ctx: ToolContext): ReportsDb => {
  if (!ctx.reports) throw new Error('reports are not available in this store setup');
  return ctx.reports;
};

export const reportTools = [
  defineTool({
    name: 'save_report',
    description:
      'Save an investigation report for an Azure DevOps bug. Each call adds a new version (earlier versions are kept). ' +
      'Be concise: only what the developer needs to decide and act — no restated bug text, no exploration log.',
    input: reportInput,
    async run(ctx, a) {
      const { bugId, investigationId, ...body } = a;
      const saved = reportsOf(ctx).save(bugId, body, investigationId);
      return { bugId, version: saved.version, saved: true };
    },
  }),
  defineTool({
    name: 'get_report',
    description: 'Read the latest (or a given) version of a bug\'s investigation report, with the developer\'s reviews and feedback.',
    input: {
      bugId: z.number().int().refine((n) => n !== 0, 'not 0'),
      version: z.number().int().positive().optional(),
    },
    async run(ctx, a) {
      const db = reportsOf(ctx);
      const report = db.get(a.bugId, a.version);
      if (!report) return { bugId: a.bugId, report: null };
      return { report, reviews: db.reviews(a.bugId) };
    },
  }),
  defineTool({
    name: 'list_reports',
    description: 'List investigation reports (latest version of each), newest first, optionally for one bug.',
    input: { bugId: z.number().int().refine((n) => n !== 0, 'not 0').optional() },
    async run(ctx, a) {
      return reportsOf(ctx).list(a.bugId);
    },
  }),
  defineTool({
    name: 'save_dev_result',
    description:
      'Developer agent: record what you implemented for a bug — a short summary, the files changed per repo, and the tests you ran with their result. ' +
      'Each call is a new version. Changes stay uncommitted in the worktree; the developer reviews them on the dashboard.',
    input: {
      bugId: z.number().int().refine((n) => n !== 0, 'not 0'),
      sessionId: z.string().optional().describe('Your session id, if known'),
      summary: short(400, 'What you changed and why, in 2-3 plain sentences'),
      changes: z.array(z.object({ repo: z.string().min(1), files: z.array(z.string().min(1)).min(1).max(20) })).min(1).max(6),
      tests: z
        .array(z.object({ command: z.string().min(1).max(200), result: z.enum(['passed', 'failed', 'not-run']), note: z.string().max(300).optional() }))
        .max(6)
        .describe('Each test/type-check/lint command you ran and its result; not-run with a note if there was none'),
      notes: z.array(short(250, 'One note')).max(4).default([]).describe('Only what the reviewer must know: deviations from the report, follow-ups'),
    },
    async run(ctx, a) {
      const { bugId, sessionId, ...body } = a;
      const saved = reportsOf(ctx).saveDevResult(bugId, body, sessionId);
      return { bugId, version: saved.version, saved: true };
    },
  }),
  defineTool({
    name: 'get_dev_result',
    description: "Developer agent: read your latest result for a bug, the developer's reviews and feedback on it, and the approved report you are implementing.",
    input: { bugId: z.number().int().refine((n) => n !== 0, 'not 0') },
    async run(ctx, a) {
      const db = reportsOf(ctx);
      return { result: db.devResult(a.bugId) ?? null, reviews: db.devReviews(a.bugId), report: db.get(a.bugId) ?? null };
    },
  }),
];
