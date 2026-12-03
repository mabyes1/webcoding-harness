import * as z from 'zod/v4';
import { openOwnerView } from '../core/core.ts';
import { listDir, type ListDirResult } from '../core/list-dir.ts';
import { defineTool } from './tool.ts';

export const listDirTool = defineTool({
  name: 'list_dir',
  title: 'List directory',
  description:
    'Use to inspect a directory. Relative paths use the default cwd; use list_files for recursive or glob-based discovery.',
  input: {
    path: z.string().default('.'),
    recursive: z.boolean().default(false),
    max_depth: z.int().min(1).max(20).default(1),
    max_entries: z.int().min(1).max(10000).default(1000),
    include_hidden: z.boolean().default(false),
    include_ignored: z.boolean().default(false),
    sort: z.enum(['name', 'type', 'modified']).default('name'),
  },
  readOnly: true,
  idempotent: true,
  async run(args, context) {
    return listDir(args, await openOwnerView(context.core, context.owner));
  },
  render: renderListDir,
});

/** One absolute path per line with its type, so the model can pass any of them straight back to another tool. */
export function renderListDir(result: ListDirResult): string {
  if (result.entries.length === 0) {
    return 'No entries found.';
  }
  const lines = result.entries.map((entry) => `${entry.absolute_path} [${entry.type}]`);
  if (result.truncated) {
    lines.push('… results truncated; narrow the path/patterns or raise the entry limit.');
  }
  return lines.join('\n');
}
