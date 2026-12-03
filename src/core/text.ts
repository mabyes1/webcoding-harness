export const DEFAULT_MAX_LINES = 2000;

export interface TextTruncation {
  content: string;
  truncated: boolean;
  truncatedBy: 'lines' | 'bytes' | null;
  totalLines: number;
  totalBytes: number;
  outputLines: number;
  outputBytes: number;
  /** The first line alone is larger than the byte budget, so `content` is a prefix of it. */
  firstLineExceedsLimit: boolean;
}

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/**
 * Keep the start of `text` within a line budget and a byte budget. It cuts
 * between lines; only when the very first line is over the byte budget does it
 * cut inside a line, and never inside a UTF-8 character.
 */
export function truncateTextHead(
  text: string,
  limits: { maxLines?: number; maxBytes?: number } = {},
): TextTruncation {
  const maxLines = Math.max(1, limits.maxLines ?? DEFAULT_MAX_LINES);
  const maxBytes = Math.max(1, limits.maxBytes ?? 50 * 1024);
  const totalBytes = utf8Bytes(text);
  const lines = text.split('\n');
  const totalLines = lines.length;
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content: text,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      firstLineExceedsLimit: false,
    };
  }

  const firstLine = lines[0] ?? '';
  if (utf8Bytes(firstLine) > maxBytes) {
    const prefix = truncateToBytesFromStart(firstLine, maxBytes);
    return {
      content: prefix,
      truncated: true,
      truncatedBy: 'bytes',
      totalLines,
      totalBytes,
      outputLines: prefix ? 1 : 0,
      outputBytes: utf8Bytes(prefix),
      firstLineExceedsLimit: true,
    };
  }

  const output: string[] = [];
  let outputBytes = 0;
  let truncatedBy: 'lines' | 'bytes' = 'lines';
  for (const [index, line] of lines.entries()) {
    if (output.length >= maxLines) {
      truncatedBy = 'lines';
      break;
    }
    const lineBytes = utf8Bytes(line) + (index > 0 ? 1 : 0);
    if (outputBytes + lineBytes > maxBytes) {
      truncatedBy = 'bytes';
      break;
    }
    output.push(line);
    outputBytes += lineBytes;
  }
  const content = output.join('\n');
  return {
    content,
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: output.length,
    outputBytes: utf8Bytes(content),
    firstLineExceedsLimit: false,
  };
}

/**
 * Keep the end of `text` within a line budget and a byte budget. Command
 * output is cut this way, because the last lines are the ones that say how it
 * went. Only when the final line alone is over the byte budget is a line cut.
 */
export function truncateTextTail(
  text: string,
  limits: { maxLines?: number; maxBytes?: number } = {},
): TextTruncation & { lastLinePartial: boolean } {
  const maxLines = Math.max(1, limits.maxLines ?? DEFAULT_MAX_LINES);
  const maxBytes = Math.max(1, limits.maxBytes ?? 50 * 1024);
  const totalBytes = utf8Bytes(text);
  const lines = text.split('\n');
  const totalLines = lines.length;
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content: text,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      firstLineExceedsLimit: false,
      lastLinePartial: false,
    };
  }
  // A trailing newline leaves an empty last piece; it is not a line of output.
  const candidates = lines.at(-1) === '' ? lines.slice(0, -1) : lines;
  const output: string[] = [];
  let outputBytes = 0;
  let truncatedBy: 'lines' | 'bytes' = 'lines';
  let lastLinePartial = false;
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const line = candidates[index]!;
    if (output.length >= maxLines) {
      truncatedBy = 'lines';
      break;
    }
    const lineBytes = utf8Bytes(line) + (output.length > 0 ? 1 : 0);
    if (outputBytes + lineBytes > maxBytes) {
      truncatedBy = 'bytes';
      if (output.length === 0) {
        output.push(truncateToBytesFromEnd(line, maxBytes));
        lastLinePartial = true;
      }
      break;
    }
    output.push(line);
    outputBytes += lineBytes;
  }
  const content = output.reverse().join('\n');
  return {
    content,
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: output.length,
    outputBytes: utf8Bytes(content),
    firstLineExceedsLimit: false,
    lastLinePartial,
  };
}

/** The longest suffix of `text` that fits in `maxBytes` of UTF-8 without splitting a character. */
export function truncateToBytesFromEnd(text: string, maxBytes: number): string {
  const data = Buffer.from(text, 'utf8');
  if (data.length <= maxBytes) {
    return text;
  }
  let start = data.length - maxBytes;
  while (start < data.length && (data[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return data.subarray(start).toString('utf8');
}

/** The longest prefix of `text` that fits in `maxBytes` of UTF-8 without splitting a character. */
export function truncateToBytesFromStart(text: string, maxBytes: number): string {
  const data = Buffer.from(text, 'utf8');
  if (data.length <= maxBytes) {
    return text;
  }
  let end = Math.max(0, Math.min(maxBytes, data.length));
  // Step back off any continuation byte (10xxxxxx) so the cut lands on a character boundary.
  while (end > 0 && end < data.length && (data[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return data.subarray(0, end).toString('utf8');
}
