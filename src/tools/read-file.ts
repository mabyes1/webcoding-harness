import * as z from 'zod/v4';
import { openOwnerView } from '../core/core.ts';
import {
  readFile,
  READ_FILE_DEFAULT_MAX_BYTES,
  READ_FILE_MAX_BYTES,
  type ReadFileResult,
} from '../core/read-file.ts';
import { defineTool, renderToolCall } from './tool.ts';

export const readFileTool = defineTool({
  name: 'read_file',
  title: 'Read file',
  description:
    'Use for a known UTF-8 file or line range. Relative paths use the default cwd; locate unknown files with list_files/search_text first.',
  input: {
    path: z.string().min(1),
    start_line: z.int().min(1).default(1),
    end_line: z.int().min(1).optional(),
    max_lines: z.int().min(1).optional(),
    max_bytes: z.int().min(1).max(READ_FILE_MAX_BYTES).default(READ_FILE_DEFAULT_MAX_BYTES),
    encoding: z.enum(['utf-8']).default('utf-8'),
  },
  readOnly: true,
  idempotent: true,
  async run(args, context) {
    const view = await openOwnerView(context.core, context.owner);
    return readFile(args, view.resolveExisting);
  },
  render: renderReadFile,
});

/**
 * A complete read is returned as the bare file content. Anything less gets a
 * one-line header saying which lines these are and the exact call that fetches
 * the rest, so the model never mistakes a page for the whole file.
 */
export function renderReadFile(result: ReadFileResult): string {
  if (result.total_lines === 0) {
    return `[Empty file: ${result.path}]`;
  }
  if (result.start_line > result.total_lines) {
    return `[No content: start_line ${result.start_line} is beyond end of file (${result.total_lines} lines).]`;
  }
  if (!result.truncated && !result.has_more) {
    return result.content;
  }
  const shown = result.last_line_partial
    ? `Partial line ${result.start_line} of ${result.total_lines}`
    : `Showing lines ${result.start_line}-${result.end_line} of ${result.total_lines}`;
  let hint: string;
  if (result.next_action) {
    const verb = result.last_line_partial ? 'retry the same partial line with' : 'continue with';
    hint = `; ${verb} ${renderToolCall(result.next_action.tool, result.next_action.arguments)}`;
  } else if (result.recovery_hint) {
    hint = `; ${result.recovery_hint}`;
  } else if (!result.truncated) {
    hint = '; requested range complete; more lines exist after this range';
  } else {
    hint = '; content truncated; raise max_bytes or request a narrower range';
  }
  return `[${shown}${hint}]\n${result.content}`;
}
