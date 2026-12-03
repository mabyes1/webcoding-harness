import { readFileSync } from 'node:fs';

/** The status page: one self-contained HTML file, read once. */
const PAGE = readFileSync(new URL('./page.html', import.meta.url), 'utf8');

export function consolePage(): string {
  return PAGE;
}
