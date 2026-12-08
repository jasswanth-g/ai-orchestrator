import type { BugNote } from '../agents-settings.ts';
import type { AdoClient } from '../ado/client.ts';
import { htmlToText, toPerson } from '../ado/events.ts';

/**
 * Builds BRIEF.md: everything the Investigator needs about one bug, gathered
 * up front so the session starts with the facts instead of hunting for them —
 * the bug and its repro steps, every comment, the parent Story's requirement
 * and acceptance criteria, the Feature above it, and my own notes.
 */

const idOf = (url: string) => Number(url.split('/').pop());

/** HTML → text, keeping image and link targets visible (screenshots live in ADO attachments). */
function richText(html: string | undefined): string {
  if (!html) return '';
  const withLinks = html
    .replace(/<img[^>]*src="([^"]+)"[^>]*>/gi, ' [image: $1] ')
    .replace(/<a[^>]*href="([^"#][^"]*)"[^>]*>(.*?)<\/a>/gi, '$2 ($1)');
  return htmlToText(withLinks);
}

const REL_NAMES: Record<string, string> = {
  'System.LinkTypes.Related': 'related',
  'System.LinkTypes.Dependency-Reverse': 'must be done first (predecessor)',
  'System.LinkTypes.Dependency-Forward': 'depends on this one (successor)',
  'System.LinkTypes.Duplicate-Forward': 'duplicate',
  'System.LinkTypes.Duplicate-Reverse': 'duplicate of',
};
const MAX_LINKED = 12;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * Work items that may depend on or overlap this one: its own related /
 * predecessor / successor links, and the other children of its Feature (or of
 * the Story's Feature) — stories under one feature are often parts of one change.
 */
async function linkedWork(ado: AdoClient, self: number, links: Array<{ id: number; how: string }>): Promise<string> {
  const seen = new Set<number>([self]);
  const rows: string[] = [];
  for (const { id, how } of links) {
    if (seen.has(id) || rows.length >= MAX_LINKED) continue;
    seen.add(id);
    try {
      const w = await ado.workItem(id);
      const f = w.fields;
      const what = clip(richText(f['System.Description']).replace(/\s+/g, ' ').trim(), 300);
      const ac = clip(richText(f['Microsoft.VSTS.Common.AcceptanceCriteria']).replace(/\s+/g, ' ').trim(), 300);
      rows.push(`### ${f['System.WorkItemType']} ${id}: ${f['System.Title']}\n\n- How it's linked: ${how}\n- State: ${f['System.State']}${f['System.AssignedTo'] ? ` · Assigned to: ${toPerson(f['System.AssignedTo'])?.name}` : ''}\n- Link: ${ado.bugUrl(id)}${what ? `\n- What: ${what}` : ''}${ac ? `\n- Acceptance: ${ac}` : ''}`);
    } catch {
      rows.push(`### Work item ${id}\n\n- How it's linked: ${how}\n- (couldn't be read)`);
    }
  }
  return rows.join('\n\n');
}

const section = (title: string, body: string) => (body.trim() ? `## ${title}\n\n${body.trim()}\n` : `## ${title}\n\n_(empty)_\n`);

export interface BriefFacts {
  bugId: number;
  title: string;
  application?: string;
  parentStoryId?: number;
  markdown: string;
}

export async function buildBrief(ado: AdoClient, bugId: number, notes: BugNote[]): Promise<BriefFacts> {
  const bug = await ado.workItem(bugId);
  const f = bug.fields;
  const parentId = bug.relations.find((r) => r.rel === 'System.LinkTypes.Hierarchy-Reverse')?.url;
  const related = bug.relations.filter((r) => r.rel === 'System.LinkTypes.Related').map((r) => idOf(r.url));
  const attachments = bug.relations.filter((r) => r.rel === 'AttachedFile').map((r) => `- ${r.attributes?.name ?? 'file'}: ${r.url}`);

  const type: string = f['System.WorkItemType'] ?? 'Bug';
  const parts: string[] = [];
  parts.push(`# ${type} ${bugId}: ${f['System.Title']}\n`);
  if (type !== 'Bug') {
    parts.push(`> This is a **${type}**, not a bug: investigate how to implement it — where in the code, the approach, the changes — and report with verdict \`plan\`.\n`);
  }
  parts.push(
    [
      `- Link: ${ado.bugUrl(bugId)}`,
      `- State: ${f['System.State']}${f['System.Reason'] ? ` (${f['System.Reason']})` : ''}`,
      f['Custom.Application'] && `- Application: ${f['Custom.Application']}`,
      f['Microsoft.VSTS.Common.Severity'] && `- Severity: ${f['Microsoft.VSTS.Common.Severity']}`,
      f['Microsoft.VSTS.Common.Priority'] && `- Priority: ${f['Microsoft.VSTS.Common.Priority']}`,
      `- Raised by: ${toPerson(f['System.CreatedBy'])?.name ?? '?'} on ${String(f['System.CreatedDate']).slice(0, 10)}`,
      f['System.AssignedTo'] && `- Assigned to: ${toPerson(f['System.AssignedTo'])?.name}`,
      `- Iteration: ${f['System.IterationPath']}`,
      related.length ? `- Related work items: ${related.join(', ')}` : undefined,
    ]
      .filter(Boolean)
      .join('\n') + '\n',
  );
  if (type === 'Bug' || f['Microsoft.VSTS.TCM.ReproSteps']) parts.push(section('Repro steps', richText(f['Microsoft.VSTS.TCM.ReproSteps'])));
  if (f['System.Description'] || type !== 'Bug') parts.push(section('Description', richText(f['System.Description'])));
  if (f['Microsoft.VSTS.Common.AcceptanceCriteria']) parts.push(section('Acceptance criteria', richText(f['Microsoft.VSTS.Common.AcceptanceCriteria'])));
  if (f['Microsoft.VSTS.TCM.SystemInfo']) parts.push(section('System info', richText(f['Microsoft.VSTS.TCM.SystemInfo'])));
  if (attachments.length) parts.push(section('Attachments', attachments.join('\n')));

  const comments = await ado.commentThread(bugId);
  parts.push(
    section(
      `Comments (${comments.length})`,
      comments.map((c) => `**${c.by}** — ${c.at.slice(0, 16).replace('T', ' ')}\n\n${richText(c.html)}`).join('\n\n---\n\n'),
    ),
  );

  const links: Array<{ id: number; how: string }> = bug.relations.filter((r) => REL_NAMES[r.rel]).map((r) => ({ id: idOf(r.url), how: REL_NAMES[r.rel]! }));
  let featureId: number | undefined;

  let parentStoryId: number | undefined;
  if (parentId) {
    parentStoryId = idOf(parentId);
    const story = await ado.workItem(parentStoryId);
    const sf = story.fields;
    parts.push(`# Requirement — ${sf['System.WorkItemType']} ${parentStoryId}: ${sf['System.Title']}\n\n- Link: ${ado.bugUrl(parentStoryId)}\n- State: ${sf['System.State']}\n`);
    parts.push(section('Story description', richText(sf['System.Description'])));
    parts.push(section('Acceptance criteria', richText(sf['Microsoft.VSTS.Common.AcceptanceCriteria'])));
    const featureUrl = story.relations.find((r) => r.rel === 'System.LinkTypes.Hierarchy-Reverse')?.url;
    // A Story's parent is the Feature: its siblings are the other stories of that feature.
    // A Bug/Task's parent is the Story: siblings are its other children, and the Story's Feature goes one level up.
    if (sf['System.WorkItemType'] === 'Feature' || sf['System.WorkItemType'] === 'Epic') featureId = parentStoryId;
    for (const r of story.relations.filter((x) => x.rel === 'System.LinkTypes.Hierarchy-Forward')) links.push({ id: idOf(r.url), how: `also under ${sf['System.WorkItemType']} ${parentStoryId}` });
    for (const r of story.relations.filter((x) => REL_NAMES[x.rel])) links.push({ id: idOf(r.url), how: `${REL_NAMES[r.rel]} to ${sf['System.WorkItemType']} ${parentStoryId}` });
    if (featureUrl) {
      const feature = await ado.workItem(idOf(featureUrl));
      const parentIsFeature = featureId === parentStoryId;
      if (!parentIsFeature) featureId = feature.id;
      parts.push(`Parent ${feature.fields['System.WorkItemType']} ${feature.id}: ${feature.fields['System.Title']} (${ado.bugUrl(feature.id)})\n`);
      // A Task under a Story: the Feature's other stories too. (A Story's parent is already the Feature — don't climb to the Epic.)
      if (type !== 'Bug' && !parentIsFeature) for (const r of feature.relations.filter((x) => x.rel === 'System.LinkTypes.Hierarchy-Forward')) links.push({ id: idOf(r.url), how: `another item of ${feature.fields['System.WorkItemType']} ${feature.id}` });
    }
  } else {
    parts.push(`# Requirement\n\n_No parent is linked to this ${type.toLowerCase()}. ${type === 'Bug' ? 'Say so in the report; look for the requirement by title/area if needed.' : 'Its own description and acceptance criteria above are the requirement.'}_\n`);
  }

  const linked = await linkedWork(ado, bugId, links);
  if (linked) {
    parts.push(
      section(
        `Related work — may depend on or overlap this item${featureId ? ` (Feature ${featureId})` : ''}`,
        `> Items in one feature are often parts of one change. Check whether this item needs another done first, blocks one, or shares a change with one — say so in the report (\`related\`).\n\n${linked}`,
      ),
    );
  }

  parts.push(
    section(
      "Developer's notes (from the dashboard — use these, they come from the person you report to)",
      notes.map((n) => `- **${n.type === 'recommendation' ? 'Recommendation' : 'Comment'}** (${n.at.slice(0, 10)}): ${n.text}`).join('\n'),
    ),
  );

  return { bugId, title: f['System.Title'], application: f['Custom.Application'] || undefined, parentStoryId, markdown: parts.join('\n') };
}

/**
 * BRIEF.md for a task raised in a chat (WhatsApp / Teams): no work item, so
 * the brief is the conversation on the task and what the user asked to look into.
 */
export function buildChatBrief(o: {
  subjectId: number;
  task: { id: string; title: string; source: string; notes?: string; labels: string[]; link?: string };
  comments: string[];
  focus: string;
  notes: BugNote[];
}): BriefFacts {
  const { task } = o;
  const channel = { whatsapp: 'WhatsApp', teams: 'Microsoft Teams' }[task.source] ?? task.source;
  const parts = [
    `# Task #${task.id} (from ${channel}): ${task.title}\n`,
    `> Raised in a chat, not in Azure DevOps. Investigate what the person below asks to look into: find the cause in the code (verdict bug / works-as-designed / cannot-reproduce / needs-info) or, if it's a change, how to implement it (verdict \`plan\`).\n`,
    section('What to look into (from the developer)', o.focus),
    section('Conversation on the task', [task.notes ?? '', ...o.comments].filter(Boolean).join('\n\n---\n\n')),
    section(
      "Developer's notes",
      o.notes.map((n) => `- **${n.type === 'recommendation' ? 'Recommendation' : 'Comment'}** (${n.at.slice(0, 10)}): ${n.text}`).join('\n'),
    ),
  ];
  return { bugId: o.subjectId, title: task.title, markdown: parts.join('\n') };
}
