import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The agents' predefined prompts, editable from the dashboard. The defaults are
 * the files in this repo's `prompts/`; an edit is saved as an override in the
 * state folder (`<state>/prompts/<name>.md`), so the repo stays clean and
 * "Reset" just deletes the override. Read on every use: an edit applies to the
 * next run without a restart (an open Claude Code session keeps the prompt it
 * started with).
 */

export const PROMPTS = {
  investigator: { agent: 'investigator', title: 'Investigator', about: 'System prompt of every investigation session.' },
  developer: { agent: 'developer', title: 'Developer', about: 'System prompt of every developer session.' },
  'whatsapp-triage': { agent: 'messenger', title: 'WhatsApp — is it for me?', about: 'Decides whether a group message needs you. {{me}} becomes "They may be called: …" from your keywords.' },
  'whatsapp-draft': { agent: 'messenger', title: 'WhatsApp — 1:1 draft', about: 'Writes the draft reply for a 1:1 chat. {{me}} as above.' },
  'teams-reply': { agent: 'messenger', title: 'Teams — reply / draft', about: 'Reads a new Teams message and writes the reply or draft.' },
} as const;

export type PromptName = keyof typeof PROMPTS;
export const isPromptName = (n: string): n is PromptName => Object.hasOwn(PROMPTS, n);

const DEFAULTS = new URL('../prompts/', import.meta.url).pathname;
const MAX = 40_000;

export class Prompts {
  constructor(private readonly dir: string) {}

  private override = (name: PromptName) => join(this.dir, `${name}.md`);
  defaultFile = (name: PromptName) => join(DEFAULTS, `${name}.md`);

  /** The file to hand to `--append-system-prompt-file`: the edit if there is one. */
  file(name: PromptName): string {
    const o = this.override(name);
    return existsSync(o) ? o : this.defaultFile(name);
  }

  text(name: PromptName): string {
    return readFileSync(this.file(name), 'utf8');
  }

  edited = (name: PromptName): boolean => existsSync(this.override(name));

  set(name: PromptName, text: string): void {
    const t = text.replace(/\r\n/g, '\n').trim();
    if (!t) throw new Error('a prompt cannot be empty — use Reset to go back to the default');
    if (t.length > MAX) throw new Error(`prompt too long (max ${MAX} characters)`);
    // Saving the default text unchanged is the same as no edit.
    if (t === readFileSync(this.defaultFile(name), 'utf8').trim()) return this.reset(name);
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.override(name), `${t}\n`);
  }

  reset(name: PromptName): void {
    rmSync(this.override(name), { force: true });
  }

  /** For the dashboard: every prompt with its text and whether it was edited. */
  list(agent?: string) {
    return (Object.keys(PROMPTS) as PromptName[])
      .filter((n) => !agent || PROMPTS[n].agent === agent)
      .map((n) => ({ name: n, ...PROMPTS[n], text: this.text(n), edited: this.edited(n) }));
  }
}

/** Fills `{{me}}` in the WhatsApp prompts. */
export const withMe = (text: string, names: string[]) => text.replaceAll('{{me}}', names.length ? ` They may be called: ${names.join(', ')}.` : '');
