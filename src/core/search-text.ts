import { readFile, stat } from 'node:fs/promises';
import { ToolFailure } from './errors.ts';
import { matchesAnyGlob } from './glob.ts';
import type { FileScope } from './list-files.ts';
import { truncateTextHead } from './text.ts';
import { walkFiles } from './walk.ts';

const MAX_LINE_CHARS = 500;
/** Larger files are skipped rather than loaded into memory. */
const MAX_FILE_BYTES = 32 * 1_048_576;
/**
 * A search stops after this long and returns what it found. Searching from the
 * root of a large workspace can otherwise take minutes, and the caller is a
 * model waiting on one tool call.
 */
export const SEARCH_TIME_LIMIT_MS = 10_000;

export interface SearchOptions {
  timeLimitMs?: number;
}

export interface SearchTextArgs {
  query: string;
  path?: string;
  /** Treat `query` as a regular expression instead of literal text. */
  regex?: boolean;
  case_sensitive?: boolean;
  include_globs?: string[];
  glob?: string;
  exclude_globs?: string[];
  /** Lines of context to return before and after each match. */
  context_lines?: number;
  max_results?: number;
  max_preview_bytes?: number;
}

export interface SearchMatch {
  /** Relative to the workspace root. */
  path: string;
  /** 1-based, counted the same way as `read_file`. */
  line: number;
  column: number;
  preview: string;
  before: string[];
  after: string[];
  preview_truncated?: true;
  preview_truncated_by?: 'chars' | 'bytes' | 'lines';
  absolute_path: string;
}

export interface SearchTextResult {
  query: string;
  matches: SearchMatch[];
  /** Every match found, including those beyond `max_results`. */
  total_matches: number;
  truncated: boolean;
  warnings: string[];
  /** Present only when the time limit stopped the search before every file was read. */
  timed_out?: true;
  time_limit_seconds?: number;
  files_searched?: number;
  /** Null when the limit was reached while files were still being collected. */
  files_total?: number | null;
}

export async function searchText(
  args: SearchTextArgs,
  scope: FileScope,
  options: SearchOptions = {},
): Promise<SearchTextResult> {
  const timeLimitMs = options.timeLimitMs ?? SEARCH_TIME_LIMIT_MS;
  const deadline = performance.now() + timeLimitMs;
  const outOfTime = () => performance.now() >= deadline;
  if (!args.query) {
    throw new ToolFailure('INVALID_ARGUMENT', 'query is required.', { category: 'validation' });
  }
  const resolved = await scope.resolveExisting(args.path ?? '.');
  const caseSensitive = args.case_sensitive ?? false;
  const includeGlobs = [...(args.include_globs ?? []), ...(args.glob ? [args.glob] : [])];
  const excludeGlobs = args.exclude_globs ?? [];
  const contextLines = args.context_lines ?? 0;
  const maxResults = args.max_results ?? 1000;
  const maxPreviewBytes = args.max_preview_bytes ?? 512;
  const find = args.regex ? regexFinder(args.query, caseSensitive) : literalFinder(args.query, caseSensitive);

  // Hidden and git-ignored files are never searched; name a hidden directory in `path` to search inside it.
  const candidates: { path: string; display: string }[] = [];
  let collected = true;
  for await (const file of walkFiles(scope.workspace, resolved.path, { includeHidden: false, includeIgnored: false })) {
    if (outOfTime()) {
      collected = false;
      break;
    }
    if (includeGlobs.length > 0 && !matchesAnyGlob(file.display, includeGlobs)) continue;
    if (matchesAnyGlob(file.display, excludeGlobs)) continue;
    candidates.push(file);
  }
  // Path order, so the same search always returns the same matches when the limit cuts it short.
  candidates.sort((left, right) => (left.display < right.display ? -1 : 1));

  const matches: SearchMatch[] = [];
  const warnings: string[] = [];
  let total = 0;
  let skippedLarge = 0;
  let searched = 0;
  for (const file of candidates) {
    if (outOfTime()) break;
    searched += 1;
    const info = await stat(file.path).catch(() => null);
    if (info === null) continue;
    if (info.size > MAX_FILE_BYTES) {
      skippedLarge += 1;
      continue;
    }
    const lines = await readTextLines(file.path);
    if (lines === null) continue;
    for (const [index, line] of lines.entries()) {
      const at = find(line);
      if (at < 0) continue;
      total += 1;
      if (matches.length >= maxResults) continue;
      const [preview, cutByChars] = clipLine(line);
      const fitted = truncateTextHead(preview, { maxLines: 1, maxBytes: maxPreviewBytes });
      const match: SearchMatch = {
        path: file.display,
        line: index + 1,
        column: at + 1,
        preview: fitted.content,
        before: lines.slice(Math.max(0, index - contextLines), index).map((text) => clipLine(text)[0]),
        after: lines.slice(index + 1, index + 1 + contextLines).map((text) => clipLine(text)[0]),
        absolute_path: file.path,
      };
      if (cutByChars || fitted.truncated) {
        match.preview_truncated = true;
        match.preview_truncated_by = cutByChars ? 'chars' : (fitted.truncatedBy ?? 'bytes');
      }
      matches.push(match);
    }
  }
  if (total > matches.length) warnings.push('result limit reached');
  if (skippedLarge > 0) warnings.push(`skipped ${skippedLarge} file(s) larger than 32 MiB`);
  const result: SearchTextResult = {
    query: args.query,
    matches,
    total_matches: total,
    truncated: total > matches.length,
    warnings,
  };
  if (!collected || searched < candidates.length) {
    const seconds = Math.round(timeLimitMs / 100) / 10;
    warnings.push(`time limit of ${seconds} s reached; not every file was searched`);
    Object.assign(result, {
      truncated: true,
      timed_out: true,
      time_limit_seconds: seconds,
      files_searched: searched,
      files_total: collected ? candidates.length : null,
    });
  }
  return result;
}

type Finder = (line: string) => number;

function literalFinder(query: string, caseSensitive: boolean): Finder {
  if (caseSensitive) return (line) => line.indexOf(query);
  const needle = query.toLowerCase();
  return (line) => line.toLowerCase().indexOf(needle);
}

/**
 * Compile a regular expression written by a model. Models often use Python or
 * ripgrep spellings, so the common ones are accepted: a leading `(?i)`, `(?m)`
 * or `(?s)`, and Python's `(?P<name>...)` and `(?P=name)`.
 */
function regexFinder(query: string, caseSensitive: boolean): Finder {
  let source = query;
  let flags = caseSensitive ? '' : 'i';
  const inline = /^\(\?([ims]+)\)/.exec(source);
  if (inline) {
    source = source.slice(inline[0].length);
    for (const flag of inline[1]!) {
      if (!flags.includes(flag)) flags += flag;
    }
  }
  source = source.replace(/\(\?P<([A-Za-z_]\w*)>/g, '(?<$1>').replace(/\(\?P=([A-Za-z_]\w*)\)/g, '\\k<$1>');
  let compiled: RegExp;
  try {
    compiled = new RegExp(source, flags);
  } catch (error) {
    throw new ToolFailure('INVALID_ARGUMENT', `Invalid regex: ${(error as Error).message}`, {
      category: 'validation',
    });
  }
  return (line) => compiled.exec(line)?.index ?? -1;
}

/** The file's lines without their terminators, or null when it is binary or not valid UTF-8. */
async function readTextLines(file: string): Promise<string[] | null> {
  let data: Buffer;
  try {
    data = await readFile(file);
  } catch {
    return null;
  }
  if (data.subarray(0, 4096).includes(0)) return null;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return null;
  }
  const lines = text.split(/\r\n|\r|\n/);
  // A trailing newline ends the last line; it does not start an empty one.
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** Shorten a very long line (minified code, data) so one match cannot flood the result. */
function clipLine(line: string): [string, boolean] {
  if (line.length <= MAX_LINE_CHARS) return [line, false];
  const suffix = ' ... [truncated]';
  // Spread into code points so the cut never splits a surrogate pair.
  const characters = [...line];
  if (characters.length <= MAX_LINE_CHARS) return [line, false];
  return [characters.slice(0, MAX_LINE_CHARS - suffix.length).join('') + suffix, true];
}
