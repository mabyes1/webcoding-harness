import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { ToolFailure } from './errors.ts';
import { DEFAULT_MAX_LINES, truncateTextHead, utf8Bytes } from './text.ts';
import type { ResolvedPath } from './workspace.ts';

export const READ_FILE_DEFAULT_MAX_BYTES = 131_072;
export const READ_FILE_MAX_BYTES = 1_048_576;

export interface ReadFileArgs {
  path: string;
  start_line?: number;
  /** Inclusive. A boundary of the range the caller wants. */
  end_line?: number;
  /** A page size: how many lines to return starting at `start_line`. */
  max_lines?: number;
  max_bytes?: number;
}

export interface ReadFileResult {
  path: string;
  content: string;
  encoding: 'utf-8';
  max_bytes: number;
  start_line: number;
  end_line: number;
  total_lines: number;
  total_bytes: number;
  bytes_read: number;
  truncated: boolean;
  truncated_by: 'lines' | 'bytes' | null;
  first_line_exceeds_limit: boolean;
  last_line_partial: boolean;
  has_more: boolean;
  eof: boolean;
  output_lines: number;
  output_bytes: number;
  next_start_line: number | null;
  warnings: string[];
  recovery_hint?: string;
  /** The exact call that continues where this one stopped. */
  next_action?: { tool: 'read_file'; arguments: Record<string, unknown> };
}

/**
 * Read a line range of a UTF-8 text file.
 *
 * The whole file is streamed so `total_lines` is exact and invalid UTF-8 is
 * reported wherever it sits, but only the selected lines are kept in memory.
 */
export async function readFile(
  args: ReadFileArgs,
  resolveExisting: (rawPath: string) => Promise<ResolvedPath>,
): Promise<ReadFileResult> {
  const resolved = await resolveExisting(args.path);
  const info = await stat(resolved.path);
  if (info.isDirectory()) {
    throw new ToolFailure('IS_DIRECTORY', 'Path is a directory.', {
      category: 'validation',
      details: { retry_hint: 'Use list_files with this path to find a file, then call read_file.' },
    });
  }
  const maxBytes = args.max_bytes ?? READ_FILE_DEFAULT_MAX_BYTES;
  const startLine = args.start_line ?? 1;
  // With both given, the tighter of the range boundary and the page wins.
  const pageEnd = args.max_lines === undefined ? undefined : startLine + args.max_lines - 1;
  const requestedEnd =
    args.end_line !== undefined && pageEnd !== undefined ? Math.min(args.end_line, pageEnd) : (args.end_line ?? pageEnd);

  if (await startsWithBinary(resolved.path)) {
    throw new ToolFailure('BINARY_FILE', 'Binary file read blocked for text tool.', {
      category: 'validation',
      details: {
        retry_hint: 'For an image, use view_image; otherwise use a format-specific reader through exec_command.',
      },
    });
  }
  if (startLine < 1) {
    throw new ToolFailure('INVALID_ARGUMENT', 'start_line must be >= 1.', { category: 'validation' });
  }
  if (requestedEnd !== undefined && requestedEnd < startLine) {
    throw new ToolFailure('INVALID_ARGUMENT', 'end_line must be >= start_line.', {
      category: 'validation',
      details: { retry_hint: 'Use an inclusive line range, or omit end_line and set max_lines for paging.' },
    });
  }

  const selectedLines: string[] = [];
  let selectedBytes = 0;
  let totalLines = 0;
  let selectionFull = false;
  try {
    for await (const line of physicalLines(resolved.path)) {
      totalLines += 1;
      if (totalLines < startLine || selectionFull) continue;
      if (requestedEnd !== undefined && totalLines > requestedEnd) continue;
      selectedLines.push(line);
      selectedBytes += utf8Bytes(line);
      // One line past either budget is enough to know the selection was cut.
      if (selectedLines.length > DEFAULT_MAX_LINES || selectedBytes > maxBytes) {
        selectionFull = true;
      }
    }
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new ToolFailure('UNSUPPORTED_ENCODING', 'File is not valid utf-8.', {
      category: 'validation',
      details: {
        retry_hint:
          "Use exec_command with a reader for the file's actual encoding; read_file supports UTF-8 only.",
      },
    });
  }

  const truncation = truncateTextHead(selectedLines.join(''), { maxLines: DEFAULT_MAX_LINES, maxBytes });
  const content = truncation.content;
  const truncated = truncation.truncated || selectionFull;
  const outputLines = countPhysicalLines(content);
  const endLine = Math.min(totalLines, outputLines > 0 ? startLine + outputLines - 1 : startLine - 1);
  const partialLine = truncation.firstLineExceedsLimit;
  const hasMore = partialLine || endLine < totalLines;
  const rangeEnd = Math.min(args.end_line ?? totalLines, totalLines);

  let nextStartLine: number | null = partialLine ? startLine : endLine < rangeEnd ? endLine + 1 : null;
  let nextMaxBytes = maxBytes;
  let recoveryHint: string | undefined;
  if (partialLine) {
    // The same line again with a bigger budget; skipping ahead would silently lose its tail.
    nextMaxBytes = Math.min(READ_FILE_MAX_BYTES, Math.max(maxBytes * 2, utf8Bytes(selectedLines[0] ?? '')));
    if (nextMaxBytes <= maxBytes) {
      nextStartLine = null;
      recoveryHint =
        'This line exceeds the 1 MiB read_file limit. Use exec_command with a format-specific or chunked reader; do not skip to the next line.';
    }
  }

  const warnings: string[] = [];
  if (truncated) warnings.push('content truncated');
  if (partialLine) warnings.push('first selected line exceeds max_bytes');
  if (totalLines === 0) warnings.push('file is empty');
  else if (startLine > totalLines) warnings.push('start_line is beyond end of file');

  const result: ReadFileResult = {
    path: resolved.display,
    content,
    encoding: 'utf-8',
    max_bytes: maxBytes,
    start_line: startLine,
    end_line: endLine,
    total_lines: totalLines,
    total_bytes: info.size,
    bytes_read: utf8Bytes(content),
    truncated,
    truncated_by: truncation.truncatedBy ?? (selectionFull ? 'bytes' : null),
    first_line_exceeds_limit: partialLine,
    last_line_partial: partialLine,
    has_more: hasMore,
    eof: !hasMore,
    output_lines: outputLines,
    output_bytes: truncation.outputBytes,
    next_start_line: nextStartLine,
    warnings,
  };
  if (recoveryHint) {
    result.recovery_hint = recoveryHint;
  }
  if (nextStartLine !== null) {
    result.next_action = {
      tool: 'read_file',
      arguments: {
        path: args.path,
        start_line: nextStartLine,
        max_bytes: nextMaxBytes,
        ...(args.end_line === undefined ? {} : { end_line: args.end_line }),
        ...(args.max_lines === undefined ? {} : { max_lines: args.max_lines }),
      },
    };
  }
  return result;
}

async function startsWithBinary(file: string): Promise<boolean> {
  const handle = await open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096), 0, 4096, 0);
    return buffer.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
}

/** Lines as they are in the file, each with its own terminator (`\n`, `\r\n` or a lone `\r`) still attached. */
async function* physicalLines(file: string): AsyncGenerator<string> {
  // `fatal` turns invalid UTF-8 into a TypeError; `ignoreBOM` keeps a byte order mark as part of the text.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let pending = '';
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
    pending += decoder.decode(chunk, { stream: true });
    let start = 0;
    for (;;) {
      const terminator = nextTerminator(pending, start);
      if (terminator === -1) break;
      let end = terminator + 1;
      if (pending[terminator] === '\r') {
        // A `\r` at the very end of a chunk may be the first half of `\r\n`; wait for more input.
        if (end === pending.length) break;
        if (pending[end] === '\n') end += 1;
      }
      yield pending.slice(start, end);
      start = end;
    }
    pending = pending.slice(start);
  }
  pending += decoder.decode();
  if (pending !== '') {
    yield pending;
  }
}

function nextTerminator(text: string, from: number): number {
  for (let index = from; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 10 || code === 13) return index;
  }
  return -1;
}

function countPhysicalLines(text: string): number {
  if (text === '') return 0;
  const pieces = text.split(/\r\n|\r|\n/).length;
  return text.endsWith('\r') || text.endsWith('\n') ? pieces - 1 : pieces;
}
