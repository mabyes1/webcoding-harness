import * as z from 'zod/v4';
import { openOwnerView } from '../core/core.ts';
import { listFiles, type ListFilesResult } from '../core/list-files.ts';
import { defineTool } from './tool.ts';

export const listFilesTool = defineTool({
  name: 'list_files',
  title: 'List files',
  description:
    'Use to find files by path or glob. Relative paths use the default cwd; use search_text for file contents.',
  input: {
    path: z.string().default('.'),
    patterns: z.array(z.string()).optional(),
    glob: z.string().optional(),
    exclude_patterns: z.array(z.string()).optional(),
    include_hidden: z.boolean().default(false),
    include_ignored: z.boolean().default(false),
    max_results: z.int().min(1).max(50000).default(5000),
    sort: z.enum(['path', 'modified']).default('path'),
  },
  readOnly: true,
  idempotent: true,
  async run(args, context) {
    return listFiles(args, await openOwnerView(context.core, context.owner));
  },
  render: renderListFiles,
});

/** One absolute path per line, so the model can pass any of them straight back to another tool. */
export function renderListFiles(result: ListFilesResult): string {
  if (result.files.length === 0) {
    return 'No entries found.';
  }
  const lines = result.files.map((file) => `${file.absolute_path} [${file.type}]`);
  if (result.truncated) {
    lines.push('… results truncated; narrow the path/patterns or raise the entry limit.');
  }
  return lines.join('\n');
}
