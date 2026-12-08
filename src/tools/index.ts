import type { ToolDef } from './define.ts';
import { entryTools } from './entries.ts';
import { reportTools } from './reports.ts';
import { topicTools } from './topics.ts';

/**
 * Every tool the server exposes: the memory bank, plus the report tools the
 * Investigator and Developer sessions use. Add a group here and it's registered.
 */
export const ALL_TOOLS: ToolDef[] = [...topicTools, ...entryTools, ...reportTools] as ToolDef[];
