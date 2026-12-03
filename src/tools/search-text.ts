import * as z from 'zod/v4';
import { openOwnerView } from '../core/core.ts';
import { searchText, type SearchTextResult } from '../core/search-text.ts';
import { defineTool } from './tool.ts';

export const searchTextTool = defineTool({
  name: 'search_text',
  title: 'Search text',
  description:
    'Use to locate text or regex matches in UTF-8 files. Relative path scopes use the default cwd; results include paths and line numbers.',
  input: {
    query: z.string().min(1),
    path: z.string().default('.'),
    regex: z.boolean().default(false),
    case_sensitive: z.boolean().default(false),
    include_globs: z.array(z.string()).optional(),
    glob: z.string().optional(),
    exclude_globs: z.array(z.string()).optional(),
    context_lines: z.int().min(0).max(5).default(0),
    max_results: z.int().min(1).max(10000).default(1000),
    max_preview_bytes: z.int().min(80).max(4096).default(512),
  },
  readOnly: true,
  idempotent: true,
  async run(args, context) {
    return searchText(args, await openOwnerView(context.core, context.owner));
  },
  render: renderSearchText,
});

/** `path:line:column: text` per match, with context lines indented around it. */
export function renderSearchText(result: SearchTextResult): string {
  if (result.matches.length === 0 && !result.timed_out) {
    return 'No matches found.';
  }
  const lines: string[] = [];
  if (result.matches.length === 0) {
    lines.push('No matches in the files searched so far.');
  }
  for (const match of result.matches) {
    lines.push(...match.before.map((text) => `  ${text}`));
    lines.push(`${match.absolute_path}:${match.line}:${match.column}: ${match.preview}`);
    if (match.preview_truncated) {
      lines.push('  [Preview truncated; use read_file for the full line.]');
    }
    lines.push(...match.after.map((text) => `  ${text}`));
  }
  if (result.total_matches > result.matches.length) {
    lines.push(
      `… showing ${result.matches.length} of ${result.total_matches} matches; narrow the query/path or raise max_results.`,
    );
  }
  if (result.timed_out) {
    const extent =
      result.files_total === null
        ? 'it was still collecting the files to search, so none were searched'
        : `searched ${result.files_searched} of ${result.files_total} files`;
    lines.push(
      `… search stopped at the ${result.time_limit_seconds} s limit: ${extent}. Matches in the rest are missing; search a narrower path or glob, or find the right directory with list_dir first.`,
    );
  }
  return lines.join('\n');
}
