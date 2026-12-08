import { isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';

/** `~/x` → home, relative → filesRoot (or cwd when unset), absolute as is. */
export const resolvePath = (p: string, filesRoot?: string) => {
  const expanded = p.startsWith('~/') ? `${homedir()}${p.slice(1)}` : p;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(filesRoot ?? process.cwd(), expanded);
};
