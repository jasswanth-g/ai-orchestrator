import type { MemoryBank } from './bank.ts';
import { section, splitEntries } from './page.ts';

/** One thing the bank knows, in the shape the reply agents search (see noteSearch). */
export interface BankNote {
  title: string;
  notes?: string;
  labels: string[];
}

/**
 * What the reply agents may draw on: each topic's current state, key facts and
 * decisions. The log and open points stay out: they are history and to-dos,
 * not things to tell someone.
 */
export function bankNotes(bank: MemoryBank): BankNote[] {
  const out: BankNote[] = [];
  for (const { slug, page } of bank.all()) {
    const labels = [slug, ...page.tags];
    const state = section(page, 'state');
    if (state) out.push({ title: `${page.title}: where it stands (updated ${page.updated})`, notes: state, labels });
    for (const key of ['facts', 'decisions'] as const) {
      for (const entry of splitEntries(section(page, key)).entries) {
        const [first = '', ...rest] = entry.replace(/^[-*] /, '').split('\n');
        out.push({ title: first, notes: rest.map((l) => l.trim()).join('\n') || undefined, labels });
      }
    }
  }
  return out;
}
