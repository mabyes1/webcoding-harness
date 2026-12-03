import { ToolFailure } from './errors.ts';

/**
 * The patch format:
 *
 *   *** Begin Patch
 *   *** Add File: path          every following line starts with `+`
 *   *** Delete File: path
 *   *** Update File: path
 *   *** Move to: new/path       optional, directly after Update File
 *   @@ -120,3 +120,3 @@         optional; starts a hunk and may hint at where it applies
 *    context line               a space: the line must be in the file and stays
 *   -removed line
 *   +added line
 *   *** End Patch
 */
export type PatchOperation =
  | { kind: 'add'; path: string; content: string }
  | { kind: 'delete'; path: string }
  | { kind: 'update'; path: string; moveTo: string | null; hunks: PatchHunk[] };

export interface PatchHunk {
  /** The hunk body as written, each line still carrying its ` `, `-` or `+` marker. */
  lines: string[];
  /** 1-based line the hunk claims to start at, from a unified `@@ -N,M +N,M @@` header. */
  oldStart: number | null;
}

const UNIFIED_HEADER = /^@@\s+-(\d+)(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@(?:\s.*)?$/;
const END_OF_FILE = '*** End of File';

const invalid = (message: string) => new ToolFailure('PATCH_FAILED', message, { category: 'validation' });

function splitLines(text: string): string[] {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export function parsePatch(patch: string): PatchOperation[] {
  const lines = splitLines(patch);
  if (lines.length === 0 || lines[0]!.trim() !== '*** Begin Patch' || lines.at(-1)!.trim() !== '*** End Patch') {
    throw invalid('Patch must use *** Begin Patch / *** End Patch envelope.');
  }
  const end = lines.length - 1;
  const operations: PatchOperation[] = [];
  let index = 1;
  /** A line that begins the next file section or closes the patch. `*** End of File` belongs to the current hunk. */
  const inBody = () => index < end && (!lines[index]!.startsWith('*** ') || lines[index] === END_OF_FILE);

  while (index < end) {
    const line = lines[index]!;
    if (line === '') {
      index += 1;
    } else if (line.startsWith('*** Add File: ')) {
      const path = line.slice('*** Add File: '.length).trim();
      index += 1;
      const content: string[] = [];
      while (index < end && !lines[index]!.startsWith('*** ')) {
        if (!lines[index]!.startsWith('+')) {
          throw invalid("Add file lines must start with '+'.");
        }
        content.push(lines[index]!.slice(1));
        index += 1;
      }
      operations.push({ kind: 'add', path, content: `${content.join('\n')}\n` });
    } else if (line.startsWith('*** Delete File: ')) {
      operations.push({ kind: 'delete', path: line.slice('*** Delete File: '.length).trim() });
      index += 1;
    } else if (line.startsWith('*** Update File: ')) {
      const path = line.slice('*** Update File: '.length).trim();
      index += 1;
      let moveTo: string | null = null;
      if (index < end && lines[index]!.startsWith('*** Move to: ')) {
        moveTo = lines[index]!.slice('*** Move to: '.length).trim();
        index += 1;
      }
      const hunks: PatchHunk[] = [];
      let current: PatchHunk = { lines: [], oldStart: null };
      while (inBody()) {
        const body = lines[index]!;
        if (body.startsWith('@@')) {
          if (current.lines.length > 0) hunks.push(current);
          const header = UNIFIED_HEADER.exec(body.trim());
          current = { lines: [], oldStart: header ? Number(header[1]) : null };
        } else if (body !== END_OF_FILE) {
          current.lines.push(body);
        }
        index += 1;
      }
      if (current.lines.length > 0) hunks.push(current);
      operations.push({ kind: 'update', path, moveTo, hunks });
    } else {
      throw invalid(`Unrecognized patch line: ${line}`);
    }
  }
  return operations;
}

interface ParsedHunk {
  old: string[];
  new: string[];
  oldStart: number | null;
}

function parseHunk(hunk: PatchHunk): ParsedHunk {
  const body = [...hunk.lines];
  // Blank lines left between file sections are separators, not context.
  while (body.length > 0 && body.at(-1) === '') body.pop();
  const parsed: ParsedHunk = { old: [], new: [], oldStart: hunk.oldStart };
  for (const raw of body) {
    // A completely empty line is an empty context line whose leading space was trimmed away.
    const marker = raw === '' ? ' ' : raw[0];
    const value = raw.slice(1);
    if (marker === ' ') {
      parsed.old.push(value);
      parsed.new.push(value);
    } else if (marker === '-') {
      parsed.old.push(value);
    } else if (marker === '+') {
      parsed.new.push(value);
    } else {
      throw invalid("Update lines must start with space, '-' or '+'.");
    }
  }
  return parsed;
}

/**
 * Apply hunks to a file's text and return the new text.
 *
 * Each hunk is located by its exact old lines, not by line number, so a patch
 * still applies after unrelated lines moved. When the old lines occur more
 * than once, the `@@ -N` hint picks the nearest occurrence; without a decisive
 * hint the patch is refused rather than guessed. The file's line endings, byte
 * order mark and final newline are kept as they were.
 */
export function applyUpdateHunks(content: string, hunks: readonly PatchHunk[], path = '<patch>'): string {
  if (hunks.length === 0) {
    return content;
  }
  const bom = content.startsWith('﻿') ? '﻿' : '';
  const text = content.slice(bom.length);
  const lineEnding = detectLineEnding(text);
  const normalized = text.replace(/\r\n|\r/g, '\n');
  const hadTrailingNewline = normalized.endsWith('\n');
  const lines = normalized === '' ? [] : normalized.split('\n');
  if (hadTrailingNewline) lines.pop();

  const placed: { hunk: number; start: number; end: number; lines: string[] }[] = [];
  for (const [index, raw] of hunks.entries()) {
    const hunk = parseHunk(raw);
    let matches = hunk.old.length === 0 ? [0] : findAll(lines, hunk.old);
    if (matches.length === 0) {
      const mismatch = describeMismatch(lines, hunk.old, hunk.oldStart);
      const where = hunk.oldStart !== null ? ` (@@ -${hunk.oldStart})` : '';
      throw new ToolFailure('PATCH_CONTEXT_NOT_FOUND', `Patch context did not match in ${path}.`, {
        category: 'validation',
        retryable: true,
        details: {
          path,
          hunk_index: index,
          match_count: 0,
          retry_hint: 'Read the current file and regenerate this hunk with current context.',
          diagnosis: [
            `Hunk ${index + 1} of ${hunks.length}${where} is the one that failed; no file was changed, so send the whole patch again with this hunk fixed.`,
            ...mismatch.text,
          ].join('\n'),
          closest_line: mismatch.closestLine,
          first_difference_line: mismatch.differenceLine,
        },
      });
    }
    if (matches.length > 1 && hunk.oldStart !== null) {
      const hinted = Math.max(0, hunk.oldStart - 1);
      const nearest = Math.min(...matches.map((match) => Math.abs(match - hinted)));
      const closest = matches.filter((match) => Math.abs(match - hinted) === nearest);
      if (closest.length === 1) matches = closest;
    }
    if (matches.length > 1) {
      const candidates = matches.slice(0, 50).map((match) => match + 1);
      throw new ToolFailure(
        'PATCH_CONTEXT_AMBIGUOUS',
        `Patch context matched ${matches.length} locations in ${path} at lines [${candidates.join(', ')}]; add a location hint or more context.`,
        {
          category: 'validation',
          retryable: true,
          details: {
            path,
            hunk_index: index,
            match_count: matches.length,
            candidate_lines: candidates,
            candidate_lines_truncated: matches.length > candidates.length,
            location_hint_line: hunk.oldStart,
            retry_hint:
              hunk.oldStart !== null
                ? 'Adjust the unified hunk line hint or include additional unchanged context lines.'
                : 'Use a standard unified hunk header such as @@ -120,3 +120,3 @@ or include additional unchanged context lines.',
          },
        },
      );
    }
    const start = matches[0]!;
    placed.push({ hunk: index, start, end: start + hunk.old.length, lines: hunk.new });
  }

  placed.sort((left, right) => left.start - right.start);
  for (let index = 1; index < placed.length; index += 1) {
    const previous = placed[index - 1]!;
    const current = placed[index]!;
    if (previous.end > current.start) {
      throw new ToolFailure('PATCH_HUNKS_OVERLAP', `Patch hunks ${previous.hunk} and ${current.hunk} overlap in ${path}.`, {
        category: 'validation',
        details: {
          path,
          hunk_indexes: [previous.hunk, current.hunk],
          retry_hint: 'Merge the overlapping hunks into one hunk.',
        },
      });
    }
  }

  const updated: string[] = [];
  let cursor = 0;
  for (const item of placed) {
    for (let line = cursor; line < item.start; line += 1) updated.push(lines[line]!);
    updated.push(...item.lines);
    cursor = item.end;
  }
  for (let line = cursor; line < lines.length; line += 1) updated.push(lines[line]!);

  let result = updated.join('\n');
  if (hadTrailingNewline || (text === '' && updated.length > 0)) {
    result += '\n';
  }
  return bom + (lineEnding === '\r\n' ? result.replace(/\n/g, '\r\n') : result);
}

const SHOWN_LINES = 30;
const SHOWN_CHARS = 200;

/**
 * For a hunk whose old lines are not in the file: the place where the file
 * comes closest, the first line that differs there, and the file's current
 * lines at that place. A bare "did not match" leaves the model guessing; it
 * tends to reread the file and send the same wrong hunk again.
 */
export function describeMismatch(
  lines: readonly string[],
  old: readonly string[],
  hint: number | null,
): { text: string[]; closestLine: number | null; differenceLine: number | null } {
  const start = closestPlace(lines, old, hint);
  if (start === null) {
    return {
      text: ['None of its lines are in the file, even ignoring indentation; check that the path is the file you meant.'],
      closestLine: null,
      differenceLine: null,
    };
  }
  let agree = 0;
  let first = -1;
  for (const [offset, expected] of old.entries()) {
    if (lines[start + offset] === expected) agree += 1;
    else if (first < 0) first = offset;
  }
  // findAll found no exact run here, so some line differs (or the file ends first).
  const actual = lines[start + first];
  const whitespaceOnly = actual !== undefined && actual.trim() === old[first]!.trim();
  const end = Math.min(lines.length, start + old.length, start + SHOWN_LINES);
  const width = String(end).length;
  const text = [
    `Closest place: line ${start + 1}, where ${agree} of the hunk's ${old.length} old lines agree. First difference at line ${start + first + 1}:`,
    `  patch expects: ${quote(old[first]!)}`,
    `  file has:      ${actual === undefined ? '(end of file)' : quote(actual)}${whitespaceOnly ? '  <- only whitespace differs' : ''}`,
    `Current lines ${start + 1}-${end}:`,
    ...lines.slice(start, end).map((line, offset) => `  ${String(start + offset + 1).padStart(width)} | ${clip(line)}`),
  ];
  return { text, closestLine: start + 1, differenceLine: start + first + 1 };
}

/**
 * The 0-based line where the hunk lines up with the most file lines, comparing
 * without leading and trailing whitespace so a wrong indentation still finds
 * its place. Ties go to the `@@ -N` hint, then to the earlier line.
 */
function closestPlace(lines: readonly string[], old: readonly string[], hint: number | null): number | null {
  const wanted = new Set(old.map((line) => line.trim()).filter((key) => key !== ''));
  const positions = new Map<string, number[]>();
  for (const [index, line] of lines.entries()) {
    const key = line.trim();
    if (!wanted.has(key)) continue;
    const list = positions.get(key);
    if (list) list.push(index);
    else positions.set(key, [index]);
  }
  const votes = new Map<number, number>();
  for (const [offset, line] of old.entries()) {
    for (const index of positions.get(line.trim()) ?? []) {
      const start = index - offset;
      if (start >= 0) votes.set(start, (votes.get(start) ?? 0) + 1);
    }
  }
  const target = hint === null ? null : hint - 1;
  const distance = (start: number) => (target === null ? 0 : Math.abs(start - target));
  let best: number | null = null;
  let bestVotes = 0;
  for (const [start, count] of votes) {
    const better =
      best === null ||
      count > bestVotes ||
      (count === bestVotes && (distance(start) < distance(best) || (distance(start) === distance(best) && start < best)));
    if (better) {
      best = start;
      bestVotes = count;
    }
  }
  return best;
}

function clip(line: string): string {
  return line.length > SHOWN_CHARS ? `${line.slice(0, SHOWN_CHARS)}…` : line;
}

/** JSON quoting shows tabs and trailing spaces, which are often the whole difference. */
function quote(line: string): string {
  return JSON.stringify(clip(line));
}

/** CRLF when the first line break in the text is one; otherwise LF. */
function detectLineEnding(text: string): '\n' | '\r\n' {
  const crlf = text.indexOf('\r\n');
  const lf = text.indexOf('\n');
  return lf >= 0 && crlf >= 0 && crlf <= lf ? '\r\n' : '\n';
}

/** Every index where `needle` occurs in `lines` as a run of consecutive lines (Knuth-Morris-Pratt, linear time). */
function findAll(lines: readonly string[], needle: readonly string[]): number[] {
  if (needle.length > lines.length) return [];
  const prefix = new Array<number>(needle.length).fill(0);
  let matched = 0;
  for (let index = 1; index < needle.length; index += 1) {
    while (matched > 0 && needle[index] !== needle[matched]) matched = prefix[matched - 1]!;
    if (needle[index] === needle[matched]) matched += 1;
    prefix[index] = matched;
  }
  const positions: number[] = [];
  matched = 0;
  for (const [index, line] of lines.entries()) {
    while (matched > 0 && line !== needle[matched]) matched = prefix[matched - 1]!;
    if (line === needle[matched]) matched += 1;
    if (matched === needle.length) {
      positions.push(index - needle.length + 1);
      matched = prefix[matched - 1]!;
    }
  }
  return positions;
}
