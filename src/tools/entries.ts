import { z } from 'zod';
import { parseDue } from '../due.ts';
import { addDated, addEntry, addOpen, openPoints, section, setSection, slugify, splitEntries, takeOpen } from '../bank/page.ts';
import { dateArg, defineTool, matches, topicArg } from './define.ts';
import { resolvePath } from './files.ts';

/** Local noon, so a date never shifts a day when read back in another offset. */
const asDate = (ymd: string) => new Date(`${ymd}T12:00:00`);

export const entryTools = [
  defineTool({
    name: 'log',
    description:
      'Record something on a topic page. kind "log" = what happened or what was done (dated, newest first). ' +
      '"decision" = what was decided and why (dated). "fact" = something that stays true and is worth knowing later ' +
      '(how a system behaves, who owns what). Write one self-contained sentence or two that a person can follow without Claude.',
    input: {
      topic: topicArg,
      text: z.string().min(1),
      kind: z.enum(['log', 'decision', 'fact']).default('log'),
      date: dateArg.optional(),
    },
    async run({ bank, today }, { topic, text, kind, date }) {
      const on = date ?? today();
      const page = bank.change(topic, today(), (p) => {
        if (kind === 'fact') addEntry(p, 'facts', `${text.trim()} _(${on})_`, 'bottom');
        else addDated(p, kind === 'decision' ? 'decisions' : 'log', on, text);
      });
      return { topic, kind, date: on, title: page.title };
    },
  }),
  defineTool({
    name: 'open_point',
    description:
      'Add something still open on a topic: a thing to do, a reply owed, or a question waiting on someone. ' +
      'Say who it is waiting on when it is not us.',
    input: {
      topic: topicArg,
      text: z.string().min(1).describe('The point in one line'),
      due: z.string().optional().describe('YYYY-MM-DD, today, tomorrow, a weekday, "next week" or "in N days/weeks"'),
      notes: z.string().optional().describe('Context: who asked, when, where the draft is, what blocks it'),
    },
    async run({ bank, today }, { topic, text, due, notes }) {
      const day = today();
      const point = { text, due: due ? parseDue(due, asDate(day)) : undefined, notes };
      const page = bank.change(topic, day, (p) => addOpen(p, point));
      return { topic, added: text, due: point.due, open: openPoints(page).length };
    },
  }),
  defineTool({
    name: 'close_point',
    description:
      'Close an open point: it leaves the Open list and goes into the Log with today\'s date and the outcome ' +
      '(what was done, or the answer that came back).',
    input: {
      topic: topicArg,
      match: z.string().min(1).describe('Words from the open point; must match exactly one'),
      outcome: z.string().optional().describe('What was done or what the answer was'),
    },
    async run({ bank, today }, { topic, match, outcome }) {
      let closed = '';
      const page = bank.change(topic, today(), (p) => {
        const point = takeOpen(p, match);
        closed = point.text;
        const lines = [`Closed: ${point.text}`, outcome ? `Outcome: ${outcome.trim()}` : '', point.notes ?? ''].filter(Boolean);
        addDated(p, 'log', today(), lines.join('\n'));
      });
      return { topic, closed, open: openPoints(page).length };
    },
  }),
  defineTool({
    name: 'remember_file',
    description:
      'Record on a topic page where a file or folder lives. Call this when you save, create or move a file that belongs to the topic. ' +
      'Relative paths resolve against the work folder. The same path recorded again replaces the old line.',
    input: {
      topic: topicArg,
      path: z.string().min(1),
      description: z.string().min(1).describe('What the file is, in words the user would search for'),
    },
    async run({ bank, today, filesRoot, exists }, { topic, path, description }) {
      const isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(path);
      const where = isUrl ? path : resolvePath(path, filesRoot);
      const tick = `\`${where}\``;
      bank.change(topic, today(), (p) => {
        const { lead, entries } = splitEntries(section(p, 'files'));
        const kept = entries.filter((e) => !e.includes(tick));
        setSection(p, 'files', [lead, kept.join('\n')].filter(Boolean).join('\n\n'));
        addEntry(p, 'files', `${tick} — ${description.trim()}`, 'bottom');
      });
      return { topic, path: where, exists: isUrl ? undefined : exists(where) };
    },
  }),
  defineTool({
    name: 'search',
    description:
      'Find where something is written in the memory bank: facts, decisions, log entries, open points and file locations ' +
      'across all topics (or one). Every word of the query must appear in the entry.',
    input: {
      query: z.string().min(1),
      topic: topicArg.optional(),
      limit: z.number().int().min(1).max(100).default(20),
    },
    async run({ bank }, { query, topic, limit }) {
      const pages = topic ? [{ slug: slugify(topic), page: bank.read(topic) }] : bank.all();
      const hits: { topic: string; section: string; text: string }[] = [];
      for (const { slug, page } of pages) {
        if (matches(query, `${page.title} ${page.people.join(' ')} ${page.tags.join(' ')}`)) {
          hits.push({ topic: slug, section: 'title', text: page.title });
        }
        for (const s of page.sections) {
          const { lead, entries } = splitEntries(s.body);
          // Prose sections match by paragraph, list sections by entry.
          const chunks = [...lead.split(/\n{2,}/), ...entries].map((c) => c.trim()).filter(Boolean);
          for (const text of chunks) if (matches(query, text)) hits.push({ topic: slug, section: s.heading, text });
        }
      }
      return { total: hits.length, hits: hits.slice(0, limit) };
    },
  }),
];
