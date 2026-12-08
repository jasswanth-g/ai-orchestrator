import { z } from 'zod';
import { type Page, STATUSES, openPoints, section, setSection, slugify } from '../bank/page.ts';
import { defineTool, topicArg } from './define.ts';

const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

const pageView = (slug: string, page: Page) => ({
  topic: slug,
  title: page.title,
  status: page.status,
  updated: page.updated || undefined,
  whereItStands: section(page, 'state') || undefined,
  open: openPoints(page),
});

export const topicTools = [
  defineTool({
    name: 'brief',
    description:
      'Overview of the memory bank: every active topic with where it stands now and its open points, plus the open points ' +
      'that are due today or overdue. Use at the start of a session or when the user switches context.',
    input: {},
    async run({ bank, today }) {
      const day = today();
      const all = bank.all();
      const active = all.filter((t) => t.page.status === 'active');
      const due = active
        .flatMap(({ slug, page }) => openPoints(page).map((p) => ({ topic: slug, ...p })))
        .filter((p) => p.due !== undefined && p.due <= day)
        .sort((a, b) => a.due!.localeCompare(b.due!))
        .map(({ notes: _notes, ...p }) => ({ ...p, overdueDays: daysBetween(p.due!, day) }));
      return {
        today: day,
        folder: bank.dir,
        dueTodayOrOverdue: due,
        active: active.map(({ slug, page }) => pageView(slug, page)),
        paused: all.filter((t) => t.page.status === 'paused').map((t) => t.slug),
        done: all.filter((t) => t.page.status === 'done').map((t) => t.slug),
      };
    },
  }),
  defineTool({
    name: 'read_topic',
    description: 'The full page of one topic as markdown: what it is, where it stands, open points, key facts, decisions, log and files.',
    input: { topic: topicArg },
    async run({ bank }, { topic }) {
      return { topic: slugify(topic), markdown: bank.raw(topic) };
    },
  }),
  defineTool({
    name: 'write_topic',
    description:
      'Create a topic page, or update its summary. A topic is one thing being worked on or built (an integration, a feature, a release). ' +
      '`what` explains the topic to someone who has never seen it. `state` is where it stands right now and REPLACES the previous text, ' +
      'so write the whole current picture, not just the latest change. Pages are read by a person without Claude: write full sentences, ' +
      'spell out names and abbreviations, and never refer to "this session" or "the above".',
    input: {
      topic: z.string().min(1).describe('Existing topic slug or title; for a new topic, its title, e.g. "TCPL DMS integration"'),
      what: z.string().optional().describe('What this is: two or three plain sentences'),
      state: z.string().optional().describe('Where it stands now; replaces the previous text'),
      status: z.enum(STATUSES).optional().describe('active (default), paused, or done'),
      people: z.array(z.string()).optional().describe('Who is involved, e.g. "Nethravathy (TCPL)"; replaces the list'),
      tags: z.array(z.string()).optional().describe('Replaces the list'),
      title: z.string().min(1).optional().describe('Rename the page heading (the file name stays)'),
    },
    async run({ bank, today }, a) {
      const edit = (page: Page) => {
        if (a.title) page.title = a.title.trim();
        if (a.what !== undefined) setSection(page, 'what', a.what);
        if (a.state !== undefined) setSection(page, 'state', a.state);
        if (a.status) page.status = a.status;
        if (a.people) page.people = a.people.map((p) => p.trim()).filter(Boolean);
        if (a.tags) page.tags = a.tags.map(slugify).filter(Boolean);
      };
      if (bank.has(a.topic)) return { created: false, ...pageView(slugify(a.topic), bank.change(a.topic, today(), edit)) };
      if (!a.what) throw new Error(`"${a.topic}" is a new topic, so say what it is (the \`what\` argument).`);
      const { slug, page } = bank.create(a.topic, today(), edit);
      return { created: true, ...pageView(slug, page) };
    },
  }),
];
