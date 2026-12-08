import { z } from 'zod';
import type { MemoryBank } from '../bank/bank.ts';
import type { ReportsDb } from '../store/reports.ts';

/** Everything a tool may touch. Built once in index.ts, faked in tests. */
export interface ToolContext {
  /** The memory bank: topic pages in markdown. What the MCP tools read and write. */
  bank: MemoryBank;
  /** Base folder for relative paths in the Files tools (TODO_BRAIN_FILES_ROOT). */
  filesRoot?: string;
  /** Local date as YYYY-MM-DD — injectable so tests don't depend on the clock. */
  today: () => string;
  /** Existence check for remembered paths — injectable for tests. */
  exists: (path: string) => boolean;
  /** Investigation reports (SQLite, beside the items). */
  reports?: ReportsDb;
}

export interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  description: string;
  input: S;
  run: (ctx: ToolContext, args: z.infer<z.ZodObject<S>>) => Promise<unknown>;
}

/** Identity helper that keeps `args` typed from the input shape. */
export const defineTool = <S extends z.ZodRawShape>(def: ToolDef<S>): ToolDef<S> => def;

export const topicArg = z.string().min(1).describe('Topic slug (file name without .md) or its title, as listed by brief');

export const dateArg = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .describe('YYYY-MM-DD; defaults to today');

/** Lowercase, dash-separated label ("Waiting On" → "waiting-on"). */
export const toLabel = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** Every whitespace-separated word of `query` appears somewhere in the haystack. */
export const matches = (query: string | undefined, ...fields: (string | undefined)[]) => {
  if (!query?.trim()) return true;
  const hay = fields.filter(Boolean).join(' ').toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
};
